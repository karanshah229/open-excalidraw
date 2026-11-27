/**
 * `BoardSession` on the v2 core: local store + cloud scene store + live room +
 * history, composed. Framework-free; `use-board-session.ts` is the React adapter.
 *
 * The session keeps a `view` — its best knowledge of the editor's scene — that
 * is updated by `saveLocal` and by every remote update it emits. Remote
 * updates are merged LWW into the view before they are emitted, so when the
 * editor echoes them back through `onChange` → `saveLocal`, nothing changed
 * and nothing is saved or broadcast (B34, B35).
 */
import type {
  BoardHistory,
  BoardRole,
  BoardScene,
  BoardSession,
  LiveRoom,
  LoadedBoard,
  Peer,
  ReadOnlyReason,
  RemoteSceneUpdate,
  RoomMode,
  SaveLocalResult,
  SceneFile,
  SyncStatus,
} from './board-session'
import type { CloudBackend } from './cloud-backend'
import {
  CloudSceneStore,
  type CloudSceneStoreOptions,
  type CloudState,
  type InitialCloudHead,
} from './cloud-scene-store'
import { SceneContentTracker } from './dirty'
import {
  PEER_PERSIST_FALLBACK_MS,
  PEER_PERSIST_JITTER_MS,
  pickPersistedAppState,
  type PersistedAppState,
  type SaveReason,
  type SceneElement,
} from './format'
import { createCloudHistory, createLocalHistory, type HistoryHost, type HistorySaveOptions } from './history-client'
import { LiveRoomController, type ActivitySource, type RoomIdentity } from './live-room'
import { LocalSceneStore, mergeScenes, type KeyValueBackend } from './local-scene-store'
import {
  ElementSnapshotter,
  VersionGuard,
  buildVersionIndex,
  copyElements,
  mergeElements,
  rebaseStaleLocal,
  winsOver,
} from './merge'
import type { RoomTransport } from './room-transport'
import {
  ValueStore,
  backoffDelay,
  browserConnectivity,
  classifyError,
  errorMessage,
  shallowEqual,
  systemClock,
  type Clock,
  type Connectivity,
} from './runtime'

export interface V2BoardSessionOptions<E extends SceneElement> {
  boardId: string
  /** `local-only`: guest boards with no cloud sync; never touches the network (B47, B70). */
  mode: 'cloud' | 'local-only'
  role: BoardRole
  identity: RoomIdentity
  /** uid for keying local records; null for signed-out local boards. */
  ownerUid: string | null
  local: KeyValueBackend
  cloud?: CloudBackend
  /** Live room transport; omit to disable collaboration for this board. */
  room?: RoomTransport | null
  projectId?: string | null
  /** Board owner (workspace/share metadata); binds a brand-new head to the real owner (B20). */
  boardOwnerId?: string | null
  clock?: Clock
  connectivity?: Connectivity
  activity?: ActivitySource
  /** The rendered scene (Excalidraw `getSceneElementsIncludingDeleted`) for dedupe (B40). */
  getRenderedElements?: () => readonly E[]
  /**
   * One-time import of a v1 local scene when this device has no v2 record of the board yet.
   * Local-only boards: the scene becomes the board. Cloud boards (owner/editor): unsynced v1 local
   * edits, merged LWW on top of the cloud scene and saved through v2, so no work is lost on upgrade.
   */
  legacyLocalScene?: () => Promise<BoardScene<E> | null>
  /**
   * A head the opener has just read from the server (board access, lazy migration), so the first
   * load does not read it again; with `object`, its exact content is known too (a brand-new
   * board's empty head). Called once, by the first load; later loads read from the server.
   */
  initialHead?: () => InitialCloudHead<E> | Promise<InitialCloudHead<E> | null | undefined> | null | undefined
  /** Live editor cap (default MAX_LIVE_EDITORS); later joiners are spectators. */
  maxLiveEditors?: number
  peerFallbackMs?: number
  peerJitterMs?: number
  cloudOptions?: Partial<
    Pick<
      CloudSceneStoreOptions<E>,
      'debounceMs' | 'maxConflictRetries' | 'conflictBaseMs' | 'retryBaseMs' | 'retryMaxMs'
    >
  >
}

