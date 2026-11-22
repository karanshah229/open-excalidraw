/**
 * The one entry point for code that reads or seeds a board scene outside the
 * editor's persistence boundary (thumbnails, bulk export, Make a copy, board
 * creation). Picks the v1 or v2 core from `VITE_BOARD_CORE`.
 *
 * - v1: the legacy chunked `sceneService` (unchanged behaviour).
 * - v2: the v2 head (with a read-only legacy fallback for boards that were not
 *   migrated yet); new scenes are written as a first v2 head bound to the
 *   board's real owner and project (B20).
 */
import type { BoardScene } from '@agentic-whiteboard/storage'
import { BOARD_CORE, isBoardCoreV2 } from '../board-core/core-flag'
import type { BoardScene as CoreScene } from '../board-core/board-session'
import { restoreSceneAssets } from '../assets/scene-assets'
import { sceneService } from './scene-service'
import { commitV2Scene, legacySceneExists, loadV2Scene } from './scene-reader-v2'

export interface ReadScene {
  scene: BoardScene
  /** Opaque revision identity (v1 revision id, `v2:<revision>`). */
  revisionId: string
  core: 'v1' | 'v2'
}

export const sceneReader = {
  core: BOARD_CORE,

  /** Latest committed scene with image bytes; null when the board has no cloud scene. */
  async load(boardId: string, knownFiles: BoardScene['files'] = {}): Promise<ReadScene | null> {
    if (isBoardCoreV2) {
      const v2 = await loadV2Scene(boardId, knownFiles as CoreScene['files'])
      if (v2)
        return {
          scene: {
            elements: v2.scene.elements as never,
            appState: v2.scene.appState as never,
            files: v2.scene.files as never,
          },
          revisionId: `v2:${v2.head.revision}`,
          core: 'v2',
        }
      if (!(await legacySceneExists(boardId))) return null
    }
    const loaded = await sceneService.load(boardId)
    if (!loaded) return null
    return {
      scene: await restoreSceneAssets(loaded.scene, knownFiles, loaded.readContextId),
      revisionId: loaded.revisionId,
      core: 'v1',
    }
  },

  /**
   * Seeds the cloud scene of a board that was just created in the caller's
   * workspace (Make a copy). v1: the workspace sync uploads the local scene,
   * so nothing to do here. v2: writes the first head (the board metadata must
   * already be in the cloud; callers flush the workspace first).
   */
  async seedNewBoard(
    boardId: string,
    scene: BoardScene,
    binding: { ownerId: string; projectId: string },
  ): Promise<void> {
    if (!isBoardCoreV2) return
    await commitV2Scene(
      boardId,
      {
        elements: scene.elements as never,
        appState: (scene.appState ?? {}) as never,
        files: (scene.files ?? {}) as never,
      },
      binding,
    )
  },
}
