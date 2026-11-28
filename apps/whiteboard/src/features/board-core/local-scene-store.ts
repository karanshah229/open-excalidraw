/**
 * Local-first persistence for the v2 core: one record per (identity, board)
 * holding the latest scene with image bytes, a pending flag and the cloud base
 * it was derived from; plus capped local checkpoints for local-only boards.
 *
 * Why not `packages/storage`: its RxDB `WorkspaceStore` carries v1 concepts
 * (string revision ids, history outbox, deletion ledger, `cloudScenePending`,
 * per-board sync status) that Phase 3 deletes, and its write path projects
 * through the v1 history store. The v2 core only needs a scene cache with a
 * pending flag, so it uses a minimal key-value port (IndexedDB in the browser,
 * memory in tests). Workspace metadata (board list, names, projects) stays in
 * `packages/storage`; a v1 local scene can be imported once via
 * `V2BoardSessionOptions.legacyLocalScene`.
 *
 * Semantics:
 * - Writes merge LWW with the stored record inside one transaction, so two tabs
 *   never overwrite each other's offline edits.
 * - `pending` is cleared only when every stored element is covered by the
 *   persisted head (content-based, so an older acknowledgement can never clear
 *   a newer edit; B07). An offline edit therefore survives reload and is
 *   saved on the next successful cloud load.
 * - Records are keyed by uid (or `local`) + board: a guest's draft is only
 *   offered back to the same identity (B68); a save captured for one user is
 *   never written under another (B08).
 * - `downloaded` marks a scene that came from the cloud (or a local/new
 *   board); a record without it is never editable offline (B10).
 */
import type { BoardScene, SceneFile } from './board-session'
import {
  CHECKPOINT_INTERVAL_MS,
  LOCAL_CHECKPOINT_CAP,
  type PersistedAppState,
  type SaveReason,
  type SceneElement,
  type SceneObject,
} from './format'
import {
  canonicalStringify,
  hasUnpersistedElements,
  buildVersionIndex,
  mergeElements,
  referencedFileIds,
} from './merge'
import { randomId, systemClock, type Clock, type TimerHandle } from './runtime'

/**
 * Local write cadence (dev stress 2026-11-27, finding 4). `writeLocalEdit` reads, merges and writes
 * the whole scene in one IndexedDB transaction; run on every `onChange` (about every frame while
 * drawing) it was a large share of the main-thread cost on big boards. Writes are coalesced:
 *
 * - 200 ms after the last edit (a single edit is on disk almost at once);
 * - while edits keep coming, at most once per interval: 1 s, or three times the previous write's
 *   duration when that is longer (large boards), capped at 5 s;
 * - `flush()` writes now: pagehide, in-app navigation, dispose, restore.
 *
 * Every write stores the latest scene, so nothing is skipped, only merged into the next write. A
 * crash (not a reload or close, which flush) loses at most the edits of the current interval.
 */
export const LOCAL_WRITE_DEBOUNCE_MS = 200
export const LOCAL_WRITE_MIN_INTERVAL_MS = 1_000
export const LOCAL_WRITE_MAX_INTERVAL_MS = 5_000

export interface LocalWriteSchedulerOptions {
  /** Writes the latest state (called at most once at a time). Errors are the caller's to report. */
  write: () => Promise<void>
  /** After each write, once the scheduler's own state (busy) reflects it. */
  onSettled?: () => void
  clock?: Clock
  debounceMs?: number
  minIntervalMs?: number
  maxIntervalMs?: number
}

/** Coalesces local writes (see LOCAL_WRITE_MIN_INTERVAL_MS); single-flight. */
export class LocalWriteScheduler {
  private readonly clock: Clock
  private queued = false
  private running: Promise<void> | null = null
  private timer: TimerHandle | null = null
  private firstQueuedAt: number | null = null
  private lastQueuedAt = 0
  private lastStartedAt: number | null = null
  private lastDurationMs = 0
  private flushing = false
  private closed = false
  private idleWaiters: Array<() => void> = []

