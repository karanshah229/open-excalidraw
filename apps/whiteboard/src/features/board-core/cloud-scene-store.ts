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
 *
 * Delta saves (docs/rework/delta-saves-design.md §4.1, §4.5): the persisted scene is the head's
 * base object merged LWW with every pending delta of the board. Loads and recoveries read the
 * deltas in parallel with the head; the session's delta listener feeds `notifyDeltas`. Saves,
 * dirtiness and the room's "already persisted" checks all compare with that persisted scene.
 *
 * Delta writes (`deltaSaves`, on unless VITE_DELTA_SAVES=false; design §2.2, §4.2-4.7): a plain
 * edit on a board with a head writes one delta document with this tab's changed elements instead of
 * a base object and a head move. Restore, import, named versions, forced and whole-scene writes, a
 * new board's first save, a delta whose gzip body exceeds MAX_DELTA_BODY_BYTES and a large delta
 * that is at least half the base's size (`LARGE_DELTA_BODY_BYTES`) stay full writes.
 */
import type { BoardScene, SceneFile } from './board-session'
import type { CloudBackend, CommitOutcome, DeltaChanges, HeadWrite, SceneDeltaRecord } from './cloud-backend'
import { SceneContentTracker } from './dirty'
import { CloudFiles } from './cloud-files'
import {
  PendingSaves,
  SAVE_MAX_WAIT_MS,
  SAVE_MIN_INTERVAL_MS,
  SaveCadence,
  type PendingSave,
  type SaveRequest,
} from './cloud-save-queue'
import {
  composeSceneDelta,
  composeSceneObject,
  emptySceneObject,
  fullJitter,
  objectRevision,
  readCurrentObject,
  sameObjectContent,
} from './cloud-object'
import {
  HEAD_WRITE_FORMAT_VERSION,
  LARGE_DELTA_BODY_BYTES,
  MAX_DELTA_BODY_BYTES,
  SAVE_DEBOUNCE_MS,
  SCENE_CONTENT_TYPE,
  encodeDeltaBody,
  packSceneObject,
  foldedDeltaDigest,
  sceneObjectPath,
  timestampToMillis,
  type PersistedAppState,
  type SceneDeltaBody,
  type SceneElement,
  type SceneFileMetadata,
  type SceneHead,
  type SceneObject,
} from './format'
import { DeltaSet, compactDeltas, decodeDeltas, prunableTombstone, type SceneDelta } from './scene-deltas'
import {
  BoardContextChangedError,
  ValueStore,
  backoffDelay,
  classifyError,
  errorMessage,
  randomId,
  shallowEqual,
  systemClock,
  type Clock,
  type Connectivity,
  type TimerHandle,
} from './runtime'

export { readCurrentObject } from './cloud-object'

export { SAVE_MAX_INTERVAL_MS, SAVE_MAX_WAIT_MS, SAVE_MIN_INTERVAL_MS } from './cloud-save-queue'

/**
 * Delta saves are on by default (phase 4). VITE_DELTA_SAVES=false turns delta writes off: an escape
 * hatch kept for one release, then removed with the full-write-only path. A tab with delta writes off
 * still reads deltas and still writes head format 3. Node scripts and tests may set the same variable
 * in their environment, or pass `deltaSaves` explicitly.
 */