const EMPTY_SCENE: BoardScene = { elements: [], appState: {}, files: {} }

class OfflineRoom<E extends SceneElement> implements LiveRoom<E> {
  readonly mode$ = new ValueStore<RoomMode>('off')
  readonly peers$ = new ValueStore<Peer[]>([])
  readonly spectator$ = new ValueStore<boolean>(false)
  broadcast(): void {}
  setCursor(): void {}
}

export function createV2BoardSession<E extends SceneElement = SceneElement>(
  options: V2BoardSessionOptions<E>,
): BoardSession<E> {
  return new V2BoardSession(options)
}

class V2BoardSession<E extends SceneElement> implements BoardSession<E> {
  readonly boardId: string
  readonly status$: ValueStore<SyncStatus>
  readonly remote$ = new ValueStore<RemoteSceneUpdate<E> | null>(null)
  readonly undoReset$ = new ValueStore<number>(0)
  readonly room: LiveRoom<E>
  readonly history: BoardHistory<E>

  private readonly clock: Clock
  private readonly connectivity: Connectivity
  private readonly local: LocalSceneStore<E>
  private readonly cloud: CloudSceneStore<E> | null
  private readonly liveRoom: LiveRoomController<E> | null
  private readonly guard = new VersionGuard()
  private readonly tracker = new SceneContentTracker()
  private role: BoardRole
  private view: BoardScene<E> = EMPTY_SCENE as BoardScene<E>
  /** appState of the last head merged into the view. */
  private persistedAppState: PersistedAppState = {}
  private readOnly: ReadOnlyReason | null = null
  private loaded = false
  private disposed = false
  private localPending = false
  private remoteSeq = 0
  /** The editor mutates its element objects in place; session state only holds snapshots. */
  private readonly snapshots = new ElementSnapshotter()
  private unsubscribers: Array<() => void> = []
  private localWriteRunning: Promise<void> | null = null
  private localWriteQueued = false
  private peerTimer: unknown = null
  private recovering: Promise<void> | null = null

  constructor(private readonly options: V2BoardSessionOptions<E>) {
    this.boardId = options.boardId
    this.role = options.role
    this.clock = options.clock ?? systemClock
    this.connectivity = options.connectivity ?? browserConnectivity()
    this.local = new LocalSceneStore<E>({
      backend: options.local,
      boardId: options.boardId,
      ownerUid: options.ownerUid,
      clock: this.clock,
    })
    this.status$ = new ValueStore<SyncStatus>(
      { kind: 'loading', pending: false, revision: null, readOnly: null },
      (a, b) => shallowEqual(a, b),
    )

    if (options.mode === 'cloud') {
      if (!options.cloud) throw new Error('cloud mode needs a CloudBackend')
      this.cloud = new CloudSceneStore<E>({
        ...options.cloudOptions,
        boardId: options.boardId,
        backend: options.cloud,
        projectId: options.projectId ?? null,
        ownerId: options.boardOwnerId ?? null,
        clock: this.clock,
        connectivity: this.connectivity,
        canSave: () => this.canWrite(),
        knownFiles: () => this.view.files,
        onRemoteHead: ({ head, scene }) => this.applyRemote('head', scene, head.revision, head.reason),
        onCommitted: (head, object) => {
          // Our own committed appState is now the persisted baseline, so a later remote
          // head's appState (e.g. a collaborator's background change) is adopted.
          this.persistedAppState = { ...object.appState }
          void this.local
            .markPersisted(object, head?.revision ?? null, (scene) => this.isDirty(scene))
            .then((record) => {
              this.localPending = Boolean(record?.pending)
              this.refreshStatus()
            })
          if (this.liveRoom) void this.liveRoom.cleanupPersisted(buildVersionIndex(object.elements))
          this.refreshStatus()
        },
      })
      this.unsubscribers.push(this.cloud.state$.subscribe(() => this.refreshStatus()))
    } else {
      this.cloud = null
    }

    this.liveRoom =
      options.mode === 'cloud' && options.room
        ? new LiveRoomController<E>({
            transport: options.room,
            identity: options.identity,
            clock: this.clock,
            activity: options.activity,
            maxEditors: options.maxLiveEditors,
            getRole: () => this.role,
            getElements: () => options.getRenderedElements?.() ?? this.view.elements,
            onRemoteElements: (elements) => this.applyRemote('room', { elements, appState: {}, files: {} }),
            onModeChange: (mode, previous) => this.handleModeChange(mode, previous),
            onConnectionChange: (connected, reconnect) => {
              if (!connected) this.handleDisconnect()
              else if (reconnect) void this.recover()
            },
          })
        : null
    this.room = this.liveRoom ?? new OfflineRoom<E>()

    const host: HistoryHost<E> = {
      getRole: () => this.role,
      getCurrentScene: () => this.view,
      save: (scene, saveOptions) => this.commitScene(scene, saveOptions),
    }
    this.history =
      this.cloud && options.cloud
        ? createCloudHistory<E>({
            boardId: options.boardId,
            backend: options.cloud,
            host,
            baseElements: () => this.cloud?.baseElements ?? [],
            knownFiles: () => this.view.files,
            connectivity: this.connectivity,
            clock: this.clock,
          })
        : createLocalHistory<E>({ local: this.local, host, clock: this.clock })
  }

