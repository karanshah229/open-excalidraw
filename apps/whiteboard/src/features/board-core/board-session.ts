/**
 * The seam between the board editor and a board core (ADR 008 §2.4).
 *
 * The editor talks only to `BoardSession`. Phase 1 wraps the v1 core behind it;
 * `createV2BoardSession` (v2-board-session.ts) implements it on the v2 core.
 * Types only; no runtime code.
 */
import type { PersistedAppState, SaveReason, SceneElement } from './format'

export type Unsubscribe = () => void

/** A value that changes over time. `get()` is synchronous (useSyncExternalStore-friendly). */
export interface Subscribable<T> {
  get(): T
  subscribe(listener: (value: T) => void): Unsubscribe
}

export type BoardRole = 'owner' | 'editor' | 'viewer'

/** Excalidraw's BinaryFileData shape (bytes as a data URL). */
export interface SceneFile {
  id: string
  mimeType: string
  dataURL: string
  created: number
  lastRetrieved?: number
}

export interface BoardScene<E extends SceneElement = SceneElement> {
  /** All elements including `isDeleted` tombstones (getSceneElementsIncludingDeleted). */
  elements: readonly E[]
  appState: PersistedAppState
  files: Readonly<Record<string, SceneFile>>
}

export type ReadOnlyReason =
  | 'viewer' // role is viewer
  | 'not-downloaded' // the cloud scene was never downloaded on this device (B10)
  | 'reconnecting' // re-reading the server head after a reconnect (B60)
  | 'blocked' // permanent denial, e.g. project deleted or access revoked (B73, B79)
  | 'invalid-scene' // the cloud object failed validation (conflict view)

export interface LoadedBoard<E extends SceneElement = SceneElement> {
  boardId: string
  scene: BoardScene<E>
  role: BoardRole
  /** Cloud head revision the scene is based on; null for a new or local-only board. */
  revision: number | null
  /** Where the scene came from. */
  source: 'cloud' | 'local' | 'empty'
  /** True when local edits are not yet in the cloud (they will be saved). */
  pending: boolean
  readOnly: ReadOnlyReason | null
}

export type SyncStatusKind =
  | 'loading'
  | 'local-only' // board never syncs (guest local board): "Saved to this device only"
  | 'saved-locally' // local copy written, cloud save pending
  | 'saving'
  | 'synced'
  | 'offline'
  | 'reconnecting'
  | 'error' // cloud save failed; retrying with backoff (B12)
  | 'blocked' // permanent denial; no retries until access changes (B79)
  | 'conflict' // only for a cloud scene that failed validation

export interface SyncStatus {
  kind: SyncStatusKind
  /** Unsaved cloud changes exist: the editor warns on close (B67). */
  pending: boolean
  revision: number | null
  readOnly: ReadOnlyReason | null
  error?: string
  /** Epoch ms of the next automatic retry. */
  retryAt?: number
}

/**
 * Remote state for the editor to merge with LWW (`mergeElements`). The editor
 * MUST apply it with `captureUpdate: CaptureUpdateAction.NEVER` (B41) and must
 * not treat the resulting `onChange` as a user edit (B34). As a second line of
 * defence, `saveLocal` ignores scenes whose content equals what the session
 * already knows, so an echoed remote apply never saves or broadcasts.
 */
export interface RemoteSceneUpdate<E extends SceneElement = SceneElement> {
  source: 'head' | 'room' | 'local-bump'
  elements: readonly E[]
  files?: Readonly<Record<string, SceneFile>>
  appState?: PersistedAppState
  revision?: number
  reason?: SaveReason
  /** Monotonic sequence number so subscribers can ignore duplicates. */
  seq: number
}

export interface Peer {
  sessionId: string
  uid: string
  name: string
  color: string
  avatarUrl?: string
  cursor: { x: number; y: number } | null
  selectedIds: string[]
  role: BoardRole
}

export type RoomMode = 'off' | 'solo' | 'collab'