  constructor(private readonly options: LocalWriteSchedulerOptions) {
    this.clock = options.clock ?? systemClock
  }

  /** A write is queued or running (local-only boards show this as pending). */
  get busy(): boolean {
    return this.queued || this.running !== null
  }

  /** The latest state changed: write it soon. */
  request(): void {
    if (this.closed) return
    const now = this.clock.now()
    this.queued = true
    this.lastQueuedAt = now
    this.firstQueuedAt ??= now
    if (!this.running) this.schedule()
  }

  /** Writes anything queued now; resolves when no write is queued or running. */
  flush(): Promise<void> {
    if (!this.busy) return Promise.resolve()
    this.flushing = true
    const idle = new Promise<void>((resolve) => this.idleWaiters.push(resolve))
    if (!this.running) this.start()
    return idle
  }

  /** No new requests are accepted; a queued or running write still completes (call flush first). */
  close(): void {
    this.closed = true
  }

  private interval(): number {
    const max = this.options.maxIntervalMs ?? LOCAL_WRITE_MAX_INTERVAL_MS
    return Math.min(max, Math.max(this.options.minIntervalMs ?? LOCAL_WRITE_MIN_INTERVAL_MS, 3 * this.lastDurationMs))
  }

  private schedule(): void {
    const now = this.clock.now()
    const interval = this.interval()
    let at = Math.min(
      this.lastQueuedAt + (this.options.debounceMs ?? LOCAL_WRITE_DEBOUNCE_MS),
      (this.firstQueuedAt ?? now) + interval,
    )
    if (this.lastStartedAt !== null) at = Math.max(at, this.lastStartedAt + interval)
    this.clearTimer()
    this.timer = this.clock.setTimeout(
      () => {
        this.timer = null
        if (!this.running && this.queued) this.start()
      },
      Math.max(0, at - now),
    )
  }

  private clearTimer(): void {
    if (this.timer != null) this.clock.clearTimeout(this.timer)
    this.timer = null
  }

  private start(): void {
    this.clearTimer()
    this.queued = false
    this.firstQueuedAt = null
    const startedAt = this.clock.now()
    this.lastStartedAt = startedAt
    this.running = this.options
      .write()
      .catch(() => {})
      .finally(() => {
        this.lastDurationMs = this.clock.now() - startedAt
        this.running = null
        if (this.queued) {
          if (this.flushing) this.start()
          else this.schedule()
        } else {
          this.flushing = false
          for (const resolve of this.idleWaiters.splice(0)) resolve()
        }
        this.options.onSettled?.()
      })
  }
}

export type LocalStoreName = 'scenes' | 'checkpoints'

/** Atomic key-value port. `update` runs `fn` inside one transaction; returning undefined deletes. */
export interface KeyValueBackend {
  get<T>(store: LocalStoreName, key: string): Promise<T | undefined>
  update<T>(store: LocalStoreName, key: string, fn: (current: T | undefined) => T | undefined): Promise<T | undefined>
}

export class MemoryKeyValueBackend implements KeyValueBackend {
  private readonly data = new Map<string, unknown>()
  async get<T>(store: LocalStoreName, key: string): Promise<T | undefined> {
    const value = this.data.get(`${store}/${key}`)
    return value === undefined ? undefined : (structuredClone(value) as T)
  }
  async update<T>(
    store: LocalStoreName,
    key: string,
    fn: (current: T | undefined) => T | undefined,
  ): Promise<T | undefined> {
    const id = `${store}/${key}`
    const current = this.data.get(id)
    const next = fn(current === undefined ? undefined : (structuredClone(current) as T))
    if (next === undefined) this.data.delete(id)
    else this.data.set(id, structuredClone(next))
    return next
  }
}

const DB_NAME = 'open-excalidraw-board-core-v2'

/**
 * Key of the write token stored next to each record (same object store: no schema upgrade, which
 * an open tab of an older version would block). Record keys never contain `#` (board ids are
 * `[A-Za-z0-9_-]`).
 */