  // ---- load ----

  async load(): Promise<LoadedBoard<E>> {
    // The abandoned-room read (B21) runs while the scene loads; its result is applied after the
    // load exactly as before, and ignored when the board turns out read-only.
    const roomRead = this.liveRoom?.readRecords() ?? null
    roomRead?.catch(() => {})
    const record = await this.local.read()
    if (this.options.mode === 'local-only') return this.loadLocalOnly(record)

    if (record) this.view = record.scene
    let source: LoadedBoard<E>['source'] = record ? 'local' : 'empty'
    try {
      const snapshot = await this.cloud!.load(await this.options.initialHead?.())
      const cloudScene = snapshot.scene
      let scene: BoardScene<E> = cloudScene
      let pending = false
      if (record?.pending) {
        // Offline edits from before the reload: re-base if stale, merge LWW on top, save.
        const localElements = rebaseStaleLocal(
          record.scene.elements,
          cloudScene.elements,
          record.baseTime,
          this.clock.now(),
        )
        scene = mergeScenes({ ...record.scene, elements: localElements }, cloudScene)
        pending = true
      } else if (!record && this.options.legacyLocalScene && this.role !== 'viewer') {
        // First open on this device under v2: unsynced v1 local edits are merged LWW on top of the
        // cloud scene and saved (once: the v2 record written below marks the board as opened).
        const legacy = await this.options.legacyLocalScene().catch((error) => {
          console.warn('[board-core] v1 local draft unreadable; skipped', errorMessage(error))
          return null
        })
        if (legacy?.elements.length) {
          const merged = mergeScenes({ ...legacy, appState: cloudScene.appState }, cloudScene)
          if (this.isDirty(merged)) {
            scene = merged
            pending = true
          }
        }
      }
      this.guard.observe(cloudScene.elements)
      this.guard.observe(scene.elements)
      this.view = scene
      this.persistedAppState = { ...cloudScene.appState }
      if (snapshot.head) source = 'cloud'
      await this.local.writeCloudScene(cloudScene, snapshot.head?.revision ?? null, (s) => this.isDirty(s)) // B11
      if (pending) this.persistView('edit')
    } catch (error) {
      const kind = classifyError(error)
      if (kind === 'denied') this.readOnly = 'blocked'
      else if (kind === 'invalid') this.readOnly = 'invalid-scene'
      else if (!record?.downloaded) this.readOnly = 'not-downloaded' // B10
      if (!record?.downloaded && kind !== 'denied') this.view = EMPTY_SCENE as BoardScene<E>
      this.guard.observe(this.view.elements)
      console.warn('[board-core] cloud load failed; using the local copy', errorMessage(error))
    }

    this.loaded = true
    this.localPending = this.cloud!.hasPending || Boolean(record?.pending)
    this.startWatchers()
    await this.recoverRoomRecords(roomRead)
    this.refreshStatus()
    return {
      boardId: this.boardId,
      scene: { ...this.view, elements: copyElements(this.view.elements) },
      role: this.role,
      revision: this.cloud!.currentHead?.revision ?? null,
      source,
      pending: this.status$.get().pending,
      readOnly: this.effectiveReadOnly(),
    }
  }

