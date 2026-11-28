/**
 * Cloud load/save for one board (ADR 008 §2.1).
 *
 * Write path: upload an immutable gzip scene object, then CAS the head on
 * `revision`. On conflict: delete our upload (best effort), download the newer
 * head, merge LWW and retry with jittered backoff (bounded, B16).
 *
 * Save guards:
 * - B02: nothing is written until `enqueue` is called (the editor calls it only for user edits).
 * - B10: a save always merges onto a head downloaded from the server first; a
 *   board whose scene was never downloaded is never written blindly.
 * - B06: saves are single-flight and debounced (450 ms), with a maximum wait so a continuous edit
 *   stream still saves, and a minimum interval between debounced saves so bursts coalesce
 *   (SAVE_MAX_WAIT_MS / SAVE_MIN_INTERVAL_MS). `flush()` bypasses both.
 * - B07/B09: an acknowledgement clears only the pending snapshot it saved; a
 *   newer local edit stays pending. Adopting a newer head never drops pending
 *   edits: they are merged at the next save.
 * - B17: a commit whose reply was lost is recognised by its object path on the
 *   next attempt, so content is neither lost nor duplicated.
 * - B12/B79: transient failures retry with backoff; permission denials are terminal
 *   until `resume()` (role change, focus, reconnect).
 */
import type { BoardScene, SceneFile } from './board-session'
import type { CloudBackend, CommitOutcome, HeadWrite } from './cloud-backend'
import {
  MAX_FILE_BYTES,
  ORPHAN_GRACE_MS,
  SCENE_CONTENT_TYPE,
  ALWAYS_KEEP_PREVIOUS_REASONS,
  SAVE_DEBOUNCE_MS,
  SCENE_FORMAT_VERSION,
  packSceneObject,
  fileObjectPath,
  pickPersistedAppState,
  sceneObjectPath,
  type PersistedAppState,
  type SaveReason,
  type SceneElement,
  type SceneFileMetadata,
  type SceneHead,
  type SceneObject,
} from './format'
import { canonicalStringify, mergeElements, pruneTombstones, referencedFileIds } from './merge'
import { decodeSceneObjectOffThread } from './scene-decode'
import {
  BoardContextChangedError,
  ValueStore,
  backoffDelay,
  bytesToDataUrl,
  classifyError,
  dataUrlToBytes,
  errorMessage,
  randomId,
  shallowEqual,
  systemClock,
  type Clock,
  type Connectivity,
  type TimerHandle,
} from './runtime'

/**
 * Save cadence while editing (dev stress 2026-11-27, finding 5). Drawing calls `enqueue` about every
 * frame, so a plain trailing debounce never fires during a continuous stroke, and chaining saves
 * back-to-back wrote one whole-scene object per round trip (38-46 per minute for one person).
 *
 * - Debounce 450 ms (SAVE_DEBOUNCE_MS): a single edit after a pause still saves almost at once.
 * - Maximum wait 3 s: an edit stream with no 450 ms pause still commits about every 3 s, so the
 *   cloud copy is never more than a few seconds behind (IndexedDB holds every edit sooner).
 * - Minimum interval 2 s between the starts of two debounced saves, and at least twice the
 *   previous save's duration (capped at 15 s): a save on dev takes about 1-2 s (upload + CAS), so
 *   the loop spends at most about half its time saving, and large boards whose saves take longer
 *   (packing and uploading 5-9 MB) back off on their own.
 * `flush()` (pagehide, collaboration, restore, named checkpoints) ignores both and saves now.
 */
export const SAVE_MAX_WAIT_MS = 3_000
export const SAVE_MIN_INTERVAL_MS = 2_000
export const SAVE_MAX_INTERVAL_MS = 15_000

/** Re-reads after a CAS denial while the head still shows our base (a server read can lag). */
const DENIAL_RECHECK_DELAYS_MS = [250, 500]

/**
 * Downloads the object a head points at. A superseded head's object may already be gone: the
 * checkpoint trigger deletes the previous object about a second after the next save unless it is
 * kept as a version. A reader that read head N just before head N+1 landed then gets "not found";
 * re-read the head and load the newer one instead. A "server" read can itself lag for a moment
 * (the Firestore SDK answers it from an active listener on the same document, measured stale for
 * 75+ ms after a commit on real Firebase), so an unchanged answer is retried after a short wait.
 * Fails only when the head stays on the missing object.
 */