export const WRITE_TOKEN_SUFFIX = '#w'

/**
 * IndexedDB backend (browser). One database, two object stores.
 *
 * Big boards (backlog item 11): reading a record back deserializes the whole scene on the main
 * thread (about 0.5 s at 50,000 elements), and every `update` used to read before writing. Each
 * update also writes a small random token next to the record and keeps the value it wrote in
 * memory. The next update reads only the token: when it is still ours, no other writer (another
 * tab or another backend instance) touched the record since, so the remembered value is the stored
 * one and the record is not read again. Any other writer through this backend changes the token.
 * Values given to and returned by `fn` must be treated as immutable (all callers build new objects).
 */
export function createIndexedDbBackend(dbName: string = DB_NAME): KeyValueBackend {
  const written = new Map<string, { token: string; value: unknown }>()
  let opening: Promise<IDBDatabase> | null = null
  const open = () =>
    (opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(dbName, 1)
      request.onupgradeneeded = () => {
        for (const name of ['scenes', 'checkpoints'] as const)
          if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name)
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => {
        opening = null
        reject(request.error)
      }
    }))
  return {
    async get<T>(store: LocalStoreName, key: string) {
      const db = await open()
      return new Promise<T | undefined>((resolve, reject) => {
        const request = db.transaction(store, 'readonly').objectStore(store).get(key)
        request.onsuccess = () => resolve(request.result as T | undefined)
        request.onerror = () => reject(request.error)
      })
    },
    async update<T>(store: LocalStoreName, key: string, fn: (current: T | undefined) => T | undefined) {
      const db = await open()
      const cacheKey = `${store}/${key}`
      const tokenKey = `${key}${WRITE_TOKEN_SUFFIX}`
      return new Promise<T | undefined>((resolve, reject) => {
        const tx = db.transaction(store, 'readwrite')
        const objectStore = tx.objectStore(store)
        let result: T | undefined
        let token: string | null = null
        const apply = (current: T | undefined) => {
          try {
            result = fn(current)
            if (result === undefined) {
              objectStore.delete(key)
              objectStore.delete(tokenKey)
            } else {
              token = randomId()
              objectStore.put(result, key)
              objectStore.put(token, tokenKey)
            }
          } catch (error) {
            tx.abort()
            reject(error)
          }
        }
        const readRecord = () => {
          const read = objectStore.get(key)
          read.onsuccess = () => apply(read.result as T | undefined)
        }
        const mine = written.get(cacheKey)
        written.delete(cacheKey) // re-set only once this transaction commits
        if (mine) {
          const check = objectStore.get(tokenKey)
          check.onsuccess = () => (check.result === mine.token ? apply(mine.value as T) : readRecord())
        } else readRecord()
        tx.oncomplete = () => {
          if (token !== null) written.set(cacheKey, { token, value: result })
          resolve(result)
        }
        tx.onerror = () => reject(tx.error)
        tx.onabort = () => reject(tx.error)
      })
    },
  }
}

export interface LocalSceneRecord<E extends SceneElement = SceneElement> {
  boardId: string
  ownerUid: string | null
  scene: BoardScene<E>
  pending: boolean
  downloaded: boolean
  baseRevision: number | null
  /** When this device last held the cloud head (for the stale re-base rule). */
  baseTime: number | null
  savedAt: number
}

export interface LocalCheckpoint<E extends SceneElement = SceneElement> {
  id: string
  createdAt: number
  reason: SaveReason
  label: string | null
  elementCount: number
  /** Elements and appState only; image bytes live once in the scene record. */
  elements: E[]
  appState: PersistedAppState
  fileIds: string[]
}

interface CheckpointList<E extends SceneElement> {
  items: LocalCheckpoint<E>[]
}

export class LocalSceneStore<E extends SceneElement = SceneElement> {
  readonly key: string
  private readonly clock: Clock
  /** createdAt of the newest local checkpoint this store knows of (null: not read yet / none). */
  private newestCheckpointAt: number | null = null
  private checkpointing: Promise<void> | null = null