  private async loadLocalOnly(record: Awaited<ReturnType<LocalSceneStore<E>['read']>>): Promise<LoadedBoard<E>> {
    let scene = record?.scene ?? null
    let source: LoadedBoard<E>['source'] = record ? 'local' : 'empty'
    if (!scene && this.options.legacyLocalScene) {
      scene = await this.options.legacyLocalScene()
      if (scene) {
        source = 'local'
        await this.local.writeLocalEdit(scene, { isDirty: () => false, downloaded: true })
      }
    }
    this.view = scene ?? (EMPTY_SCENE as BoardScene<E>)
    this.guard.observe(this.view.elements)
    this.loaded = true
    this.refreshStatus()
    return {
      boardId: this.boardId,
      scene: { ...this.view, elements: copyElements(this.view.elements) },
      role: this.role,
      revision: null,
      source,
      pending: false,
      readOnly: this.effectiveReadOnly(),
    }
  }

  private startWatchers(): void {
    if (!this.cloud || !this.options.cloud) return
    const cloud = this.cloud
    this.unsubscribers.push(
      this.options.cloud.watchHead(
        this.boardId,
        (head) => cloud.notifyHead(head),
        (error) => console.warn('[board-core] head listener failed', error),
      ),
    )
    this.unsubscribers.push(
      this.connectivity.subscribe((online) => {
        if (!online) this.handleDisconnect()
        else void this.recover()
      }),
    )
    this.liveRoom?.start()
  }

  /** B21: live edits newer than the head left by an abandoned room are merged and saved. */
  private async recoverRoomRecords(read: ReturnType<LiveRoomController<E>['readRecords']> | null): Promise<void> {
    if (!this.liveRoom || this.readOnly) return
    try {
      const records = await this.liveRoom.recoverRecords(read ?? undefined)
      const newer = records.filter((element) =>
        winsOver(
          element,
          this.view.elements.find((e) => e.id === element.id),
        ),
      )
      if (newer.length) this.applyRemote('room', { elements: newer, appState: {}, files: {} })
    } catch (error) {
      console.warn('[board-core] room recovery read failed', error)
    }
  }

  // ---- local edits ----

  saveLocal(scene: BoardScene<E>, options: { reason?: SaveReason } = {}): SaveLocalResult<E> {
    // Spectators (room at the live editor cap) watch only; their pending edits still save.
    if (this.disposed || !this.loaded || !this.canWrite() || this.room.spectator$.get())
      return { accepted: false, bumped: [] }
    const { elements, bumped } = this.guard.normalize(this.snapshots.snapshot(scene.elements), this.clock.now())
    const previous = this.view
    const changed = changedElements(elements, previous.elements)
    const appState = pickPersistedAppState(scene.appState as Record<string, unknown>)
    const appStateChanged = !shallowEqual(
      appState as Record<string, unknown>,
      pickPersistedAppState(previous.appState as Record<string, unknown>) as Record<string, unknown>,
    )
    const newFiles = Object.keys(scene.files).some(
      (id) => !previous.files[id] || (!previous.files[id].dataURL && scene.files[id].dataURL),
    )
    if (!changed.length && !appStateChanged && !newFiles) return { accepted: false, bumped: [] } // echo / no-op (B34)

    this.view = {
      elements: mergeElements(elements, previous.elements),
      appState,
      files: mergeFiles(previous.files, scene.files),
    }
    if (bumped.length) this.emitRemote({ source: 'local-bump', elements: bumped })
    this.liveRoom?.broadcast(changed) // B37: same versions as the save
    if (this.options.mode === 'local-only') {
      void this.local.maybeCheckpoint(previous, options.reason ?? 'edit')
      this.queueLocalWrite()
      this.refreshStatus()
    } else {
      this.persistView(options.reason ?? 'edit')
    }
    return { accepted: true, bumped }
  }