export async function readCurrentObject<E extends SceneElement>(
  backend: CloudBackend,
  boardId: string,
  head: SceneHead,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<{ head: SceneHead; object: SceneObject<E> }> {
  for (let attempt = 0; ; attempt++) {
    try {
      const bytes = await backend.getObject(head.objectPath)
      return { head, object: (await decodeSceneObjectOffThread(bytes)) as SceneObject<E> }
    } catch (error) {
      if (classifyError(error) !== 'not-found' || attempt >= 5) throw error
      // First a cheap read; if it still shows the missing object (it can be answered by a lagging
      // listener), a strongly consistent one.
      let fresh = await backend.readHead(boardId, 'server')
      if (fresh && fresh.objectPath === head.objectPath) fresh = await backend.readHead(boardId, 'fresh')
      if (!fresh) throw error
      if (fresh.objectPath === head.objectPath) await wait(200 * (attempt + 1))
      head = fresh
    }
  }
}

export type CloudPhase = 'idle' | 'saving' | 'offline' | 'error' | 'blocked' | 'conflict'

export interface CloudState {
  phase: CloudPhase
  pending: boolean
  revision: number | null
  /** A server head has been downloaded in this session (saves allowed). */
  hasBase: boolean
  error?: string
  retryAt?: number
}

export interface CloudSnapshot<E extends SceneElement> {
  head: SceneHead | null
  scene: BoardScene<E>
}

/** A head already read from the server (and optionally its downloaded or known object). */
export interface InitialCloudHead<E extends SceneElement = SceneElement> {
  head: SceneHead
  object?: SceneObject<E>
}

export interface CloudRemoteHead<E extends SceneElement> extends CloudSnapshot<E> {
  head: SceneHead
}

export interface CloudSceneStoreOptions<E extends SceneElement> {
  boardId: string
  backend: CloudBackend
  projectId?: string | null
  /** Board owner (from workspace/share metadata); binds a new head (B20). Defaults to the caller. */
  ownerId?: string | null
  clock?: Clock
  connectivity?: Connectivity
  debounceMs?: number
  /** Longest a continuous edit stream waits for a save (default SAVE_MAX_WAIT_MS). */
  maxWaitMs?: number
  /** Minimum time between the starts of two debounced saves (default SAVE_MIN_INTERVAL_MS). */
  minIntervalMs?: number
  maxConflictRetries?: number
  conflictBaseMs?: number
  retryBaseMs?: number
  retryMaxMs?: number
  /** Viewers and read-only states return false; saves are skipped (B59). */
  canSave?: () => boolean
  /** File bytes already known locally; reused instead of downloading, never replaced by empty (B85). */
  knownFiles?: () => Readonly<Record<string, SceneFile>>
  /** A newer head was adopted (watch, conflict or refresh). Merge it LWW. */
  onRemoteHead?: (update: CloudRemoteHead<E>) => void
  /** A save committed (or was a no-op because the head already had the content). */
  onCommitted?: (head: SceneHead | null, object: SceneObject<E>, fullyAcked: boolean) => void
}

interface PendingSave<E extends SceneElement> {
  seq: number
  scene: BoardScene<E>
  reason: SaveReason
  label: string | null
  /** Write a revision even if content equals the head (named checkpoints). */
  force: boolean
  resolvers: Array<{ resolve: () => void; reject: (error: unknown) => void }>
}

const REASON_PRIORITY: Record<SaveReason, number> = { edit: 0, migrate: 1, import: 2, restore: 3, named: 4 }

export class ConflictRetriesExhaustedError extends Error {
  constructor() {
    super('Scene save kept conflicting with concurrent writers')
    this.name = 'ConflictRetriesExhaustedError'
  }
}

export class CloudSceneStore<E extends SceneElement = SceneElement> {
  readonly state$: ValueStore<CloudState>
  private readonly clock: Clock
  private readonly debounceMs: number
  private readonly maxWaitMs: number
  private readonly minIntervalMs: number
  private head: SceneHead | null = null
  private baseObject: SceneObject<E> | null = null
  private baseFiles: Record<string, SceneFile> = {}
  private hasBase = false
  private pending: PendingSave<E> | null = null
  private seq = 0
  private inFlight: Promise<void> | null = null
  /** `flush()` was called while a save was in flight: save the newer pending edits right after. */
  private flushRequested = false
  /** A save acknowledged an older snapshot while newer edits are pending: schedule the next one. */
  private followUp = false
  private lastEditAt = 0
  /** When the oldest edit not yet taken by a save was enqueued (maximum wait). */
  private pendingSince: number | null = null
  private lastSaveStartedAt: number | null = null
  private lastSaveMs = 0
  private debounceTimer: TimerHandle | null = null
  private retryTimer: TimerHandle | null = null
  private retryAttempt = 0
  private disposed = false
  /** fileId → when we last confirmed it exists in Storage. */
  private readonly uploadedFiles = new Map<string, number>()
  private readonly fileUploads = new Map<string, Promise<void>>()
  private adoptChain: Promise<void> = Promise.resolve()
  /** Objects whose commit outcome is unknown (reply lost, B17); never deleted by us. */
  private readonly unconfirmed = new Map<string, SceneObject<E>>()
  private readonly uidAtStart: string | null
  /** Newest head revision known (listener, adoption, commit), possibly not adopted yet. */
  private seenRevision = 0
  /** Saves waiting for their upload, told when a newer head is announced. */
  private readonly headWaiters = new Set<() => void>()

  constructor(private readonly options: CloudSceneStoreOptions<E>) {
    this.clock = options.clock ?? systemClock
    this.debounceMs = options.debounceMs ?? SAVE_DEBOUNCE_MS
    this.maxWaitMs = options.maxWaitMs ?? SAVE_MAX_WAIT_MS
    this.minIntervalMs = options.minIntervalMs ?? SAVE_MIN_INTERVAL_MS
    this.uidAtStart = options.backend.uid()
    this.state$ = new ValueStore<CloudState>(
      { phase: 'idle', pending: false, revision: null, hasBase: false },
      shallowEqual,
    )
  }

  get boardId(): string {
    return this.options.boardId
  }

  get currentHead(): SceneHead | null {
    return this.head
  }

  /** Persisted baseline elements (the downloaded head object). */
  get baseElements(): readonly E[] {
    return this.baseObject?.elements ?? []
  }

  get hasPending(): boolean {
    return this.pending !== null
  }

  // ---- Load / refresh ----

  /**
   * Reads the head from the server and downloads its object. Throws when offline.
   *
   * `initial`: a head the opener has just read from the server (or that the migration call just
   * wrote), so it is not read again. Its object is still downloaded (B10), unless `object` is
   * given: the exact content of that head, known without a download (a brand-new board's empty
   * migration head). The head listener started after the load, and the CAS on save, still catch
   * any newer head.
   */
  async load(initial?: InitialCloudHead<E> | null): Promise<CloudSnapshot<E>> {
    if (initial?.head) {
      await this.adoptHead(initial.head, initial.object)
      this.checkContext()
    } else {
      await this.refreshFromServer()
    }
    return { head: this.head, scene: this.baseScene() }
  }

  /**
   * Re-reads the head from the server (never the cache; B18, B60) and adopts it
   * if newer. Pending edits are kept (B09).
   */
  async refreshFromServer(): Promise<void> {
    const head = await this.options.backend.readHead(this.boardId, 'server')
    this.checkContext()
    if (!head) {
      if (!this.hasBase) {
        // New board: an empty base is authoritative only because the server has no head.
        this.hasBase = true
        this.baseObject = emptyObject<E>()
        this.publish({})
      }
      return
    }
    await this.adoptHead(head)
  }

  /** Feed from a head listener (onSnapshot). Newer heads are adopted serially. */
  notifyHead(head: SceneHead | null): void {
    if (!head || (this.head && head.revision <= this.head.revision)) return
    const newer = head.revision > this.seenRevision
    if (newer) this.seenRevision = head.revision
    this.adoptChain = this.adoptChain
      .then(() => this.adoptHead(head))
      .catch((error) => {
        if (error instanceof BoardContextChangedError) return
        if (classifyError(error) === 'invalid') this.publish({ phase: 'conflict', error: errorMessage(error) })
        else console.warn('[board-core] head refresh failed', error)
      })
    // A save racing this head stops waiting for its upload (see saveOnce); adoption is chained above.
    if (newer) for (const waiter of [...this.headWaiters]) waiter()
  }

  /** A head newer than `baseRevision` is known: a commit on that base would lose the CAS. */
  private superseded(baseRevision: number | null): boolean {
    return this.seenRevision > (baseRevision ?? 0) || (this.head?.revision ?? null) !== baseRevision
  }

  /**
   * Resolves true when the upload finished, false as soon as a newer head is known (the CAS would
   * fail): the save then merges onto that head instead of spending a commit round trip, a backoff
   * and a re-download on a certain conflict (backlog item 12).
   */
  private uploadUnlessSuperseded(put: Promise<void>, baseRevision: number | null): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      const onHead = () => {
        if (!this.superseded(baseRevision)) return
        this.headWaiters.delete(onHead)
        resolve(false)
      }
      this.headWaiters.add(onHead)
      put.then(
        () => {
          this.headWaiters.delete(onHead)
          resolve(true)
        },
        (error) => {
          this.headWaiters.delete(onHead)
          reject(error)
        },
      )
    })
  }

  /** Waits for the newer head to be adopted (listener chain, else a server read). */
  private async catchUp(): Promise<void> {
    await this.adoptChain
    this.checkContext()
    if ((this.head?.revision ?? 0) >= this.seenRevision) return
    await this.refreshFromServer()
    this.checkContext()
    // The announced head could not be adopted (download failed, or a lagging read): stop treating
    // it as known and let the CAS arbitrate, rather than looping on an announcement.
    if ((this.head?.revision ?? 0) < this.seenRevision) this.seenRevision = this.head?.revision ?? 0
  }

  /**
   * Best-effort removal of our own upload that no commit references (rules allow it for the
   * uploader within 10 minutes, never the head's object). Never for a commit whose outcome is
   * unknown (B17): only abandoned, lost-CAS, or provably superseded attempts (backlog item 13).
   */
  private deleteOwnUpload(path: string): void {
    if (this.options.backend.uid() !== this.uidAtStart) return // never act under another user (B08)
    void this.options.backend.deleteObject(path).catch(() => {})
  }

  /**
   * Objects from attempts whose commit reply was lost (B17) are provably unreferenced once
   * revision N is known to be another object, N being the revision they were written for: the
   * CAS admits one object per revision. Older or unknown ones are left to the daily sweep (they may
   * have been committed and kept as a version).
   */
  private dropLostAttempts(head: SceneHead): void {
    for (const path of this.unconfirmed.keys()) {
      if (path === head.objectPath || objectRevision(path) !== head.revision) continue
      this.unconfirmed.delete(path)
      this.deleteOwnUpload(path)
    }
  }

  private async adoptHead(candidate: SceneHead, known?: SceneObject<E>): Promise<void> {
    let head = candidate
    if (this.head && head.revision <= this.head.revision && this.hasBase) return
    let object: SceneObject<E>
    const cached = this.unconfirmed.get(head.objectPath)
    if (cached) {
      object = cached
    } else if (known) {
      object = known
    } else {
      const loaded = await readCurrentObject<E>(this.options.backend, this.boardId, head)
      this.checkContext()
      head = loaded.head
      object = loaded.object
    }
    this.checkContext()
    if (this.head && head.revision <= this.head.revision && this.hasBase) return
    const files = await this.hydrateFiles(object)
    this.checkContext()
    // The commit reply may have adopted this head while files were hydrating.
    if (this.head && head.revision <= this.head.revision && this.hasBase) return
    this.head = head
    if (head.revision > this.seenRevision) this.seenRevision = head.revision
    this.baseObject = object
    this.baseFiles = { ...this.baseFiles, ...files }
    this.hasBase = true
    // Our own commit, seen by the head listener before (or instead of) the commit reply: it becomes
    // the base, but it is not a remote change. Its content came from this tab's view, so replaying
    // it to the editor would only open a remote-apply window that swallows the next edit.
    const own = cached !== undefined
    this.dropLostAttempts(head)
    if (own) this.unconfirmed.clear()
    this.publish({})
    if (!own) this.options.onRemoteHead?.({ head, scene: this.baseScene() })
  }

  private baseScene(): BoardScene<E> {
    const object = this.baseObject ?? emptyObject<E>()
    return { elements: object.elements, appState: object.appState, files: this.baseFiles }
  }

  private async hydrateFiles(object: SceneObject<E>): Promise<Record<string, SceneFile>> {
    const known = this.options.knownFiles?.() ?? {}
    const result: Record<string, SceneFile> = {}
    await Promise.all(
      object.fileIds.map(async (id) => {
        const meta = object.files[id]
        const local = known[id] ?? this.baseFiles[id]
        if (local?.dataURL) {
          result[id] = local
          return
        }
        try {
          const bytes = await this.options.backend.getObject(fileObjectPath(this.boardId, id))
          const mimeType = meta?.mimeType ?? 'application/octet-stream'
          result[id] = { id, mimeType, dataURL: bytesToDataUrl(bytes, mimeType), created: meta?.created ?? 0 }
        } catch (error) {
          // A missing image must not block the scene; Excalidraw shows a placeholder.
          console.warn(`[board-core] image ${id} could not be loaded`, error)
        }
      }),
    )
    return result
  }

  // ---- Save path ----

  /** Queues a save of `scene` (debounced). Returns a promise for when it is durable. */
  enqueue(
    scene: BoardScene<E>,
    options: { reason?: SaveReason; label?: string | null; force?: boolean; immediate?: boolean } = {},
  ): Promise<void> {
    if (this.disposed) return Promise.reject(new BoardContextChangedError())
    const reason = options.reason ?? 'edit'
    const now = this.clock.now()
    this.lastEditAt = now
    this.pendingSince ??= now
    const previous = this.pending
    const keepPrevReason = previous && REASON_PRIORITY[previous.reason] > REASON_PRIORITY[reason]
    const promise = new Promise<void>((resolve, reject) => {
      this.pending = {
        seq: ++this.seq,
        scene,
        reason: keepPrevReason ? previous.reason : reason,
        label: options.label ?? (keepPrevReason ? previous.label : null),
        force: Boolean(options.force || previous?.force),
        resolvers: [...(previous?.resolvers ?? []), { resolve, reject }],
      }
    })
    promise.catch(() => {}) // callers may ignore the durability promise
    this.publish({})
    if (this.state$.get().phase === 'blocked') return promise
    if (options.immediate) void this.flush()
    else this.scheduleSave()
    return promise
  }

  /** Persisted baseline appState. */
  get baseAppState(): PersistedAppState {
    return this.baseObject?.appState ?? {}
  }

  /**
   * Drops a pending save whose content returned to the persisted state (undo
   * back to the committed scene, B66). An in-flight save still completes.
   */
  discardPending(): void {
    const pending = this.pending
    if (!pending) return
    this.pending = null
    this.pendingSince = null
    this.clearTimer('debounce')
    for (const r of pending.resolvers) r.resolve()
    this.publish({})
  }

  /** Saves now (beforeunload, collab upgrade, restore). Resolves when the save loop is idle. */
  flush(): Promise<void> {
    this.clearTimer('debounce')
    this.flushRequested = true
    return this.runSaves()
  }

  /** Re-arm saving after a terminal state (role change, focus, reconnect). */
  resume(): void {
    if (this.disposed) return
    const phase = this.state$.get().phase
    if (phase === 'blocked' || phase === 'error' || phase === 'offline')
      this.publish({ phase: 'idle', error: undefined, retryAt: undefined })
    this.retryAttempt = 0
    if (this.pending) void this.flush()
  }

  dispose(): void {
    this.disposed = true
    this.clearTimer('debounce')
    this.clearTimer('retry')
    const pending = this.pending
    this.pending = null
    for (const r of pending?.resolvers ?? []) r.reject(new BoardContextChangedError())
  }

  /**
   * Trailing debounce with a maximum wait, gated by the minimum interval since the previous save
   * started. While a save is in flight nothing is scheduled: the loop schedules when it ends.
   */
  private scheduleSave(): void {
    if (this.disposed || !this.pending || this.inFlight) return
    const now = this.clock.now()
    let at = Math.min(this.lastEditAt + this.debounceMs, (this.pendingSince ?? now) + this.maxWaitMs)
    if (this.lastSaveStartedAt !== null) at = Math.max(at, this.lastSaveStartedAt + this.saveInterval())
    this.clearTimer('debounce')
    this.debounceTimer = this.clock.setTimeout(
      () => {
        this.debounceTimer = null
        void this.runSaves()
      },
      Math.max(0, at - now),
    )
  }

  private saveInterval(): number {
    return Math.min(SAVE_MAX_INTERVAL_MS, Math.max(this.minIntervalMs, 2 * this.lastSaveMs))
  }

  private clearTimer(kind: 'debounce' | 'retry'): void {
    const handle = kind === 'debounce' ? this.debounceTimer : this.retryTimer
    if (handle != null) this.clock.clearTimeout(handle)
    if (kind === 'debounce') this.debounceTimer = null
    else this.retryTimer = null
  }

  private runSaves(): Promise<void> {
    if (this.inFlight) return this.inFlight
    this.inFlight = (async () => {
      try {
        do {
          this.flushRequested = false
          this.followUp = false
          await this.saveOnce()
        } while (this.flushRequested && this.pending && !this.disposed && this.state$.get().phase === 'idle')
      } finally {
        this.inFlight = null
        // Edits that arrived during the save wait for the debounce, maximum wait and interval.
        if (this.followUp && this.state$.get().phase === 'idle') this.scheduleSave()
      }
    })()
    return this.inFlight
  }

  private async saveOnce(): Promise<void> {
    const snapshot = this.pending
    if (!snapshot || this.disposed) return
    if (this.options.canSave && !this.options.canSave()) return
    if (this.state$.get().phase === 'blocked') return
    if (this.options.connectivity && !this.options.connectivity.online()) {
      this.publish({ phase: 'offline' })
      return
    }
    this.clearTimer('retry')
    this.publish({ phase: 'saving' })
    const startedAt = this.clock.now()
    this.lastSaveStartedAt = startedAt
    this.pendingSince = null // edits from now on start a new maximum wait
    try {
      if (!this.hasBase) await this.refreshFromServer() // B10: never save without a downloaded base
      const maxRetries = this.options.maxConflictRetries ?? 6
      let conflicts = 0
      let superseded = 0
      for (;;) {
        this.checkContext()
        const baseRevision = this.head?.revision ?? null
        const object = this.composeObject(snapshot)
        // Also after adopting a newer head: our edits may already be in it (a peer committed what
        // it saw live), so nothing is uploaded at all.
        if (!snapshot.force && this.baseObject && sameObjectContent(object, this.baseObject)) {
          this.acknowledge(snapshot, null)
          return
        }
        await this.uploadFiles(snapshot.scene.files, object.fileIds)
        const encoded = await packSceneObject(object)
        if (!this.superseded(baseRevision)) {
          const path = sceneObjectPath(this.boardId, (baseRevision ?? 0) + 1, randomId())
          const put = this.options.backend.putObject(path, encoded.bytes, SCENE_CONTENT_TYPE, this.uploadMetadata())
          const uploaded = await this.uploadUnlessSuperseded(put, baseRevision)
          if (!uploaded) {
            // A newer head arrived during the upload: this object can never be committed.
            put.then(() => this.deleteOwnUpload(path)).catch(() => {})
          } else if (this.disposed || this.options.backend.uid() !== this.uidAtStart || this.superseded(baseRevision)) {
            this.deleteOwnUpload(path) // never committed (disposed, or the head moved meanwhile)
          } else {
            this.unconfirmed.set(path, object)
            const result = await this.commitAttempt(snapshot, baseRevision, path, encoded)
            if (result === 'done') return
            if (++conflicts > maxRetries) throw new ConflictRetriesExhaustedError()
            // Full jitter: writers that lost the same race do not all retry in step.
            await this.sleep(fullJitter(conflicts - 1, this.options.conflictBaseMs ?? 250, 4000, this.clock.random))
            continue
          }
        }
        // Superseded before or during the upload: merge onto the newer head and try again.
        if (++superseded > 2 * maxRetries) throw new ConflictRetriesExhaustedError()
        this.checkContext()
        await this.catchUp()
      }
    } catch (error) {
      this.handleSaveError(error)
    } finally {
      this.lastSaveMs = this.clock.now() - startedAt
    }
  }

  /**
   * CAS of an uploaded object. 'done': committed (also a lost reply recognised by its path, B17).
   * 'conflict': another writer won; our upload is deleted and the newer head adopted.
   */
  private async commitAttempt(
    snapshot: PendingSave<E>,
    baseRevision: number | null,
    path: string,
    encoded: { sha256: string; sizeBytes: number; elementCount: number },
  ): Promise<'done' | 'conflict'> {
    const object = this.unconfirmed.get(path)!
    const outcome = await this.commitOrDetectRace(baseRevision, {
      objectPath: path,
      sha256: encoded.sha256,
      sizeBytes: encoded.sizeBytes,
      elementCount: encoded.elementCount,
      reason: snapshot.reason,
      label: snapshot.reason === 'named' ? snapshot.label : null,
      ownerId: this.binding().ownerId,
      projectId: this.binding().projectId,
    })
    if (outcome.ok || outcome.current?.objectPath === path) {
      const head = outcome.ok ? outcome.head : outcome.current!
      this.head = head
      if (head.revision > this.seenRevision) this.seenRevision = head.revision
      this.baseObject = object
      this.dropLostAttempts(head)
      this.unconfirmed.clear()
      this.acknowledge(snapshot, head)
      return 'done'
    }
    // Conflict: this attempt's object is unreferenced, so delete it (best effort).
    // Objects from attempts whose reply was lost stay: the head may reference them.
    this.unconfirmed.delete(path)
    this.deleteOwnUpload(path)
    if (outcome.current) {
      if (outcome.current.revision > this.seenRevision) this.seenRevision = outcome.current.revision
      await this.adoptHead(outcome.current)
    } else await this.refreshFromServer()
    return 'conflict'
  }

  /**
   * The rules re-check the CAS (`revision == resource.revision + 1`) against the live head, so a
   * writer that commits between our transaction's read and its commit can surface as
   * permission-denied instead of a transaction retry. A denial is only real if the head did not
   * move: otherwise it is an ordinary conflict (merge and retry). A denied re-read stays a denial.
   */
  private async commitOrDetectRace(baseRevision: number | null, write: HeadWrite): Promise<CommitOutcome> {
    try {
      return await this.options.backend.commitHead(this.boardId, baseRevision, write)
    } catch (error) {
      if (classifyError(error) !== 'denied') throw error
      // A "server" read issued right after a peer's commit can still answer the previous head (the
      // SDK may serve it from the active head listener), which once turned lost races into a
      // permanent block. Re-read strongly consistently first; the timed re-reads remain as a guard.
      for (let attempt = 0; ; attempt++) {
        const current = await this.options.backend.readHead(this.boardId, attempt === 0 ? 'fresh' : 'server')
        if ((current?.revision ?? null) !== baseRevision) return { ok: false, current }
        if (attempt >= DENIAL_RECHECK_DELAYS_MS.length) throw error
        await this.sleep(DENIAL_RECHECK_DELAYS_MS[attempt])
        this.checkContext()
      }
    }
  }

  /** Merge pending onto the persisted base, prune old tombstones, keep only referenced file metadata. */
  private composeObject(snapshot: PendingSave<E>): SceneObject<E> {
    const base = this.baseObject ?? emptyObject<E>()
    const merged = mergeElements(snapshot.scene.elements, base.elements)
    const elements = pruneTombstones(merged, this.clock.now())
    const fileIds = referencedFileIds(elements)
    const files: Record<string, SceneFileMetadata> = {}
    for (const id of fileIds) {
      const local = snapshot.scene.files[id]
      const meta = local ? toMetadata(local) : base.files[id]
      if (meta) files[id] = meta
    }
    const appState: PersistedAppState = {
      ...base.appState,
      ...pickPersistedAppState(snapshot.scene.appState as Record<string, unknown>),
    }
    return {
      formatVersion: SCENE_FORMAT_VERSION,
      elements,
      appState,
      files,
      fileIds: fileIds.filter((id) => files[id]),
    }
  }

  private async uploadFiles(files: Readonly<Record<string, SceneFile>>, fileIds: readonly string[]): Promise<void> {
    await Promise.all(
      fileIds.map((id) => {
        const file = files[id]
        if (!file?.dataURL || this.fileKnownPresent(id)) return undefined
        let upload = this.fileUploads.get(id)
        if (!upload) {
          upload = (async () => {
            const path = fileObjectPath(this.boardId, id)
            const { bytes, mimeType } = dataUrlToBytes(file.dataURL)
            if (bytes.byteLength > MAX_FILE_BYTES) {
              console.warn(`[board-core] image ${id} exceeds ${MAX_FILE_BYTES} bytes; not uploaded`)
              return
            }
            // File ids are content hashes: an existing object is the same bytes (B83).
            await this.putFileOnce(path, bytes, file.mimeType || mimeType)
            this.uploadedFiles.set(id, this.clock.now())
            this.baseFiles[id] = file
          })().finally(() => this.fileUploads.delete(id))
          this.fileUploads.set(id, upload)
        }
        return upload
      }),
    )
  }

  /**
   * A file referenced by the current head is retained by the daily sweep. Any
   * other file is re-checked once our confirmation is older than half the
   * orphan grace period: an image uploaded before a long offline stretch may
   * have been swept before its scene was saved; it is then re-uploaded from
   * the local bytes before the head is committed.
   */
  private fileKnownPresent(id: string): boolean {
    if (this.baseObject?.fileIds.includes(id)) return true
    const confirmedAt = this.uploadedFiles.get(id)
    return confirmedAt !== undefined && this.clock.now() - confirmedAt < ORPHAN_GRACE_MS / 2
  }

  /**
   * Upload unless present. Storage rules may deny the existence check for a
   * missing object and deny overwriting an existing one, so a denied upload is
   * double-checked with a read before it is treated as an error.
   */
  private async putFileOnce(path: string, bytes: Uint8Array, contentType: string): Promise<void> {
    const backend = this.options.backend
    let exists = false
    try {
      exists = await backend.objectExists(path)
    } catch (error) {
      if (classifyError(error) !== 'denied') throw error
    }
    if (exists) return
    try {
      await backend.putObject(path, bytes, contentType, this.uploadMetadata())
    } catch (error) {
      if (classifyError(error) !== 'denied') throw error
      await backend.getObject(path).catch(() => {
        throw error
      })
    }
  }

  /** Board binding for a new head and for upload metadata (rules verify it, B20). */
  private binding(): { ownerId: string; projectId: string | null } {
    return {
      ownerId: this.head?.ownerId ?? this.options.ownerId ?? this.options.backend.uid() ?? '',
      projectId: this.head ? (this.head.projectId ?? null) : (this.options.projectId ?? null),
    }
  }

  private uploadMetadata(): Record<string, string> {
    const { ownerId, projectId } = this.binding()
    return { uploaderUid: this.options.backend.uid() ?? '', ownerId, projectId: projectId ?? '' }
  }

  private acknowledge(snapshot: PendingSave<E>, head: SceneHead | null): void {
    this.retryAttempt = 0
    const fullyAcked = this.pending?.seq === snapshot.seq
    if (fullyAcked) this.pending = null // B07: a newer pending edit stays pending
    for (const r of snapshot.resolvers) r.resolve()
    if (!fullyAcked && this.pending) {
      // The resolvers were moved to the newer snapshot; drop the ones we resolved.
      this.pending.resolvers = this.pending.resolvers.filter((r) => !snapshot.resolvers.includes(r))
      this.followUp = true
    }
    this.publish({ phase: 'idle', error: undefined, retryAt: undefined })
    this.options.onCommitted?.(head ?? this.head, this.baseObject ?? emptyObject<E>(), fullyAcked)
  }

  private handleSaveError(error: unknown): void {
    if (error instanceof BoardContextChangedError || this.disposed) return
    const kind = classifyError(error)
    if (kind === 'denied') {
      this.publish({ phase: 'blocked', error: errorMessage(error), retryAt: undefined })
      return
    }
    if (kind === 'invalid') {
      this.publish({ phase: 'conflict', error: errorMessage(error), retryAt: undefined })
      return
    }
    const delay = backoffDelay(
      this.retryAttempt++,
      this.options.retryBaseMs ?? 1000,
      this.options.retryMaxMs ?? 60_000,
      this.clock.random,
    )
    const retryAt = this.clock.now() + delay
    const offline = kind === 'offline' || (this.options.connectivity ? !this.options.connectivity.online() : false)
    this.publish({ phase: offline ? 'offline' : 'error', error: errorMessage(error), retryAt })
    this.clearTimer('retry')
    this.retryTimer = this.clock.setTimeout(() => {
      this.retryTimer = null
      if (this.disposed || !this.pending) return
      this.publish({ phase: 'idle' })
      void this.runSaves()
    }, delay)
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => this.clock.setTimeout(resolve, ms))
  }

  /** B08: a save captured for one board/user is never applied under another. */
  private checkContext(): void {
    if (this.disposed || this.options.backend.uid() !== this.uidAtStart) throw new BoardContextChangedError()
  }

  private publish(patch: Partial<CloudState>): void {
    const current = this.state$.get()
    this.state$.set({
      ...current,
      ...patch,
      pending: this.pending !== null,
      revision: this.head?.revision ?? null,
      hasBase: this.hasBase,
    })
  }
}

