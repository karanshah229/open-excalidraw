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
  ReadOnlyReason,
  RemoteSceneUpdate,
  RoomMode,
  SaveLocalResult,
  SyncStatus,
} from './board-session'
import { CloudSceneStore, type InitialCloudHead } from './cloud-scene-store'
import { PEER_PERSIST_FALLBACK_MS, PEER_PERSIST_JITTER_MS, type SaveReason, type SceneElement } from './format'
import { createCloudHistory, createLocalHistory, type HistoryHost, type HistorySaveOptions } from './history-client'
import { LiveRoomController } from './live-room'
import { LocalSceneStore, type LocalSceneRecord } from './local-scene-store'
import { LOCAL_WRITE_DEBOUNCE_MS } from './local-write-scheduler'
import {
  buildVersionIndex,
  compareStamps,
  copyElements,
  unpersistedElements,
  winsOver,
  type VersionIndex,
} from './merge'
import {
  ValueStore,
  browserConnectivity,
  classifyError,
  errorMessage,
  shallowEqual,
  systemClock,
  type Clock,
  type Connectivity,
} from './runtime'
import { SessionCreation, type BoardCreation } from './session-creation'
import { DeviceWrites } from './session-device-writes'
import { SessionRecovery } from './session-recovery'
import {
  BoardLoadError,
  LOAD_CLOUD_WRITE_DELAY_MS,
  MAX_SEED_ELEMENTS,
  OfflineRoom,
  readOnlyAfterFailedLoad,
  withDeviceEdits,
  type V2BoardSessionOptions,
} from './session-parts'
import { cloudSyncStatus, notLoadedStatus } from './session-status'
import { SessionView } from './session-view'

export { BoardLoadError, MAX_SEED_ELEMENTS, type V2BoardSessionOptions } from './session-parts'
export type { BoardCreation, CreationResult } from './session-creation'

type LocalRecord<E extends SceneElement> = LocalSceneRecord<E> | undefined

