/**
 * What a board session is made from: its options, its load error, the room of a board without
 * collaboration, and the pure parts of its load (v2-board-session.ts).
 */
import type { BoardRole, BoardScene, LiveRoom, Peer, ReadOnlyReason, RoomMode } from './board-session'
import type { CloudBackend } from './cloud-backend'
import type { CloudSceneStoreOptions, InitialCloudHead } from './cloud-scene-store'
import type { SceneElement } from './format'
import type { ActivitySource, RoomIdentity } from './live-room'
import type { KeyValueBackend } from './local-backend'
import { mergeScenes, type LocalSceneRecord } from './local-scene-store'
import type { LocalWriteSchedulerOptions } from './local-write-scheduler'
import { rebaseStaleLocal } from './merge'
import type { RoomTransport } from './room-transport'
import type { BoardCreation } from './session-creation'
import { ValueStore, errorMessage, type Clock, type Connectivity, type ErrorClass } from './runtime'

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
  /**
   * A board created on this device that may have no head yet (the opener knows its origin; never
   * guessed from an empty scene). The first load then opens this device's copy without waiting for
   * the head, creates the head in the background, and keeps saves queued until it exists
   * (session-creation.ts). Called once, by the first load; null: load the head as usual.
   */
  creation?: () => BoardCreation<E> | null | undefined
  /** Live editor cap (default MAX_LIVE_EDITORS); later joiners are spectators. */
  maxLiveEditors?: number
  peerFallbackMs?: number
  peerJitterMs?: number
  cloudOptions?: Partial<
    Pick<
      CloudSceneStoreOptions<E>,
      | 'debounceMs'
      | 'maxWaitMs'
      | 'minIntervalMs'
      | 'maxConflictRetries'
      | 'conflictBaseMs'
      | 'retryBaseMs'
      | 'retryMaxMs'
      | 'deltaSaves'
    >
  >
  /** Local write coalescing (tests); defaults in local-write-scheduler.ts. */
  localWriteOptions?: Partial<Pick<LocalWriteSchedulerOptions, 'debounceMs' | 'minIntervalMs' | 'maxIntervalMs'>>
}

/**
 * Most unpersisted elements seeded into the live room on entering collaboration or reconnecting
 * (one RTDB transaction each). More than that (a large offline import) reaches peers through the
 * head the accompanying flush commits, instead of thousands of transactions (dev stress finding 2).
 */
export const MAX_SEED_ELEMENTS = 200

/** The scene downloaded on open is stored on the device this long after the load (after first render). */
export const LOAD_CLOUD_WRITE_DELAY_MS = 2000

/** Online, but the head or its scene could not be downloaded: the session has no base (B10). */
export class BoardLoadError extends Error {
  constructor(readonly cause: unknown) {
    super(`Could not load the board: ${errorMessage(cause)}`)
    this.name = 'BoardLoadError'
  }
}

/** The room of a board without collaboration: always off, nothing is sent. */
export class OfflineRoom<E extends SceneElement> implements LiveRoom<E> {
  readonly mode$ = new ValueStore<RoomMode>('off')
  readonly peers$ = new ValueStore<Peer[]>([])
  readonly spectator$ = new ValueStore<boolean>(false)
  broadcast(): void {
    // No live room: edits reach others through the saved head.
  }
  setCursor(): void {
    // No live room: no presence.
  }
}

/** Why a session stays read-only after its cloud load failed offline (null: editable locally). */
export function readOnlyAfterFailedLoad(kind: ErrorClass, downloaded: boolean | undefined): ReadOnlyReason | null {
  if (kind === 'denied') return 'blocked'
  if (kind === 'invalid') return 'invalid-scene'
  return downloaded ? null : 'not-downloaded' // B10
}

/**
 * The cloud scene with this device's unsaved edits merged LWW on top; `pending` when there were any:
 * offline edits from before the reload (re-based if stale), or on a first open on this device
 * under v2 the unsynced v1 local edits (once: the v2 record written later marks the board opened).
 */
export async function withDeviceEdits<E extends SceneElement>(
  record: LocalSceneRecord<E> | undefined,
  cloudScene: BoardScene<E>,
  context: {
    now: number
    role: BoardRole
    legacyLocalScene?: () => Promise<BoardScene<E> | null>
    isDirty: (scene: BoardScene<E>) => boolean
  },
): Promise<{ scene: BoardScene<E>; pending: boolean }> {
  if (record?.pending) {
    const elements = rebaseStaleLocal(record.scene.elements, cloudScene.elements, record.baseTime, context.now)
    return { scene: mergeScenes({ ...record.scene, elements }, cloudScene), pending: true }
  }
  const unchanged = { scene: cloudScene, pending: false }
  if (record || !context.legacyLocalScene || context.role === 'viewer') return unchanged
  const legacy = await context.legacyLocalScene().catch((error) => {
    console.warn('[board-core] v1 local draft unreadable; skipped', errorMessage(error))
    return null
  })
  if (!legacy?.elements.length) return unchanged
  const merged = mergeScenes({ ...legacy, appState: cloudScene.appState }, cloudScene)
  return context.isDirty(merged) ? { scene: merged, pending: true } : unchanged
}
