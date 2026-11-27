/**
 * The one entry point for code that reads or seeds a board scene outside the
 * editor's persistence boundary (thumbnails, bulk export, Make a copy). Reads
 * the committed head; new scenes are written as a first head bound to the
 * board's real owner and project (B20).
 */
import type { BoardScene } from '@agentic-whiteboard/storage'
import type { BoardScene as CoreScene } from '../board-core/board-session'
import { commitV2Scene, ensureV2Head, loadV2Scene } from './scene-reader-v2'
import { initialFromMigration } from '../board-core/scene-reader-core'

export interface ReadScene {
  scene: BoardScene
  /** Opaque revision identity (`v2:<revision>`). */
  revisionId: string
  /** Image files whose bytes could not be downloaded (not in `scene.files`). */
  missingFileIds: string[]
}

export const sceneReader = {
  /** Latest committed scene with image bytes; null when the board has no head. */
  async load(boardId: string, knownFiles: BoardScene['files'] = {}): Promise<ReadScene | null> {
    const loaded = await loadV2Scene(boardId, knownFiles as CoreScene['files'])
    if (!loaded) return null
    return {
      scene: {
        elements: loaded.scene.elements as never,
        appState: loaded.scene.appState as never,
        files: loaded.scene.files as never,
      },
      revisionId: `v2:${loaded.head.revision}`,
      missingFileIds: loaded.missingFileIds,
    }
  },

  /**
   * Seeds the first head of a board that was just created in the caller's
   * workspace (Make a copy). The board metadata must already be in the cloud;
   * callers flush the workspace first.
   *
   * The board's first open runs first (`migrateBoardToV2`): it writes the empty head bound to the
   * real owner and project (B20), publishes the board's policy and its `storageAccess` record
   * before it answers. Uploading before that raced the asynchronous policy trigger, and Storage
   * refused the upload. The copy is then committed as a normal CAS update on that head.
   */
  async seedNewBoard(
    boardId: string,
    scene: BoardScene,
    binding: { ownerId: string; projectId: string },
  ): Promise<void> {
    // The board was created a moment ago, so it has no head to read first.
    const outcome = await ensureV2Head(boardId, binding.projectId, { knownMissing: true })
    if (outcome.status === 'skipped') throw new Error(`The new board could not be prepared (${outcome.reason}).`)
    await commitV2Scene(
      boardId,
      {
        elements: scene.elements as never,
        appState: (scene.appState ?? {}) as never,
        files: (scene.files ?? {}) as never,
      },
      binding,
      initialFromMigration(outcome.head, outcome.status === 'migrated' && outcome.empty),
    )
  },
}