  /** Local write + (if dirty) debounced cloud save; undo back to the head clears pending (B66). */
  private persistView(
    reason: SaveReason,
    extra: Partial<HistorySaveOptions> & { immediate?: boolean } = {},
  ): Promise<void> {
    this.queueLocalWrite()
    if (!this.cloud) return Promise.resolve()
    const dirty = this.isDirty(this.view)
    if (!dirty && !extra.force) {
      this.cloud.discardPending()
      this.refreshStatus()
      return Promise.resolve()
    }
    const saved = this.cloud.enqueue(this.view, {
      reason,
      label: extra.label ?? null,
      force: extra.force,
      immediate: extra.immediate,
    })
    this.refreshStatus()
    return saved
  }

  private isDirty(scene: BoardScene<E>): boolean {
    if (!this.cloud) return false
    return this.tracker.isDirty(scene, this.cloud.baseElements, this.cloud.baseAppState)
  }

  private queueLocalWrite(): void {
    this.localWriteQueued = true
    if (this.localWriteRunning) return
    this.localWriteRunning = (async () => {
      while (this.localWriteQueued && !this.disposed) {
        this.localWriteQueued = false
        try {
          const record = await this.local.writeLocalEdit(this.view, {
            isDirty: (scene) => this.isDirty(scene),
            downloaded: this.readOnly !== 'not-downloaded',
          })
          this.localPending = record.pending
        } catch (error) {
          console.error('[board-core] local save failed', error)
        }
      }
    })().finally(() => {
      this.localWriteRunning = null
      this.refreshStatus()
    })
  }

  /** Used by history: apply a full scene (restore/checkpoint) and save it now. */
  private commitScene(scene: BoardScene<E>, options: HistorySaveOptions): Promise<void> {
    if (!this.canWrite()) return Promise.reject(new Error('Board is read-only'))
    const previous = this.view
    // The restore result is also handed to the editor, which may mutate those objects.
    const elements = copyElements(scene.elements)
    this.guard.observe(elements)
    this.view = {
      elements: mergeElements(elements, previous.elements),
      appState: { ...scene.appState },
      files: mergeFiles(previous.files, scene.files),
    }
    this.liveRoom?.broadcast(changedElements(this.view.elements, previous.elements))
    if (this.options.mode === 'local-only') {
      if (options.reason !== 'named') void this.local.maybeCheckpoint(previous, options.reason)
      this.queueLocalWrite()
      return this.localWriteRunning ?? Promise.resolve()
    }
    return this.persistView(options.reason, { ...options, immediate: true })
  }

  // ---- remote updates ----

  private applyRemote(source: 'head' | 'room', scene: BoardScene<E>, revision?: number, reason?: SaveReason): void {
    if (this.disposed || !this.loaded) return // during load(), load itself merges the head
    this.guard.observe(scene.elements)
    const current = new Map(this.view.elements.map((element) => [element.id, element]))
    const winners = scene.elements.filter((element) => winsOver(element, current.get(element.id)))
    const files: Record<string, SceneFile> = {}
    for (const [id, file] of Object.entries(scene.files))
      if (file.dataURL && !this.view.files[id]?.dataURL) files[id] = file
    let appState: BoardScene<E>['appState'] | undefined
    if (source === 'head') {
      // Adopt the head's appState unless the user changed it locally since the previous head.
      if (!this.appStateChangedSince(this.persistedAppState)) appState = scene.appState
      this.persistedAppState = { ...scene.appState }
    }
    this.view = {
      elements: mergeElements(this.view.elements, scene.elements),
      appState: appState ? { ...appState } : this.view.appState,
      files: mergeFiles(this.view.files, files),
    }
    if (source === 'head')
      void this.local
        .writeCloudScene(scene, revision ?? null, (s) => this.isDirty(s))
        .then((record) => {
          this.localPending = record.pending // B11
          this.refreshStatus()
        })
    else this.queueLocalWrite()
    if (winners.length || Object.keys(files).length || appState)
      this.emitRemote({ source, elements: winners, files, appState, revision, reason })
    if (source === 'room') this.schedulePeerPersist()
    else this.cancelPeerPersistIfClean()
    this.refreshStatus()
  }