export interface LiveRoom<E extends SceneElement = SceneElement> {
  /** 'solo' subscribes only to the session list; 'collab' streams elements and presence (B56). */
  mode$: Subscribable<RoomMode>
  /** Remote sessions only; never includes this tab (B48). */
  peers$: Subscribable<Peer[]>
  /**
   * True when this tab joined after the first `MAX_LIVE_EDITORS` sessions (v1's cap of 10 live
   * editors): it watches live but cannot edit, broadcast or publish presence until a slot frees up.
   */
  spectator$: Subscribable<boolean>
  /** Sends changed elements to peers (collab mode only); the session calls this from saveLocal. */
  broadcast(elements: readonly E[]): void
  /** Throttled ~33 ms; pass null to hide the cursor. */
  setCursor(cursor: { x: number; y: number } | null, selectedIds?: readonly string[]): void
}

export interface HistoryVersionSummary {
  /** Opaque id for load/restore (cloud: revision as string; local: checkpoint id). */
  id: string
  revision: number | null
  createdAt: number | null
  createdBy: string | null
  elementCount: number
  reason: SaveReason
  label: string | null
}

export interface HistoryPage {
  items: HistoryVersionSummary[]
  /** Pass back to `list` for the next page; null when there are no more. */
  nextCursor: string | null
}

export interface RestoreResult<E extends SceneElement = SceneElement> {
  /** The scene to apply (with `captureUpdate: NEVER`). */
  scene: BoardScene<E>
  /** Always true: the initiator must clear undo so Ctrl+Z cannot undo a restore (ADR §2.2). */
  clearUndo: true
  /** Resolves when the restore is durable in the cloud (local-only boards: stored locally). */
  saved: Promise<void>
}

export interface BoardHistory<E extends SceneElement = SceneElement> {
  /** Never writes (B26). Works offline for local boards; cloud boards reject with an offline error (B27). */
  list(options?: { cursor?: string | null; limit?: number }): Promise<HistoryPage>
  /** Preview; never writes (B26). */
  load(versionId: string): Promise<BoardScene<E>>
  /** Restore as a normal edit that wins LWW; saved with reason `restore`. Viewers are refused (B28). */
  restore(versionId: string): Promise<RestoreResult<E>>
  /** Saves the current scene as a named version. */
  checkpoint(label: string): Promise<void>
}

export interface SaveLocalResult<E extends SceneElement = SceneElement> {
  /** False when the call was ignored (viewer, read-only, or no content change). */
  accepted: boolean
  /**
   * Elements whose version was bumped (deletion / undo resurrection, B36). The
   * session also emits them on `remote$` with source `local-bump`; the editor
   * applies them with `captureUpdate: NEVER` so later edits build on them.
   */
  bumped: readonly E[]
}

export interface BoardSession<E extends SceneElement = SceneElement> {
  readonly boardId: string
  load(): Promise<LoadedBoard<E>>
  /**
   * Call only for user-initiated (or explicit programmatic, e.g. MCP) edits,
   * never for load normalization (B02, B65, B94). Writes the local copy first,
   * broadcasts in collab mode, and schedules a debounced cloud save.
   */
  saveLocal(scene: BoardScene<E>, options?: { reason?: SaveReason }): SaveLocalResult<E>
  /** Forces pending local and cloud writes now (beforeunload, collab upgrade, navigation). */
  flush(): Promise<void>
  /** Re-read the head from the server and recompute status (mount, focus; B13). */
  reconcile(): Promise<void>
  status$: Subscribable<SyncStatus>
  remote$: Subscribable<RemoteSceneUpdate<E> | null>
  /** Increments whenever the editor must clear undo (disconnect, offline; B62). */
  undoReset$: Subscribable<number>
  room: LiveRoom<E>
  history: BoardHistory<E>
  /** Apply a live role change (B48, B72). */
  setRole(role: BoardRole): void
  dispose(): void
}