const EMPTY_SCENE: BoardScene = { elements: [], appState: {}, files: {} }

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
  private readonly devices: DeviceWrites<E>
  private readonly cloud: CloudSceneStore<E> | null
  private readonly liveRoom: LiveRoomController<E> | null
  /** The session's knowledge of the editor's scene (session-view.ts). */
  private readonly view: SessionView<E>
  private role: BoardRole
  private readOnly: ReadOnlyReason | null = null
  private loaded = false
  /** The cloud load failed while online: the session never loaded (no base, no room, no saves). */
  private loadError: BoardLoadError | null = null
  private disposed = false
  private localPending = false
  private remoteSeq = 0
  private readonly unsubscribers: Array<() => void> = []
  private peerTimer: unknown = null
  /**
   * Stamps of the peers' live copies (room records) the view holds: a delta save carries this tab's
   * edits only, so ten tabs do not resend each other's work (delta saves, design §4.5). The peer
   * fallback and the end of a collaboration adopt them, to save a vanished author's edits.
   */
  private readonly peerCopies = new Map<string, { version: number; versionNonce: number }>()
  /** B18/B60: re-reads the head after a reconnect (cloud boards). */
  private readonly recovery: SessionRecovery<boolean>
  /** A board created on this device opened before its head existed: the head's creation (session-creation.ts). */
  private creation: SessionCreation<E> | null = null

  constructor(private readonly options: V2BoardSessionOptions<E>) {
    this.boardId = options.boardId
    this.role = options.role
    this.clock = options.clock ?? systemClock
    this.connectivity = options.connectivity ?? browserConnectivity()
    this.view = new SessionView<E>(() =>
      this.cloud ? { elements: this.cloud.baseElements, appState: this.cloud.baseAppState } : null,
    )
    this.local = new LocalSceneStore<E>({
      backend: options.local,
      boardId: options.boardId,
      ownerUid: options.ownerUid,
      clock: this.clock,
    })
    this.devices = new DeviceWrites<E>({
      local: this.local,
      clock: this.clock,
      writeOptions: options.localWriteOptions,
      view: () => this.view.scene,
      isDirty: (scene) => this.view.isDirty(scene),
      notDownloaded: () => this.readOnly === 'not-downloaded',
      recorded: (pending) => {
        this.localPending = pending
      },
      settled: () => this.refreshStatus(),
    })
    this.status$ = new ValueStore<SyncStatus>(notLoadedStatus(null, null), (a, b) => shallowEqual(a, b))
    this.cloud = this.createCloudStore()
    this.liveRoom = this.createLiveRoom()
    this.room = this.liveRoom ?? new OfflineRoom<E>()
    this.history = this.createHistory()
    this.recovery = this.createRecovery()
  }

  private createRecovery(): SessionRecovery<boolean> {
    return new SessionRecovery<boolean>({
      clock: this.clock,
      online: () => this.connectivity.online(),
      stopped: () => this.disposed,
      started: () => {
        const wasNotDownloaded = this.readOnly === 'not-downloaded'
        if (!this.readOnly || wasNotDownloaded) this.readOnly = 'reconnecting'
        this.refreshStatus()
        return wasNotDownloaded
      },
      refresh: () => this.cloud!.refreshFromServer(),
      succeeded: () => this.recovered(),
      failed: (error, wasNotDownloaded) => this.recoveryFailed(error, wasNotDownloaded),
      settled: () => this.refreshStatus(),
    })
  }

  private createCloudStore(): CloudSceneStore<E> | null {
    const { options } = this
    if (options.mode !== 'cloud') return null
    if (!options.cloud) throw new Error('cloud mode needs a CloudBackend')
    const cloud = new CloudSceneStore<E>({
      ...options.cloudOptions,
      boardId: options.boardId,
      backend: options.cloud,
      projectId: options.projectId ?? null,
      ownerId: options.boardOwnerId ?? null,
      clock: this.clock,
      connectivity: this.connectivity,
      canSave: () => this.canWrite(),
      isPeerCopy: (element) => this.isPeerCopy(element),
      knownFiles: () => this.view.scene.files,
      onRemoteHead: ({ head, scene, changed }) => this.applyRemote('head', scene, head.revision, head.reason, changed),
      onCommitted: (head, object) => {
        // Our own committed appState is now the persisted baseline, so a later remote
        // head's appState (e.g. a collaborator's background change) is adopted.
        this.view.setPersistedAppState(object.appState)
        // The device record learns the new base with the next coalesced local write instead of a
        // read and rewrite of the whole record per commit (big boards, backlog item 11). That write
        // recomputes `pending` from the record merged with the view (B07); the status follows the
        // view right away.
        this.devices.noteCommit(head?.revision ?? null)
        this.localPending = this.view.isDirty()
        this.devices.requestViewWrite()
        if (this.liveRoom) {
          const persisted = buildVersionIndex(object.elements)
          void this.liveRoom.cleanupPersisted(persisted)
          this.prunePeerCopies(persisted)
        }
        this.refreshStatus()
      },
    })
    this.unsubscribers.push(cloud.state$.subscribe(() => this.refreshStatus()))
    return cloud
  }

  private createLiveRoom(): LiveRoomController<E> | null {
    const { options } = this
    if (options.mode !== 'cloud' || !options.room) return null
    return new LiveRoomController<E>({
      transport: options.room,
      identity: options.identity,
      clock: this.clock,
      activity: options.activity,
      maxEditors: options.maxLiveEditors,
      getRole: () => this.role,
      getElements: () => options.getRenderedElements?.() ?? this.view.scene.elements,
      onRemoteElements: (elements) => this.applyRemote('room', { elements, appState: {}, files: {} }),
      onModeChange: (mode, previous) => this.handleModeChange(mode, previous),
      onConnectionChange: (connected, reconnect) => {
        if (!connected) this.handleDisconnect()
        else if (reconnect) void this.recover()
      },
    })
  }

  private createHistory(): BoardHistory<E> {
    const host: HistoryHost<E> = {
      getRole: () => this.role,
      getCurrentScene: () => this.view.scene,
      save: (scene, saveOptions) => this.commitScene(scene, saveOptions),
    }
    const backend = this.options.cloud
    if (!this.cloud || !backend) return createLocalHistory<E>({ local: this.local, host, clock: this.clock })
    return createCloudHistory<E>({
      boardId: this.boardId,
      backend,
      host,
      baseElements: () => this.cloud?.baseElements ?? [],
      knownFiles: () => this.view.scene.files,
      connectivity: this.connectivity,
      clock: this.clock,
    })
  }

  // ---- load ----

  async load(): Promise<LoadedBoard<E>> {
    const cloud = this.cloud
    const creation = cloud ? this.options.creation?.() : null
    // The abandoned-room read (B21) runs while the scene loads; its result is applied after the
    // load exactly as before, and ignored when the board turns out read-only. A board whose head is
    // still being created has no room access yet: its room is read once the head exists.
    const roomRead = creation ? null : (this.liveRoom?.readRecords() ?? null)
    roomRead?.catch(() => {})
    const record = await this.local.read()
    if (!cloud) return this.loadLocalOnly(record)
    if (creation) return this.loadBeforeHead(cloud, record, creation)

    if (record) this.view.reset(record.scene)
    let source: LoadedBoard<E>['source'] = record ? 'local' : 'empty'
    try {
      if (await this.loadFromCloud(cloud, record)) source = 'cloud'
    } catch (error) {
      this.useLocalCopy(error, record)
    }
    this.loaded = true
    this.localPending = cloud.hasPending || Boolean(record?.pending)
    this.startWatchers(cloud)
    await this.recoverRoomRecords(roomRead)
    this.refreshStatus()
    return this.loadedBoard(source, cloud.currentHead?.revision ?? null, this.status$.get().pending)
  }

  /** Loads the head and merges this device's unsaved edits on top. True when the board has a head. */
  private async loadFromCloud(cloud: CloudSceneStore<E>, record: LocalRecord<E>): Promise<boolean> {
    const snapshot = await cloud.load(await this.options.initialHead?.())
    const cloudScene = snapshot.scene
    const { scene, pending } = await withDeviceEdits(record, cloudScene, {
      now: this.clock.now(),
      role: this.role,
      legacyLocalScene: this.options.legacyLocalScene,
      isDirty: (merged) => this.view.isDirty(merged),
    })
    this.view.observe(cloudScene.elements)
    this.view.observe(scene.elements)
    this.view.reset(scene)
    this.view.setPersistedAppState(cloudScene.appState)
    // B11, after the first render: storing a big scene costs about a second of main thread.
    this.devices.scheduleCloudScene(cloudScene, snapshot.head?.revision ?? null, LOAD_CLOUD_WRITE_DELAY_MS)
    if (pending) void this.persistView('edit')
    return Boolean(snapshot.head)
  }

  /**
   * The cloud load failed. Online, yet the head or its scene object could not be downloaded (a
   * Storage or network failure): without a base this session must not report "synced", save, or
   * seed the room (it would seed every element: dev stress finding 2), so nothing starts; the
   * editor shows "Could not load board" with Retry, and the local copy stays untouched (throws).
   * Offline: a copy this device downloaded before stays editable locally (B09, B12); saves and the
   * live room wait until the head is downloaded (recover()).
   */
  private useLocalCopy(error: unknown, record: LocalRecord<E>): void {
    const kind = classifyError(error)
    if (kind !== 'denied' && kind !== 'invalid' && this.connectivity.online()) {
      console.warn('[board-core] cloud load failed while online; board not loaded', errorMessage(error))
      this.loadError = new BoardLoadError(error)
      this.readOnly = 'not-downloaded'
      this.refreshStatus()
      throw this.loadError
    }
    this.readOnly = readOnlyAfterFailedLoad(kind, record?.downloaded) ?? this.readOnly
    if (!record?.downloaded && kind !== 'denied') this.view.reset(EMPTY_SCENE as BoardScene<E>)
    this.view.observe(this.view.scene.elements)
    console.warn('[board-core] cloud load failed; using the local copy', errorMessage(error))
  }

  /**
   * A board created on this device (session-creation.ts): this device's copy, or the empty board
   * (plus any unsynced v1 draft, as on a cloud load), opens at once. The head is created in the
   * background; the cloud store queues saves until it exists and then saves through the usual CAS.
   * The head listener and the live room start once the head exists (the rules and the room access
   * mirror need the board's metadata, which the creation call writes).
   */
  private async loadBeforeHead(
    cloud: CloudSceneStore<E>,
    record: LocalRecord<E>,
    source: BoardCreation<E>,
  ): Promise<LoadedBoard<E>> {
    cloud.awaitHead()
    const scene = record
      ? record.scene
      : (
          await withDeviceEdits(undefined, EMPTY_SCENE as BoardScene<E>, {
            now: this.clock.now(),
            role: this.role,
            legacyLocalScene: this.options.legacyLocalScene,
            isDirty: (merged) => this.view.isDirty(merged),
          })
        ).scene
    this.view.observe(scene.elements)
    this.view.reset(scene)
    this.loaded = true
    // Pending until the head holds it: everything the view has beyond the (empty) base.
    this.localPending = Boolean(record?.pending) || this.view.isDirty()
    const creation = new SessionCreation<E>(source, {
      clock: this.clock,
      online: () => this.connectivity.online(),
      stopped: () => this.disposed,
      created: (initial) => this.headCreated(cloud, initial),
      failed: (failure) => {
        cloud.creationFailed(failure)
        this.refreshStatus()
      },
    })
    this.creation = creation
    this.watchConnectivity()
    if (this.liveRoom) this.startRoomOnceDownloaded(cloud, this.liveRoom)
    void creation.run()
    this.refreshStatus()
    return this.loadedBoard(record ? 'local' : 'empty', null, this.status$.get().pending)
  }

  /** The head exists: it becomes the base (a head with content merges LWW into the view), and what waited is saved. */
  private async headCreated(cloud: CloudSceneStore<E>, initial: InitialCloudHead<E>): Promise<void> {
    await cloud.headCreated(initial)
    if (this.disposed) return
    this.watchHead(cloud)
    this.localPending = this.view.isDirty()
    if (this.localPending) void this.persistView('edit', { immediate: true })
    this.refreshStatus()
    await this.recoverRoomRecords(null)
  }

  private async loadLocalOnly(record: LocalRecord<E>): Promise<LoadedBoard<E>> {
    let scene = record?.scene ?? null
    let source: LoadedBoard<E>['source'] = record ? 'local' : 'empty'
    if (!scene && this.options.legacyLocalScene) {
      scene = await this.options.legacyLocalScene()
      if (scene) {
        source = 'local'
        await this.local.writeLocalEdit(scene, { isDirty: () => false, downloaded: true })
      }
    }
    this.view.reset(scene ?? (EMPTY_SCENE as BoardScene<E>))
    this.view.observe(this.view.scene.elements)
    this.loaded = true
    this.refreshStatus()
    return this.loadedBoard(source, null, false)
  }

  private loadedBoard(source: LoadedBoard<E>['source'], revision: number | null, pending: boolean): LoadedBoard<E> {
    return {
      boardId: this.boardId,
      scene: this.view.copy(),
      role: this.role,
      revision,
      source,
      pending,
      readOnly: this.effectiveReadOnly(),
    }
  }

  private startWatchers(cloud: CloudSceneStore<E>): void {
    if (!this.options.cloud) return
    this.watchHead(cloud)
    this.watchConnectivity()
    if (this.liveRoom) this.startRoomOnceDownloaded(cloud, this.liveRoom)
  }

  /** The persisted scene's listeners: the head, and its pending deltas (delta saves). */
  private watchHead(cloud: CloudSceneStore<E>): void {
    const backend = this.options.cloud
    if (!backend) return
    this.unsubscribers.push(
      backend.watchHead(
        this.boardId,
        (head) => cloud.notifyHead(head),
        (error) => console.warn('[board-core] head listener failed', error),
      ),
    )
    const watchDeltas = () =>
      backend.watchDeltas(
        this.boardId,
        (changes) => cloud.notifyDeltas(changes),
        (error) => console.warn('[board-core] delta listener failed', error),
      )
    if (cloud.currentHead) {
      this.unsubscribers.push(watchDeltas())
      return
    }
    // A new board has no head until its first save: the rules deny the delta listener until then.
    const unsubscribe = cloud.state$.subscribe((state) => {
      if (state.revision === null || this.disposed) return
      unsubscribe()
      this.unsubscribers.push(watchDeltas())
    })
    this.unsubscribers.push(unsubscribe)
  }

  private watchConnectivity(): void {
    this.unsubscribers.push(
      this.connectivity.subscribe((online) => {
        if (!online) this.handleDisconnect()
        else void this.recover()
      }),
    )
  }

  /** B10: no live room (no broadcast, no seeding) until this session has downloaded the head. */
  private startRoomOnceDownloaded(cloud: CloudSceneStore<E>, room: LiveRoomController<E>): void {
    if (cloud.state$.get().hasBase) {
      room.start()
      return
    }
    const unsubscribe = cloud.state$.subscribe((state) => {
      if (!state.hasBase || this.disposed) return
      unsubscribe()
      room.start()
    })
    this.unsubscribers.push(unsubscribe)
  }

  /** B21: live edits newer than the head left by an abandoned room are merged and saved. */
  private async recoverRoomRecords(read: ReturnType<LiveRoomController<E>['readRecords']> | null): Promise<void> {
    if (!this.liveRoom || this.readOnly) return
    try {
      const records = await this.liveRoom.recoverRecords(read ?? undefined)
      const newer = records.filter((element) => winsOver(element, this.view.get(element.id)))
      if (newer.length) this.applyRemote('room', { elements: newer, appState: {}, files: {} })
      // Their authors are gone: these are saved like this tab's own edits.
      for (const element of newer) this.peerCopies.delete(element.id)
    } catch (error) {
      console.warn('[board-core] room recovery read failed', error)
    }
  }

  // ---- local edits ----

  saveLocal(scene: BoardScene<E>, options: { reason?: SaveReason } = {}): SaveLocalResult<E> {
    // A spectator (beyond the live editor cap) cannot edit: the editor is in view mode. An edit that
    // races the switch to spectator still reaches here; it is saved (never broadcast: the room
    // writes nothing for a spectator). Refusing it left it on the canvas, unsaved, with the status
    // "synced" (chaos stress, 15 editors, 2026-12-22).
    if (this.disposed || !this.loaded || !this.canWrite()) return { accepted: false, bumped: [] }
    const applied = this.view.applyLocal(scene, this.clock.now())
    if (!applied) return { accepted: false, bumped: [] } // echo / no-op (B34)
    const { previous, changed, bumped } = applied
    if (bumped.length) this.emitRemote({ source: 'local-bump', elements: bumped })
    this.liveRoom?.broadcast(changed) // B37: same versions as the save
    const reason = options.reason ?? 'edit'
    if (this.cloud) {
      void this.persistView(reason)
    } else {
      void this.local.maybeCheckpoint(previous, reason)
      this.devices.requestViewWrite()
      this.refreshStatus()
    }
    return { accepted: true, bumped }
  }

  /** Local write + (if dirty) debounced cloud save; undo back to the head clears pending (B66). */
  private persistView(
    reason: SaveReason,
    extra: Partial<HistorySaveOptions> & { immediate?: boolean } = {},
  ): Promise<void> {
    this.devices.requestViewWrite()
    if (!this.cloud) return Promise.resolve()
    if (!extra.force && !this.view.isDirty()) {
      this.cloud.discardPending()
      this.refreshStatus()
      return Promise.resolve()
    }
    const saved = this.cloud.enqueue(this.view.scene, {
      reason,
      label: extra.label ?? null,
      force: extra.force,
      immediate: extra.immediate,
    })
    this.refreshStatus()
    return saved
  }

  /** Used by history: apply a full scene (restore/checkpoint) and save it now. */
  private commitScene(scene: BoardScene<E>, options: HistorySaveOptions): Promise<void> {
    if (!this.canWrite()) return Promise.reject(new Error('Board is read-only'))
    const { previous, changed } = this.view.applyScene(scene)
    this.liveRoom?.broadcast(changed)
    if (this.cloud) return this.persistView(options.reason, { ...options, immediate: true })
    if (options.reason !== 'named') void this.local.maybeCheckpoint(previous, options.reason)
    this.devices.requestViewWrite()
    return this.devices.flushView()
  }

  // ---- remote updates ----

  private applyRemote(
    source: 'head' | 'room',
    scene: BoardScene<E>,
    revision?: number,
    reason?: SaveReason,
    changed?: readonly E[],
  ): void {
    if (this.disposed || !this.loaded) return // during load(), load itself merges the head
    // New deltas: only their elements are merged (not the whole scene per delta); the device
    // record still stores the whole persisted scene below.
    const { winners, files, appState } = this.view.applyRemote(
      source,
      changed ? { ...scene, elements: changed } : scene,
    )
    if (source === 'head')
      this.devices.scheduleCloudScene(scene, revision ?? null, LOCAL_WRITE_DEBOUNCE_MS) // B11
    else this.noteRoomEdit(winners)
    if (winners.length || Object.keys(files).length || appState)
      this.emitRemote({ source, elements: winners, files, appState, revision, reason })
    if (source === 'room') this.schedulePeerPersist()
    else this.cancelPeerPersistIfClean()
    this.refreshStatus()
  }

  /**
   * Pending (close warning, status) follows the view now, not the coalesced device write: a peer's
   * live edit not yet in the head is unsaved here until someone persists it.
   */
  private noteRoomEdit(winners: readonly E[]): void {
    for (const element of winners)
      this.peerCopies.set(element.id, { version: element.version ?? 0, versionNonce: element.versionNonce ?? 0 })
    if (winners.length && !this.localPending && this.view.isDirty()) this.localPending = true
    this.devices.requestViewWrite()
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
      this.adoptPeerCopies()
    }, delay)
  }

  /** The view's copy of this element is a peer's live edit, not ours: a delta leaves it to its author. */
  private isPeerCopy(element: E): boolean {
    const copy = this.peerCopies.get(element.id)
    return copy?.version === (element.version ?? 0) && copy.versionNonce === (element.versionNonce ?? 0)
  }

  /** Saves what peers left unsaved (a vanished author, the end of a collaboration) as this tab's edits. */
  private adoptPeerCopies(): void {
    this.peerCopies.clear()
    this.persistNowIfDirty()
  }

  /** Forgets peer copies that are persisted, or that the view no longer holds (replaced by a newer copy). */
  private prunePeerCopies(persisted: VersionIndex): void {
    for (const [id, stamp] of this.peerCopies) {
      const copy = this.view.get(id)
      const replaced = copy?.version !== stamp.version || copy.versionNonce !== stamp.versionNonce
      const saved = persisted.has(id) && compareStamps(persisted.get(id)!, stamp) >= 0
      if (replaced || saved) this.peerCopies.delete(id)
    }
  }

  private persistNowIfDirty(): void {
    if (!this.disposed && this.canWrite() && this.view.isDirty()) void this.persistView('edit', { immediate: true })
  }

  private cancelPeerPersistIfClean(): void {
    if (this.peerTimer == null || this.view.isDirty()) return
    this.clock.clearTimeout(this.peerTimer)
    this.peerTimer = null
  }

  private handleModeChange(mode: RoomMode, previous: RoomMode): void {
    if (mode === 'collab' && this.canWrite()) {
      // B57: a joiner must see our latest local edits; B43: seed what the head lacks.
      void this.cloud?.flush()
      this.seedUnpersisted()
    } else if (mode !== 'collab' && previous === 'collab') {
      // B58: last person standing persists the merged scene with current appState and files.
      this.adoptPeerCopies()
    }
  }

  /**
   * Seeds what the head lacks (B43, B57): only elements newer than a downloaded base, and at most
   * MAX_SEED_ELEMENTS of them (more reach peers through the head the caller's flush commits).
   */
  private seedUnpersisted(): void {
    if (!this.liveRoom || !this.cloud?.state$.get().hasBase) return
    const unpersisted = unpersistedElements(this.view.scene.elements, buildVersionIndex(this.cloud.baseElements))
    if (unpersisted.length > MAX_SEED_ELEMENTS) {
      console.warn(
        `[board-core] ${unpersisted.length} unsaved elements reach peers through the next save, not the live room`,
      )
      return
    }
    this.liveRoom.seed(unpersisted)
  }

  // ---- connectivity ----

  private handleDisconnect(): void {
    if (this.disposed) return
    this.undoReset$.update((count) => count + 1) // B62
    this.refreshStatus()
  }

  /**
   * B18/B60: re-read the head from the server before accepting edits again. While the head of a
   * board created here is still being created there is no head to re-read: the creation runs now.
   */
  private recover(): Promise<void> {
    if (this.creation && !this.creation.created) {
      this.cloud?.creationRetrying()
      this.refreshStatus()
      return this.creation.run()
    }
    return this.cloud ? this.recovery.run() : Promise.resolve()
  }

  private recovered(): void {
    // A newer head was merged into the view and emitted by onRemoteHead.
    if (this.readOnly === 'reconnecting') this.readOnly = null
    this.cloud?.resume()
    if (this.view.isDirty()) void this.persistView('edit', { immediate: true })
    if (this.room.mode$.get() === 'collab') this.seedUnpersisted()
  }

  /** True when the failure is transient (the recovery retries). */
  private recoveryFailed(error: unknown, wasNotDownloaded: boolean): boolean {
    if (this.readOnly === 'reconnecting') this.readOnly = wasNotDownloaded ? 'not-downloaded' : null
    const kind = classifyError(error)
    if (kind === 'denied') this.readOnly = 'blocked'
    console.warn('[board-core] reconnect refresh failed', errorMessage(error))
    // The SDK can report the network back before its own connection is re-established;
    // a transient failure must not leave pending edits unsaved until the next focus event.
    return kind !== 'denied' && kind !== 'invalid'
  }

  // ---- public API ----

  async flush(): Promise<void> {
    await Promise.all([this.devices.flush(), this.cloud?.hasPending ? this.cloud.flush() : Promise.resolve()])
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
    if (this.canWrite() && this.creation && !this.creation.created) void this.recover()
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
    // Edits this session accepted are written to this device (its own uid/board key) right away,
    // so they are saved on the next open; nothing new is accepted.
    void this.devices.flush()
    this.devices.close()
    this.disposed = true
    if (this.peerTimer != null) this.clock.clearTimeout(this.peerTimer)
    this.recovery.dispose()
    this.creation?.dispose()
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
    if (!this.disposed) this.status$.set(this.currentStatus())
  }

  private currentStatus(): SyncStatus {
    const readOnly = this.effectiveReadOnly()
    if (!this.loaded) return notLoadedStatus(readOnly, this.loadError)
    // Local-only: pending only while a device write is in flight, so leaving the page right after an
    // edit warns instead of losing it.
    if (!this.cloud) return { kind: 'local-only', pending: this.devices.busy, revision: null, readOnly }
    return cloudSyncStatus({
      cloud: this.cloud.state$.get(),
      sessionReadOnly: this.readOnly,
      readOnly,
      online: this.connectivity.online(),
      localPending: this.localPending,
    })
  }
}