  private appStateChangedSince(base: PersistedAppState): boolean {
    return !shallowEqual({ ...base, ...this.view.appState } as Record<string, unknown>, base as Record<string, unknown>)
  }

  private emitRemote(update: Omit<RemoteSceneUpdate<E>, 'seq'>): void {
    // Hand the editor copies: it may mutate them in place, which must not alter the view or base.
    this.remote$.set({ ...update, elements: copyElements(update.elements), seq: ++this.remoteSeq })
  }

  /** Peer fallback (ADR §2.3): if the author does not persist within 5 s + jitter, an editor peer saves. */
  private schedulePeerPersist(): void {
    if (this.peerTimer != null || !this.cloud || !this.canWrite()) return
    const delay =
      (this.options.peerFallbackMs ?? PEER_PERSIST_FALLBACK_MS) +
      this.clock.random() * (this.options.peerJitterMs ?? PEER_PERSIST_JITTER_MS)
    this.peerTimer = this.clock.setTimeout(() => {
      this.peerTimer = null
      if (!this.disposed && this.canWrite() && this.isDirty(this.view))
        void this.persistView('edit', { immediate: true })
    }, delay)
  }

  private cancelPeerPersistIfClean(): void {
    if (this.peerTimer == null || this.isDirty(this.view)) return
    this.clock.clearTimeout(this.peerTimer)
    this.peerTimer = null
  }

  private handleModeChange(mode: RoomMode, previous: RoomMode): void {
    if (mode === 'collab') {
      // B57: a joiner must see our latest local edits; B43: seed what the head lacks.
      if (this.canWrite()) {
        void this.cloud?.flush()
        const base = buildVersionIndex(this.cloud?.baseElements ?? [])
        this.liveRoom?.seed(this.view.elements.filter((element) => winsOver(element, base.get(element.id))))
      }
    } else if (previous === 'collab' && this.canWrite() && this.isDirty(this.view)) {
      // B58: last person standing persists the merged scene with current appState and files.
      void this.persistView('edit', { immediate: true })
    }
  }

  // ---- connectivity ----

  private handleDisconnect(): void {
    if (this.disposed) return
    this.undoReset$.update((count) => count + 1) // B62
    this.refreshStatus()
  }

  /** B18/B60: re-read the head from the server before accepting edits again. */
  private recover(): Promise<void> {
    if (this.recovering || this.disposed || !this.cloud) return this.recovering ?? Promise.resolve()
    const cloud = this.cloud
    const wasNotDownloaded = this.readOnly === 'not-downloaded'
    if (!this.readOnly || wasNotDownloaded) this.readOnly = 'reconnecting'
    this.refreshStatus()
    this.recovering = (async () => {
      try {
        await cloud.refreshFromServer()
        this.recoverAttempt = 0
        // A newer head was merged into the view and emitted by onRemoteHead.
        if (this.readOnly === 'reconnecting') this.readOnly = null
        cloud.resume()
        if (this.isDirty(this.view)) void this.persistView('edit', { immediate: true })
        if (this.room.mode$.get() === 'collab') {
          const base = buildVersionIndex(cloud.baseElements)
          this.liveRoom?.seed(this.view.elements.filter((element) => winsOver(element, base.get(element.id))))
        }
      } catch (error) {
        if (this.readOnly === 'reconnecting') this.readOnly = wasNotDownloaded ? 'not-downloaded' : null
        const kind = classifyError(error)
        if (kind === 'denied') this.readOnly = 'blocked'
        console.warn('[board-core] reconnect refresh failed', errorMessage(error))
        // The SDK can report the network back before its own connection is re-established;
        // a transient failure must not leave pending edits unsaved until the next focus event.
        if (kind !== 'denied' && kind !== 'invalid') this.scheduleRecoverRetry()
      } finally {
        this.recovering = null
        this.refreshStatus()
      }
    })()
    return this.recovering
  }

  private recoverTimer: unknown = null
  private recoverAttempt = 0