/** The revision a scene object was written for (`{revision}-{uuid}.json.gz`), or null. */
function objectRevision(path: string): number | null {
  const match = /\/scenes\/([1-9][0-9]{0,14})-[^/]+$/.exec(path)
  return match ? Number(match[1]) : null
}

/** Full-jitter backoff: uniform in [0, min(max, base * 2^attempt)]. */
function fullJitter(attempt: number, baseMs: number, maxMs: number, random: () => number): number {
  return Math.round(random() * Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt)))
}

function emptyObject<E extends SceneElement>(): SceneObject<E> {
  return { formatVersion: SCENE_FORMAT_VERSION, elements: [], appState: {}, files: {}, fileIds: [] }
}

function toMetadata(file: SceneFile): SceneFileMetadata {
  const meta: SceneFileMetadata = { id: file.id, mimeType: file.mimeType, created: file.created }
  if (typeof file.lastRetrieved === 'number') meta.lastRetrieved = file.lastRetrieved
  return meta
}

/** Same persisted content: identical element stamps, appState and file ids. */
export function sameObjectContent(a: SceneObject, b: SceneObject): boolean {
  if (a.elements.length !== b.elements.length || a.fileIds.length !== b.fileIds.length) return false
  const stamps = new Map(b.elements.map((element) => [element.id, element]))
  for (const element of a.elements) {
    const other = stamps.get(element.id)
    if (!other || other.version !== element.version || other.versionNonce !== element.versionNonce) return false
  }
  if (a.fileIds.some((id, index) => b.fileIds[index] !== id)) return false
  return canonicalStringify(a.appState) === canonicalStringify(b.appState)
}

export function keepsPreviousVersion(reason: SaveReason): boolean {
  return (ALWAYS_KEEP_PREVIOUS_REASONS as readonly SaveReason[]).includes(reason)
}