  constructor(
    private readonly options: { backend: KeyValueBackend; boardId: string; ownerUid: string | null; clock?: Clock },
  ) {
    this.key = `${options.ownerUid ?? 'local'}:${options.boardId}`
    this.clock = options.clock ?? systemClock
  }

  read(): Promise<LocalSceneRecord<E> | undefined> {
    return this.options.backend.get<LocalSceneRecord<E>>('scenes', this.key)
  }

  /**
   * Stores a local edit (merged LWW with what another tab may have stored).
   * `isDirty` decides `pending` on the merged record inside the transaction
   * (content-based, so undo back to the committed scene clears it; B66).
   */
  async writeLocalEdit(
    scene: BoardScene<E>,
    options: {
      isDirty: (scene: BoardScene<E>) => boolean
      downloaded?: boolean
      /** A cloud commit made since the last write: recorded as the new base (what markPersisted did). */
      base?: { revision: number | null }
    },
  ): Promise<LocalSceneRecord<E>> {
    const now = this.clock.now()
    const record = await this.options.backend.update<LocalSceneRecord<E>>('scenes', this.key, (current) => {
      const merged = current ? mergeScenes(scene, current.scene) : cloneScene(scene)
      return {
        boardId: this.options.boardId,
        ownerUid: this.options.ownerUid,
        scene: merged,
        pending: options.isDirty(merged),
        downloaded: options.downloaded ?? current?.downloaded ?? false,
        baseRevision: options.base ? options.base.revision : (current?.baseRevision ?? null),
        baseTime: options.base ? now : (current?.baseTime ?? null),
        savedAt: now,
      }
    })
    return record!
  }

  /**
   * Stores a cloud scene the editor accepted (B11). Pending local edits are
   * kept and merged on top (B09).
   */
  async writeCloudScene(
    scene: BoardScene<E>,
    revision: number | null,
    isDirty?: (scene: BoardScene<E>) => boolean,
  ): Promise<LocalSceneRecord<E>> {
    const now = this.clock.now()
    const record = await this.options.backend.update<LocalSceneRecord<E>>('scenes', this.key, (current) => {
      const keepPending = Boolean(current?.pending)
      // Pending: local edits stay on top. Not pending: the cloud scene replaces the
      // elements (a pruned tombstone must not leave a stale active copy behind).
      const merged =
        keepPending && current
          ? mergeScenes(current.scene, scene)
          : { ...mergeScenes(scene, current?.scene, true), elements: [...scene.elements] }
      return {
        boardId: this.options.boardId,
        ownerUid: this.options.ownerUid,
        scene: merged,
        pending: keepPending && (isDirty ? isDirty(merged) : true),
        downloaded: true,
        baseRevision: revision,
        baseTime: now,
        savedAt: now,
      }
    })
    return record!
  }

  /**
   * Called after a cloud commit. Clears `pending` only if the stored record is
   * fully contained in the persisted object (B07), and records the new base.
   */
  async markPersisted(
    object: SceneObject<E>,
    revision: number | null,
    isDirty: (scene: BoardScene<E>) => boolean = (scene) => defaultIsDirty(scene, object),
  ): Promise<LocalSceneRecord<E> | undefined> {
    const now = this.clock.now()
    return this.options.backend.update<LocalSceneRecord<E>>('scenes', this.key, (current) => {
      if (!current) return undefined
      return { ...current, pending: isDirty(current.scene), downloaded: true, baseRevision: revision, baseTime: now }
    })
  }

  async clear(): Promise<void> {
    await this.options.backend.update('scenes', this.key, () => undefined)
  }

  // ---- Local checkpoints (local-only boards; ADR §2.2 last bullet) ----