  private scheduleRecoverRetry(): void {
    if (this.disposed || this.recoverTimer != null) return
    const delay = backoffDelay(this.recoverAttempt++, 500, 15_000, this.clock.random)
    this.recoverTimer = this.clock.setTimeout(() => {
      this.recoverTimer = null
      if (!this.disposed && this.connectivity.online()) void this.recover()
    }, delay)
  }

  // ---- public API ----

  async flush(): Promise<void> {
    if (this.localWriteRunning) await this.localWriteRunning
    if (this.cloud?.hasPending) await this.cloud.flush()
  }

  async reconcile(): Promise<void> {
    if (!this.loaded || this.disposed) return
    if (this.cloud) await this.recover()
    else this.refreshStatus()
  }

  setRole(role: BoardRole): void {
    if (role === this.role) return
    this.role = role
    if (this.readOnly === 'blocked' && role !== 'viewer') this.readOnly = null
    if (this.canWrite()) this.cloud?.resume()
    this.liveRoom?.roleChanged() // the room session's canEdit follows the role
    this.refreshStatus()
  }

  /**
   * Stops everything. Unsaved cloud edits stay pending in the local record and
   * are saved on the next open; call `flush()` first on beforeunload or
   * in-app navigation. After dispose nothing is written for this board/user (B08).
   */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.peerTimer != null) this.clock.clearTimeout(this.peerTimer)
    if (this.recoverTimer != null) this.clock.clearTimeout(this.recoverTimer)
    for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe()
    void this.liveRoom?.stop()
    this.cloud?.dispose()
  }

  // ---- status ----

  private canWrite(): boolean {
    return !this.disposed && this.role !== 'viewer' && this.readOnly === null
  }

  private effectiveReadOnly(): ReadOnlyReason | null {
    return this.readOnly ?? (this.role === 'viewer' ? 'viewer' : null)
  }

  private refreshStatus(): void {
    if (this.disposed) return
    const readOnly = this.effectiveReadOnly()
    if (!this.loaded) {
      this.status$.set({ kind: 'loading', pending: false, revision: null, readOnly })
      return
    }
    if (!this.cloud) {
      // Pending only while a device write is in flight, so leaving the page right after an edit
      // warns instead of losing it.
      const pending = this.localWriteRunning !== null || this.localWriteQueued
      this.status$.set({ kind: 'local-only', pending, revision: null, readOnly })
      return
    }
    const cloud: CloudState = this.cloud.state$.get()
    const pending = cloud.pending || this.localPending
    const base = { pending, revision: cloud.revision, readOnly, error: cloud.error, retryAt: cloud.retryAt }
    let kind: SyncStatus['kind']
    if (this.readOnly === 'blocked' || cloud.phase === 'blocked') kind = 'blocked'
    else if (this.readOnly === 'invalid-scene' || cloud.phase === 'conflict') kind = 'conflict'
    else if (this.readOnly === 'reconnecting') kind = 'reconnecting'
    else if (cloud.phase === 'saving') kind = 'saving'
    else if (cloud.phase === 'error') kind = 'error'
    else if (cloud.phase === 'offline' || !this.connectivity.online() || this.readOnly === 'not-downloaded')
      kind = 'offline'
    else kind = pending ? 'saved-locally' : 'synced'
    this.status$.set({ kind, ...base })
  }
}

/** Elements whose stamp differs from the copy in `previous` (or are new). */
function changedElements<E extends SceneElement>(elements: readonly E[], previous: readonly E[]): E[] {
  const byId = new Map(previous.map((element) => [element.id, element]))
  return elements.filter((element) => {
    const old = byId.get(element.id)
    return !old || old.version !== element.version || old.versionNonce !== element.versionNonce
  })
}

/** Union of file maps; a descriptor without bytes never replaces one with bytes (B85). */
function mergeFiles(
  base: Readonly<Record<string, SceneFile>>,
  incoming: Readonly<Record<string, SceneFile>>,
): Record<string, SceneFile> {
  const files: Record<string, SceneFile> = { ...base }
  for (const [id, file] of Object.entries(incoming)) if (file.dataURL || !files[id]?.dataURL) files[id] = file
  return files
}
