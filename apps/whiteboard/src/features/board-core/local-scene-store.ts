/**
 * Local-first persistence for the v2 core: one record per (identity, board)
 * holding the latest scene with image bytes, a pending flag and the cloud base
 * it was derived from; plus capped local checkpoints for local-only boards.
 *
 * Why not `packages/storage`: its RxDB `WorkspaceStore` carries v1 concepts
 * (string revision ids, history outbox, deletion ledger, `cloudScenePending`,
 * per-board sync status) that Phase 3 deletes, and its write path projects
 * through the v1 history store. The v2 core only needs a scene cache with a
 * pending flag, so it uses a minimal key-value port (local-backend.ts: IndexedDB
 * in the browser, memory in tests). Workspace metadata (board list, names,
 * projects) stays in `packages/storage`; a v1 local scene can be imported once
 * via `V2BoardSessionOptions.legacyLocalScene`.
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
import type { BoardScene } from './board-session'
import {
  CHECKPOINT_INTERVAL_MS,
  LOCAL_CHECKPOINT_CAP,
  type PersistedAppState,
  type SaveReason,
  type SceneElement,
} from './format'
import type { KeyValueBackend } from './local-backend'
import { mergeElements, mergeFiles, referencedFileIds } from './merge'
import { randomId, systemClock, type Clock } from './runtime'

export { MemoryKeyValueBackend, createIndexedDbBackend, type KeyValueBackend } from './local-backend'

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
      /** A cloud commit made since the last write: recorded as the new base. */
      base?: { revision: number | null }
    },
  ): Promise<LocalSceneRecord<E>> {
    const now = this.clock.now()
    const { base } = options
    const record = await this.options.backend.update<LocalSceneRecord<E>>('scenes', this.key, (current) => {
      const merged = mergeScenes(scene, current?.scene)
      return {
        ...this.recordKey(),
        scene: merged,
        pending: options.isDirty(merged),
        downloaded: options.downloaded ?? current?.downloaded ?? false,
        baseRevision: base ? base.revision : (current?.baseRevision ?? null),
        baseTime: base ? now : (current?.baseTime ?? null),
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
        ...this.recordKey(),
        scene: merged,
        pending: keepPending && (isDirty?.(merged) ?? true),
        downloaded: true,
        baseRevision: revision,
        baseTime: now,
        savedAt: now,
      }
    })
    return record!
  }

  private recordKey(): Pick<LocalSceneRecord<E>, 'boardId' | 'ownerUid'> {
    return { boardId: this.options.boardId, ownerUid: this.options.ownerUid }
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
    await this.options.backend.update<CheckpointList<E>>('checkpoints', this.key, (current) => ({
      items: capCheckpoints([checkpoint, ...(current?.items ?? [])]),
    }))
    this.newestCheckpointAt = Math.max(this.newestCheckpointAt ?? 0, checkpoint.createdAt)
    return checkpoint
  }

  /** Adds a checkpoint of `previous` when the newest one is older than the interval. */
  async maybeCheckpoint(previous: BoardScene<E>, reason: SaveReason): Promise<void> {
    if (reason === 'edit' && this.skipsEditCheckpoint(previous)) return
    if (reason === 'edit' && this.checkpointing) return this.checkpointing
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

  /**
   * Called on every local-only edit (about every frame while drawing): reading the checkpoint list
   * each time (up to 50 whole scenes) dominated drawing on big local boards (item 11). The newest
   * checkpoint's time is remembered; another tab's checkpoint can at worst add one more.
   */
  private skipsEditCheckpoint(previous: BoardScene<E>): boolean {
    if (previous.elements.length === 0) return true
    const newest = this.newestCheckpointAt
    return newest !== null && this.clock.now() - newest < CHECKPOINT_INTERVAL_MS
  }

  async listCheckpoints(): Promise<LocalCheckpoint<E>[]> {
    return (await this.options.backend.get<CheckpointList<E>>('checkpoints', this.key))?.items ?? []
  }

  async getCheckpoint(id: string): Promise<LocalCheckpoint<E> | undefined> {
    return (await this.listCheckpoints()).find((item) => item.id === id)
  }
}

/** Keeps at most LOCAL_CHECKPOINT_CAP checkpoints, dropping the oldest unnamed ones first. */
function capCheckpoints<E extends SceneElement>(items: LocalCheckpoint<E>[]): LocalCheckpoint<E>[] {
  while (items.length > LOCAL_CHECKPOINT_CAP) {
    const drop = items.findLastIndex((item) => item.reason !== 'named')
    items.splice(drop === -1 ? items.length - 1 : drop, 1)
  }
  return items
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
  if (!secondary)
    return { elements: [...primary.elements], appState: { ...primary.appState }, files: { ...primary.files } }
  const appState = primaryIsCloud ? { ...primary.appState } : { ...secondary.appState, ...primary.appState }
  return {
    elements: mergeElements(primary.elements, secondary.elements),
    appState,
    files: mergeFiles(secondary.files, primary.files),
  }
}