  async addCheckpoint(
    scene: BoardScene<E>,
    reason: SaveReason,
    label: string | null = null,
  ): Promise<LocalCheckpoint<E>> {
    const checkpoint: LocalCheckpoint<E> = {
      id: `${this.clock.now()}-${randomId()}`,
      createdAt: this.clock.now(),
      reason,
      label,
      elementCount: scene.elements.length,
      elements: [...scene.elements],
      appState: { ...scene.appState },
      fileIds: referencedFileIds(scene.elements),
    }
    await this.options.backend.update<CheckpointList<E>>('checkpoints', this.key, (current) => {
      const items = [checkpoint, ...(current?.items ?? [])]
      // Named checkpoints are kept first when trimming.
      while (items.length > LOCAL_CHECKPOINT_CAP) {
        let drop = -1
        for (let i = items.length - 1; i >= 0; i--)
          if (items[i].reason !== 'named') {
            drop = i
            break
          }
        items.splice(drop === -1 ? items.length - 1 : drop, 1)
      }
      return { items }
    })
    this.newestCheckpointAt = Math.max(this.newestCheckpointAt ?? 0, checkpoint.createdAt)
    return checkpoint
  }

  /** Adds a checkpoint of `previous` when the newest one is older than the interval. */
  async maybeCheckpoint(previous: BoardScene<E>, reason: SaveReason): Promise<void> {
    if (previous.elements.length === 0 && reason === 'edit') return
    // Called on every local-only edit (about every frame while drawing): reading the checkpoint
    // list each time (up to 50 whole scenes) dominated drawing on big local boards (item 11). The
    // newest checkpoint's time is remembered; another tab's checkpoint can at worst add one more.
    const recent = this.newestCheckpointAt !== null && this.clock.now() - this.newestCheckpointAt < CHECKPOINT_INTERVAL_MS
    if (recent && reason === 'edit') return
    if (this.checkpointing && reason === 'edit') return this.checkpointing
    const before = this.checkpointing
    this.checkpointing = (async () => {
      await before?.catch(() => {})
      const list = await this.options.backend.get<CheckpointList<E>>('checkpoints', this.key)
      const newest = list?.items[0]
      this.newestCheckpointAt = newest?.createdAt ?? null
      const due = !newest || this.clock.now() - newest.createdAt >= CHECKPOINT_INTERVAL_MS
      if (due || reason === 'restore' || reason === 'import')
        await this.addCheckpoint(previous, reason === 'edit' ? 'edit' : reason)
    })().finally(() => (this.checkpointing = null))
    return this.checkpointing
  }

  async listCheckpoints(): Promise<LocalCheckpoint<E>[]> {
    return (await this.options.backend.get<CheckpointList<E>>('checkpoints', this.key))?.items ?? []
  }

  async getCheckpoint(id: string): Promise<LocalCheckpoint<E> | undefined> {
    return (await this.listCheckpoints()).find((item) => item.id === id)
  }
}

/** Stamp-based dirtiness (used when no content-aware checker is supplied). */
function defaultIsDirty(scene: BoardScene, object: SceneObject): boolean {
  return (
    hasUnpersistedElements(scene.elements, buildVersionIndex(object.elements)) ||
    canonicalStringify({ ...object.appState, ...scene.appState }) !== canonicalStringify(object.appState)
  )
}

function cloneScene<E extends SceneElement>(scene: BoardScene<E>): BoardScene<E> {
  return { elements: [...scene.elements], appState: { ...scene.appState }, files: { ...scene.files } }
}

/**
 * LWW-merge two scenes. `primary` wins appState. Files are unioned and a file
 * without bytes never replaces one with bytes (B85).
 */
export function mergeScenes<E extends SceneElement>(
  primary: BoardScene<E>,
  secondary: BoardScene<E> | undefined,
  primaryIsCloud = false,
): BoardScene<E> {
  if (!secondary) return cloneScene(primary)
  const files: Record<string, SceneFile> = { ...secondary.files }
  for (const [id, file] of Object.entries(primary.files)) {
    if (file.dataURL || !files[id]?.dataURL) files[id] = file
  }
  const appState = primaryIsCloud ? { ...primary.appState } : { ...secondary.appState, ...primary.appState }
  return { elements: mergeElements(primary.elements, secondary.elements), appState, files }
}