export function deltaSavesEnabled(): boolean {
  const flag =
    import.meta.env?.VITE_DELTA_SAVES ??
    (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.VITE_DELTA_SAVES
  return flag !== 'false'
}

/** Re-reads after a CAS denial while the head still shows our base (a server read can lag). */
const DENIAL_RECHECK_DELAYS_MS = [250, 500]

/**
 * Clock skew allowed between the compactor and the head's commit time when ruling out a tombstone
 * it pruned (generous: a tombstone this close to the horizon only costs a download).
 */
const COMPACTOR_CLOCK_SKEW_MS = 10 * 60 * 1000

export type CloudPhase = 'idle' | 'saving' | 'offline' | 'error' | 'blocked' | 'conflict'

export interface CloudState {
  phase: CloudPhase
  pending: boolean
  revision: number | null
  /** A server head has been downloaded in this session (saves allowed). */
  hasBase: boolean
  /** A board created on this device whose head is still being created (saves wait for it; `awaitHead`). */
  creating?: boolean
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
  /** The board's pending deltas, read in parallel with the head (the open-time prefetch). */
  deltas?: readonly SceneDeltaRecord[]
}

export interface CloudRemoteHead<E extends SceneElement> extends CloudSnapshot<E> {
  head: SceneHead
  /** Set for new deltas: only these elements changed; `scene` is still the whole persisted scene. */
  changed?: readonly E[]
}

/** A delta this store writes; kept while its create outcome is unknown (B17). */
interface OwnDelta<E extends SceneElement> {
  id: string
  baseRevision: number
  body: SceneDeltaBody<E>
  bytes: Uint8Array
}

/** A list read of the pending deltas, started at `mark` (DeltaSet.sync); null records: none to read. */
interface DeltaRead {
  mark: number
  records: Promise<readonly SceneDeltaRecord[] | null>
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
  /** Write plain edits as delta documents (default: deltaSavesEnabled()). */
  deltaSaves?: boolean
  /**
   * The element is a peer's live copy from the room, not this tab's edit: deltas leave it to its
   * author (design §4.5; the session's peer fallback adopts it when the author vanished).
   */
  isPeerCopy?: (element: E) => boolean
  /** Viewers and read-only states return false; saves are skipped (B59). */
  canSave?: () => boolean
  /** File bytes already known locally; reused instead of downloading, never replaced by empty (B85). */
  knownFiles?: () => Readonly<Record<string, SceneFile>>
  /** A newer head was adopted (watch, conflict or refresh). Merge it LWW. */
  onRemoteHead?: (update: CloudRemoteHead<E>) => void
  /** A save committed (or was a no-op because the head already had the content). */
  onCommitted?: (head: SceneHead | null, object: SceneObject<E>, fullyAcked: boolean) => void
}

/** A compaction head's object built here from the deltas it folded, on the base it was built on. */
interface LocalCompaction<E extends SceneElement> {
  base: SceneObject<E>
  object: SceneObject<E>
  folded: SceneDelta<E>[]
}

/** How this store adopted compaction heads (tests and the dev stress suite read it). */
export interface CompactionStats {
  /** Built from the deltas this tab held, no Storage download (design §4.5). */
  adoptedLocally: number
  /** Downloaded: this tab could not be sure it held exactly the folded deltas. */
  downloaded: number
}

/** One save attempt on the current base: committed, a lost CAS, or a newer head known before the commit. */
type AttemptOutcome = 'done' | 'conflict' | 'superseded'

export class ConflictRetriesExhaustedError extends Error {
  constructor() {
    super('Scene save kept conflicting with concurrent writers')
    this.name = 'ConflictRetriesExhaustedError'
  }
}

export class CloudSceneStore<E extends SceneElement = SceneElement> {
  readonly state$: ValueStore<CloudState>
  private readonly clock: Clock
  private readonly maxConflictRetries: number
  private readonly pending = new PendingSaves<E>()
  private readonly cadence: SaveCadence
  private readonly files: CloudFiles
  private head: SceneHead | null = null
  /** The head's object. */
  private baseObject: SceneObject<E> | null = null
  /** The persisted scene: `baseObject` with the pending deltas folded in (the object itself without any). */
  private persisted: SceneObject<E> | null = null
  /** Pending deltas applied over the base. */
  private readonly deltas = new DeltaSet<E>()
  private deltaChain: Promise<void> = Promise.resolve()
  /** Image bytes of the base and the deltas. */
  private baseFiles: Record<string, SceneFile> = {}
  private hasBase = false
  /** The head of a board created on this device is being created: no save starts and no empty base is assumed. */
  private awaitingHead = false
  private inFlight: Promise<void> | null = null
  /** `flush()` was called while a save was in flight: save the newer pending edits right after. */
  private flushRequested = false
  /** A save acknowledged an older snapshot while newer edits are pending: schedule the next one. */
  private followUp = false
  private debounceTimer: TimerHandle | null = null
  private retryTimer: TimerHandle | null = null
  private retryAttempt = 0
  private disposed = false
  private adoptChain: Promise<void> = Promise.resolve()
  /** Objects whose commit outcome is unknown (reply lost, B17); never deleted by us. */
  private readonly unconfirmed = new Map<string, SceneObject<E>>()
  private readonly uidAtStart: string | null
  /** Newest head revision known (listener, adoption, commit), possibly not adopted yet. */
  private seenRevision = 0
  /** Saves waiting for their upload, told when a newer head is announced. */
  private readonly headWaiters = new Set<() => void>()
  private readonly deltaSaves: boolean
  /** Delta ids are `{sessionId}-{seq}`: unique per store instance (one board in one tab). */
  private readonly sessionId = randomId()
  private deltaSeq = 0
  /** A delta whose create reply was lost: sent again, same id and body, before any newer delta (B17). */
  private inDoubt: OwnDelta<E> | null = null
  private readonly tracker = new SceneContentTracker()
  private readonly compactions: CompactionStats = { adoptedLocally: 0, downloaded: 0 }

  constructor(private readonly options: CloudSceneStoreOptions<E>) {
    this.clock = options.clock ?? systemClock
    this.cadence = new SaveCadence(
      options.debounceMs ?? SAVE_DEBOUNCE_MS,
      options.maxWaitMs ?? SAVE_MAX_WAIT_MS,
      options.minIntervalMs ?? SAVE_MIN_INTERVAL_MS,
    )
    this.maxConflictRetries = options.maxConflictRetries ?? 6
    this.deltaSaves = options.deltaSaves ?? deltaSavesEnabled()
    this.uidAtStart = options.backend.uid()
    this.files = new CloudFiles({
      boardId: options.boardId,
      backend: options.backend,
      clock: this.clock,
      knownFiles: options.knownFiles,
      uploadMetadata: () => this.uploadMetadata(),
    })
    this.state$ = new ValueStore<CloudState>(
      { phase: 'idle', pending: false, revision: null, hasBase: false, creating: false },
      shallowEqual,
    )
  }

  get boardId(): string {
    return this.options.boardId
  }

  get currentHead(): SceneHead | null {
    return this.head
  }

  /** Persisted baseline elements (the downloaded head object with the pending deltas). */
  get baseElements(): readonly E[] {
    return this.persisted?.elements ?? []
  }

  /** Persisted baseline appState. */
  get baseAppState(): PersistedAppState {
    return this.persisted?.appState ?? {}
  }

  get hasPending(): boolean {
    return this.pending.snapshot !== null
  }

  get compactionStats(): CompactionStats {
    return { ...this.compactions }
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
   *
   * The pending deltas are read in parallel with the head (or come with `initial`) and merged
   * before the scene is returned; the delta listener started after the load catches newer ones.
   */
  async load(initial?: InitialCloudHead<E> | null): Promise<CloudSnapshot<E>> {
    const deltas = this.readDeltaList(initial)
    if (initial?.head) {
      await this.adoptHead(initial.head, initial.object)
      this.checkContext()
    } else {
      await this.refreshHead()
    }
    await this.takeDeltaList(deltas)
    return { head: this.head, scene: this.baseScene() }
  }

  /**
   * A board created on this device opens before its head exists (session-creation.ts): edits are
   * queued as usual, but no save starts, and no empty base is assumed, until `headCreated` hands
   * over the head the server read or wrote. Then the queued edits go through the normal CAS path.
   */
  awaitHead(): void {
    if (this.hasBase) return
    this.awaitingHead = true
    this.publish({})
  }

  /** The head now exists (the creation call's reply): adopt it as the base and save what waited. */
  async headCreated(initial: InitialCloudHead<E>): Promise<void> {
    await this.adoptHead(initial.head, initial.object)
    this.checkContext()
    if (!this.awaitingHead) return
    this.awaitingHead = false
    this.publish({ phase: 'idle', error: undefined, retryAt: undefined })
    if (this.pending.snapshot) void this.flush()
  }

  /** Creating the head failed; the session retries (`retryAt`) or waits for the next reconcile (denied). */
  creationFailed(failure: { message: string; denied: boolean; retryAt: number | null }): void {
    if (!this.awaitingHead || this.disposed) return
    this.publish({
      phase: failure.denied ? 'blocked' : 'error',
      error: failure.message,
      retryAt: failure.retryAt ?? undefined,
    })
  }

  /** A creation attempt starts again (reconnect, focus): clear its last failure. */
  creationRetrying(): void {
    if (!this.awaitingHead || this.disposed) return
    const phase = this.state$.get().phase
    if (phase === 'blocked' || phase === 'error') this.publish({ phase: 'idle', error: undefined, retryAt: undefined })
  }

  /**
   * Re-reads the head and the pending deltas from the server (never the cache; B18, B60) and adopts
   * them if newer. Pending edits are kept (B09).
   */
  async refreshFromServer(): Promise<void> {
    const deltas = this.readDeltaList()
    await this.refreshHead()
    await this.takeDeltaList(deltas)
  }

  /** The head part of `refreshFromServer` (a save racing a newer head needs only the head). */
  private async refreshHead(): Promise<void> {
    const head = await this.options.backend.readHead(this.boardId, 'server')
    this.checkContext()
    if (head) await this.adoptHead(head)
    else if (!this.hasBase && !this.awaitingHead) {
      // New board: an empty base is authoritative only because the server has no head. Not while
      // the head is being created (awaitHead): its metadata may not be in the cloud yet, so a client
      // head would be refused, and the server is about to write the empty head itself.
      this.hasBase = true
      this.baseObject = emptySceneObject<E>()
      this.refold()
      this.publish({})
    }
  }

  // ---- Pending deltas ----

  /** Feed from the delta listener. New deltas merge LWW; a deletion (compaction) removes nothing. */
  notifyDeltas(changes: DeltaChanges): void {
    this.deltaChain = this.deltaChain
      .then(() => this.takeDeltaChanges(changes))
      .catch((error) => {
        if (!(error instanceof BoardContextChangedError)) console.warn('[board-core] delta update failed', error)
      })
  }

  private async takeDeltaChanges(changes: DeltaChanges): Promise<void> {
    const added = await decodeDeltas<E>(changes.added.filter((record) => !this.deltas.has(record.id)))
    const files = await this.deltaFiles(added)
    this.checkContext()
    // After the awaits: our own delta's commit reply may have added it meanwhile, on the local clock.
    this.deltas.retime(changes.added)
    this.deltas.markDeleted(changes.removed)
    this.applyDeltas(this.deltas.add(added), files)
  }

  /**
   * Starts a complete read of the pending deltas, unless `initial` brings them (the open-time
   * prefetch; `[]` for a head just written for a new board, which has none yet).
   */
  private readDeltaList(initial?: InitialCloudHead<E> | null): DeltaRead {
    const given = initial?.deltas
    const records = given ? Promise.resolve(given) : this.options.backend.listDeltas(this.boardId)
    records.catch(() => {}) // awaited (and rethrown) by takeDeltaList
    return { mark: this.deltas.mark(), records }
  }

  /** A complete list (load, recovery): new deltas apply; known ones missing from it were deleted. */
  private async takeDeltaList(read: DeltaRead): Promise<void> {
    // Without a head the rules deny the read, and a board without a head has no deltas.
    const records = await read.records.catch((error: unknown) => {
      if (this.head) throw error
      return null
    })
    this.checkContext()
    if (!records || (!records.length && !this.deltas.size)) return
    const listed = await decodeDeltas<E>(records)
    const files = await this.deltaFiles(listed.filter((delta) => !this.deltas.has(delta.id)))
    this.checkContext()
    this.deltas.retime(records) // after the awaits, as in takeDeltaChanges
    this.applyDeltas(this.deltas.sync(listed, read.mark), files)
  }

  /** Image bytes the deltas reference, as for a base: known bytes reused, a missing image skipped. */
  private deltaFiles(deltas: readonly SceneDelta<E>[]): Promise<Record<string, SceneFile>> {
    const fileIds = new Set(deltas.flatMap((delta) => delta.body.fileIds))
    if (!fileIds.size) return Promise.resolve({})
    const files: Record<string, SceneFileMetadata> = { ...this.persisted?.files }
    for (const delta of deltas) Object.assign(files, delta.body.files)
    return this.files.download({ ...emptySceneObject<E>(), files, fileIds: [...fileIds] }, this.baseFiles)
  }

  /** New deltas (and deletions already noted) become part of the persisted scene; new ones are emitted. */
  private applyDeltas(fresh: readonly SceneDelta<E>[], files: Record<string, SceneFile>): void {
    this.baseFiles = { ...this.baseFiles, ...files }
    this.refold()
    if (!fresh.length || !this.hasBase || !this.head) return
    this.publish({})
    const changed = fresh.flatMap((delta) => delta.body.elements)
    this.options.onRemoteHead?.({ head: this.head, scene: this.baseScene(), changed })
  }

  /** Recomputes the persisted scene after the base or the deltas changed. */
  private refold(): void {
    if (this.baseObject) this.deltas.prune(this.baseObject)
    this.persisted = this.baseObject && this.deltas.fold(this.baseObject)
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
    // A save racing this head stops waiting for its upload (see saveAttempt); adoption is chained above.
    if (newer) for (const waiter of [...this.headWaiters]) waiter()
  }

  /** A head newer than `baseRevision` is known: a commit on that base would lose the CAS. */
  private superseded(baseRevision: number | null): boolean {
    return this.seenRevision > (baseRevision ?? 0) || (this.head?.revision ?? null) !== baseRevision
  }

  /** Waits for the newer head to be adopted (listener chain, else a server read). */
  private async catchUp(): Promise<void> {
    await this.adoptChain
    this.checkContext()
    if ((this.head?.revision ?? 0) >= this.seenRevision) return
    await this.refreshHead()
    this.checkContext()
    // The announced head could not be adopted (download failed, or a lagging read): stop treating
    // it as known and let the CAS arbitrate, rather than looping on an announcement.
    if ((this.head?.revision ?? 0) < this.seenRevision) this.seenRevision = this.head?.revision ?? 0
  }

  /** Our base already has this revision (or a newer one). */
  private hasRevision(head: SceneHead): boolean {
    return this.hasBase && this.head !== null && head.revision <= this.head.revision
  }

  private async adoptHead(candidate: SceneHead, known?: SceneObject<E>): Promise<void> {
    if (this.hasRevision(candidate)) return
    const cached = this.unconfirmed.get(candidate.objectPath)
    const local = cached || known ? null : await this.compactLocally(candidate)
    const given = cached ?? known ?? local?.object
    const { head, object } = given ? { head: candidate, object: given } : await this.downloadObject(candidate)
    this.checkContext()
    if (this.hasRevision(head)) return
    const files = await this.files.download(object, this.baseFiles)
    this.checkContext()
    // The commit reply may have adopted this head while files were hydrating.
    if (this.hasRevision(head)) return
    // Built on the base held when the head arrived (before the digest and file awaits); only this
    // revision replaces that base, but check, and start over on the base held now if it did change.
    if (local && this.baseObject !== local.base) return this.adoptHead(candidate)
    if (local) this.compactions.adoptedLocally++
    else if (head.reason === 'compact' && !given) this.compactions.downloaded++
    this.head = head
    this.noteRevision(head)
    // Built from exactly these deltas: drop them, whether or not their deletion has arrived yet.
    if (local) this.deltas.remove(local.folded)
    this.baseObject = object
    // A compaction head holds exactly the deltas it folded: merged with the deltas known here the
    // content is unchanged (downloaded or built here), so nothing below reaches the editor as a change.
    this.refold()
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

  /**
   * A compaction head's object without a download (design §4.5): the head is the next revision of
   * the base held here, and the deltas this tab holds up to `foldedThrough` (DeltaSet.folded) are
   * exactly the folded ones (their ids give the head's `foldedDigest`), so folding them onto that
   * base gives the compactor's object. Null when anything is uncertain; the caller downloads then:
   * - no digest (an older compactor) or a different one: other deltas than the ones held here;
   * - a revision gap: the compactor folded onto a base this tab never had;
   * - a tombstone near or past the 30-day horizon: the compactor may have pruned it (its clock is
   *   bounded by the head's commit time, plus skew);
   * - an element count other than the head's: the inputs differed after all.
   */
  private async compactLocally(head: SceneHead): Promise<LocalCompaction<E> | null> {
    const base = this.baseObject
    const through = timestampToMillis(head.foldedThrough)
    const committedAt = timestampToMillis(head.updatedAt)
    if (head.reason !== 'compact' || !head.foldedCount || !head.foldedDigest) return null
    if (through === null || committedAt === null) return null
    if (!this.hasBase || !base || this.head?.revision !== head.revision - 1) return null
    const folded = this.deltas.folded(head.foldedCount, through)
    if (!folded) return null
    // Count and time cannot tell a missed delta from an unrelated one held here; the ids can.
    const digest = await foldedDeltaDigest(folded.map((delta) => delta.id)).catch(() => null)
    this.checkContext()
    if (digest !== head.foldedDigest) return null
    const object = compactDeltas(base, folded)
    if (object.elements.length !== head.elementCount) return null
    if (prunableTombstone(object.elements, committedAt + COMPACTOR_CLOCK_SKEW_MS)) return null
    return { base, object, folded }
  }

  /** Downloads the head's object (moving on to a newer head when that object is already gone). */
  private async downloadObject(head: SceneHead): Promise<{ head: SceneHead; object: SceneObject<E> }> {
    const loaded = await readCurrentObject<E>(this.options.backend, this.boardId, head)
    this.checkContext()
    return loaded
  }

  private baseScene(): BoardScene<E> {
    const object = this.persisted ?? emptySceneObject<E>()
    return { elements: object.elements, appState: object.appState, files: this.baseFiles }
  }

  // ---- Save queue ----

  /** Queues a save of `scene` (debounced). Returns a promise for when it is durable. */
  enqueue(scene: BoardScene<E>, options: SaveRequest & { immediate?: boolean } = {}): Promise<void> {
    if (this.disposed) return Promise.reject(new BoardContextChangedError())
    this.cadence.edited(this.clock.now())
    const promise = this.pending.add(scene, options)
    this.publish({})
    if (this.state$.get().phase === 'blocked') return promise
    if (options.immediate) void this.flush()
    else this.scheduleSave()
    return promise
  }

  /**
   * Drops a pending save whose content returned to the persisted state (undo
   * back to the committed scene, B66). An in-flight save still completes.
   */
  discardPending(): void {
    if (!this.pending.discard()) return
    this.cadence.cleared()
    this.clearTimer('debounce')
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
    if (this.pending.snapshot) void this.flush()
  }

  dispose(): void {
    this.disposed = true
    this.clearTimer('debounce')
    this.clearTimer('retry')
    this.pending.rejectAll(new BoardContextChangedError())
  }

  /**
   * Trailing debounce with a maximum wait, gated by the minimum interval since the previous save
   * started. While a save is in flight nothing is scheduled: the loop schedules when it ends.
   */
  private scheduleSave(): void {
    if (this.disposed || !this.pending.snapshot || this.inFlight) return
    const now = this.clock.now()
    const at = this.cadence.nextSaveAt(now)
    this.clearTimer('debounce')
    this.debounceTimer = this.clock.setTimeout(
      () => {
        this.debounceTimer = null
        void this.runSaves()
      },
      Math.max(0, at - now),
    )
  }

  private clearTimer(kind: 'debounce' | 'retry'): void {
    const handle = kind === 'debounce' ? this.debounceTimer : this.retryTimer
    if (handle != null) this.clock.clearTimeout(handle)
    if (kind === 'debounce') this.debounceTimer = null
    else this.retryTimer = null
  }

  private runSaves(): Promise<void> {
    // One async function with try/finally (not a promise chain): `inFlight` clears in the same
    // microtask the last save ends, so an edit queued right after is scheduled, not stranded.
    this.inFlight ??= (async () => {
      try {
        do {
          this.flushRequested = false
          this.followUp = false
          await this.saveOnce()
        } while (this.flushRequested && this.pending.snapshot && !this.disposed && this.state$.get().phase === 'idle')
      } finally {
        this.inFlight = null
        // Edits that arrived during the save wait for the debounce, maximum wait and interval.
        if (this.followUp && this.state$.get().phase === 'idle') this.scheduleSave()
      }
    })()
    return this.inFlight
  }

  // ---- Save path ----

  private async saveOnce(): Promise<void> {
    const snapshot = this.pending.snapshot
    if (!snapshot || !this.canStartSave()) return
    this.clearTimer('retry')
    this.publish({ phase: 'saving' })
    const startedAt = this.clock.now()
    this.cadence.saveStarted(startedAt)
    try {
      if (!this.hasBase) await this.refreshFromServer() // B10: never save without a downloaded base
      await this.saveUntilDone(snapshot)
    } catch (error) {
      this.handleSaveError(error)
    } finally {
      this.cadence.saveEnded(this.clock.now() - startedAt)
    }
  }

  /** False when no save may start now (offline also publishes it). */
  private canStartSave(): boolean {
    if (this.disposed || (this.options.canSave && !this.options.canSave())) return false
    if (this.state$.get().phase === 'blocked') return false
    if (this.options.connectivity?.online() === false) {
      this.publish({ phase: 'offline' })
      return false
    }
    // B10: the head is still being created; `headCreated` starts the save.
    return !this.awaitingHead
  }

  /** Attempts until committed; a lost CAS backs off, a newer head is merged first (bounded, B16). */
  private async saveUntilDone(snapshot: PendingSave<E>): Promise<void> {
    const tries = { conflicts: 0, superseded: 0 }
    for (;;) {
      this.checkContext()
      const outcome = await this.saveAttempt(snapshot)
      if (outcome === 'done') return
      if (outcome === 'conflict') await this.backOffAfterConflict(++tries.conflicts)
      else await this.mergeNewerHead(++tries.superseded)
    }
  }

  /** Full jitter: writers that lost the same race do not all retry in step. */
  private async backOffAfterConflict(conflicts: number): Promise<void> {
    if (conflicts > this.maxConflictRetries) throw new ConflictRetriesExhaustedError()
    await this.sleep(fullJitter(conflicts - 1, this.options.conflictBaseMs ?? 250, 4000, this.clock.random))
  }

  /** Superseded before or during the upload: merge onto the newer head and try again. */
  private async mergeNewerHead(superseded: number): Promise<void> {
    if (superseded > 2 * this.maxConflictRetries) throw new ConflictRetriesExhaustedError()
    this.checkContext()
    await this.catchUp()
  }

  private async saveAttempt(snapshot: PendingSave<E>): Promise<AttemptOutcome> {
    if (this.deltaEligible(snapshot) && (await this.deltaAttempt(snapshot))) return 'done'
    const baseRevision = this.head?.revision ?? null
    // Onto the persisted scene, deltas included: the new base then holds them too (a delta merged
    // again later changes nothing).
    const object = composeSceneObject(snapshot.scene, this.persisted ?? emptySceneObject<E>(), this.clock.now())
    // Also after adopting a newer head or deltas: our edits may already be in them (a peer saved
    // what it saw live), so nothing is uploaded at all.
    if (!snapshot.force && this.persisted && sameObjectContent(object, this.persisted)) {
      this.acknowledge(snapshot, null)
      return 'done'
    }
    await this.files.upload(
      snapshot.scene.files,
      object.fileIds,
      (id) => this.persisted?.fileIds.includes(id) ?? false,
      (id, file) => {
        this.baseFiles[id] = file
      },
    )
    const encoded = await packSceneObject(object)
    if (this.superseded(baseRevision)) return 'superseded'
    const path = sceneObjectPath(this.boardId, (baseRevision ?? 0) + 1, randomId())
    if (!(await this.uploadObject(path, encoded.bytes, baseRevision))) return 'superseded'
    this.unconfirmed.set(path, object)
    return this.commitAttempt(snapshot, baseRevision, path, encoded)
  }

  // ---- Delta writes ----

  /** A plain edit on a board with a head; everything else (and a too-large delta) is a full write. */
  private deltaEligible(snapshot: PendingSave<E>): boolean {
    return (
      this.deltaSaves &&
      this.head !== null &&
      this.persisted !== null &&
      snapshot.reason === 'edit' &&
      !snapshot.force &&
      !snapshot.fullWrite
    )
  }

  /**
   * One delta document with this tab's changes against the persisted scene, after the images it
   * references are in Storage (design §4.7). No CAS: concurrent deltas merge by LWW (§4.2). False
   * when the gzip body exceeds MAX_DELTA_BODY_BYTES, or is large and at least half the base's size
   * (`fullWriteSmaller`): the caller writes a full base instead.
   */
  private async deltaAttempt(snapshot: PendingSave<E>): Promise<boolean> {
    await this.settleInDoubt()
    const persisted = this.persisted!
    const body = composeSceneDelta(snapshot.scene, persisted, this.clock.now(), (element) => this.ownChange(element))
    if (!body) {
      // Nothing of ours is missing (at most peers' live edits, which their authors save).
      this.acknowledge(snapshot, null)
      return true
    }
    await this.files.upload(
      snapshot.scene.files,
      body.fileIds,
      (id) => persisted.fileIds.includes(id),
      (id, file) => {
        this.baseFiles[id] = file
      },
    )
    const bytes = await encodeDeltaBody(body)
    if (bytes.byteLength > MAX_DELTA_BODY_BYTES || this.fullWriteSmaller(bytes.byteLength)) return false
    this.checkContext()
    const id = `${this.sessionId}-${++this.deltaSeq}`
    await this.writeDelta({ id, baseRevision: this.head!.revision, body, bytes })
    this.acknowledge(snapshot, null)
    return true
  }

  /** A large delta on a small base: one full base is less for every reader than base + delta. */
  private fullWriteSmaller(deltaBytes: number): boolean {
    return deltaBytes >= LARGE_DELTA_BODY_BYTES && deltaBytes * 2 >= (this.head?.sizeBytes ?? 0)
  }

  /** This tab's edit newer than the persisted scene (content, not transport fields; B35). */
  private ownChange(element: E): boolean {
    if (this.options.isPeerCopy?.(element)) return false
    return this.tracker.isElementDirty(element, this.persisted?.elements ?? [])
  }

  /** A delta whose create outcome is unknown is written again first (one document per delta, B17). */
  private async settleInDoubt(): Promise<void> {
    const delta = this.inDoubt
    if (!delta) return
    if (this.deltas.has(delta.id)) this.inDoubt = null // the listener already delivered it
    else await this.writeDelta(delta)
  }

  /**
   * Creates the delta. A failure with an unknown outcome keeps it in doubt for the next attempt; a
   * denied create of an id that exists and is ours is a retry of a write that landed: done.
   */
  private async writeDelta(delta: OwnDelta<E>): Promise<void> {
    this.inDoubt = delta
    const write = { baseRevision: delta.baseRevision, body: delta.bytes, elementCount: delta.body.elements.length }
    try {
      await this.options.backend.createDelta(this.boardId, delta.id, write)
    } catch (error) {
      if (classifyError(error) !== 'denied') throw error
      const stored = await this.options.backend.readDelta(this.boardId, delta.id)
      if (stored?.createdBy !== this.uidAtStart) {
        this.inDoubt = null // refused and never written: the next save recomputes from the view
        throw error
      }
    }
    this.checkContext()
    this.inDoubt = null
    // Part of the persisted scene now. The listener delivers it later with its server time
    // (DeltaSet.retime); applying it again changes nothing. Until then its time is not the server's.
    this.deltas.add([{ id: delta.id, createdAt: this.clock.now(), body: delta.body }], false)
    this.refold()
  }

  /** Uploads a scene object. False (the upload is deleted) when it can no longer be committed. */
  private async uploadObject(path: string, bytes: Uint8Array, baseRevision: number | null): Promise<boolean> {
    const put = this.options.backend.putObject(path, bytes, SCENE_CONTENT_TYPE, this.uploadMetadata())
    if (!(await this.uploadUnlessSuperseded(put, baseRevision))) {
      // A newer head arrived during the upload: this object can never be committed.
      put.then(() => this.deleteOwnUpload(path)).catch(() => {})
      return false
    }
    if (this.disposed || this.options.backend.uid() !== this.uidAtStart || this.superseded(baseRevision)) {
      this.deleteOwnUpload(path) // never committed (disposed, or the head moved meanwhile)
      return false
    }
    return true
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
    const { ownerId, projectId } = this.binding()
    const outcome = await this.commitOrDetectRace(baseRevision, {
      objectPath: path,
      sha256: encoded.sha256,
      sizeBytes: encoded.sizeBytes,
      elementCount: encoded.elementCount,
      reason: snapshot.reason,
      label: snapshot.reason === 'named' ? snapshot.label : null,
      ownerId,
      projectId,
      // 3 even with delta writes off: every reader applies deltas, and the rules accept only 3.
      formatVersion: HEAD_WRITE_FORMAT_VERSION,
    })
    const committed = outcome.ok ? outcome.head : outcome.current
    if (committed?.objectPath === path) {
      this.adoptCommit(committed, object, snapshot)
      return 'done'
    }
    // Conflict: this attempt's object is unreferenced, so delete it (best effort).
    // Objects from attempts whose reply was lost stay: the head may reference them.
    this.unconfirmed.delete(path)
    this.deleteOwnUpload(path)
    await this.adoptWinner(committed)
    return 'conflict'
  }

  /** Our object is the head now: it becomes the base, and the pending save it covered is acknowledged. */
  private adoptCommit(head: SceneHead, object: SceneObject<E>, snapshot: PendingSave<E>): void {
    this.head = head
    this.noteRevision(head)
    this.baseObject = object
    this.refold()
    this.dropLostAttempts(head)
    this.unconfirmed.clear()
    // The new base holds what a delta in doubt carried (it came from the view); should that delta
    // have landed after all, it merges again harmlessly.
    this.inDoubt = null
    this.acknowledge(snapshot, head)
  }

  /** Another writer won the CAS: adopt its head (re-read when the outcome did not carry it). */
  private async adoptWinner(head: SceneHead | null): Promise<void> {
    if (!head) return this.refreshHead()
    this.noteRevision(head)
    await this.adoptHead(head)
  }

  private noteRevision(head: SceneHead): void {
    if (head.revision > this.seenRevision) this.seenRevision = head.revision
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
      return this.recheckDenial(baseRevision, error)
    }
  }

  /**
   * A "server" read issued right after a peer's commit can still answer the previous head (the SDK
   * may serve it from the active head listener), which once turned lost races into a permanent
   * block. Re-read strongly consistently first; the timed re-reads remain as a guard.
   */
  private async recheckDenial(baseRevision: number | null, denial: unknown): Promise<CommitOutcome> {
    for (let attempt = 0; ; attempt++) {
      const current = await this.options.backend.readHead(this.boardId, attempt === 0 ? 'fresh' : 'server')
      if ((current?.revision ?? null) !== baseRevision) return { ok: false, current }
      if (attempt >= DENIAL_RECHECK_DELAYS_MS.length) throw denial
      await this.sleep(DENIAL_RECHECK_DELAYS_MS[attempt])
      this.checkContext()
    }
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
    const fullyAcked = this.pending.acknowledge(snapshot)
    if (!fullyAcked && this.pending.snapshot) this.followUp = true
    this.publish({ phase: 'idle', error: undefined, retryAt: undefined })
    this.options.onCommitted?.(head ?? this.head, this.persisted ?? emptySceneObject<E>(), fullyAcked)
  }

  private handleSaveError(error: unknown): void {
    if (error instanceof BoardContextChangedError || this.disposed) return
    const kind = classifyError(error)
    if (kind === 'denied' || kind === 'invalid') {
      this.publish({
        phase: kind === 'denied' ? 'blocked' : 'conflict',
        error: errorMessage(error),
        retryAt: undefined,
      })
      return
    }
    const delay = backoffDelay(
      this.retryAttempt++,
      this.options.retryBaseMs ?? 1000,
      this.options.retryMaxMs ?? 60_000,
      this.clock.random,
    )
    const offline = kind === 'offline' || this.options.connectivity?.online() === false
    this.publish({
      phase: offline ? 'offline' : 'error',
      error: errorMessage(error),
      retryAt: this.clock.now() + delay,
    })
    this.clearTimer('retry')
    this.retryTimer = this.clock.setTimeout(() => {
      this.retryTimer = null
      if (this.disposed || !this.pending.snapshot) return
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
    this.state$.set({
      ...this.state$.get(),
      ...patch,
      pending: this.pending.snapshot !== null,
      revision: this.head?.revision ?? null,
      hasBase: this.hasBase,
      creating: this.awaitingHead,
    })
  }
}
