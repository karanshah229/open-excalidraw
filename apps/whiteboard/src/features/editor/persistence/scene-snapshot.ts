/**
 * Builds a persistable scene from the editor's scene mirror refs.
 * Free of Excalidraw runtime imports for unit testing.
 */
import type { BoardScene } from '@agentic-whiteboard/storage'
import type { EditorRefs } from '../editor-refs'
import { persistedAppState } from '../scene-signature'

export type SceneSnapshotRefs = Pick<EditorRefs, 'elementsRef' | 'filesRef' | 'appStateRef' | 'deletionLedgerRef'>

export function sceneFromRefs(refs: SceneSnapshotRefs, options: { includeDeletionLedger: boolean }): BoardScene {
  const scene: BoardScene = {
    elements: refs.elementsRef.current,
    files: refs.filesRef.current as BoardScene['files'],
    appState: persistedAppState(refs.appStateRef.current),
  }
  if (options.includeDeletionLedger) scene.deletionLedger = refs.deletionLedgerRef.current
  return scene
}

/**
 * The scene persisted when live collaboration drops back to solo ("last person
 * standing", B58): current elements, files, persisted appState and the deletion
 * ledger, exactly like a normal onChange save (risk H1).
 */
export function collabDowngradeScene(refs: SceneSnapshotRefs): BoardScene {
  return sceneFromRefs(refs, { includeDeletionLedger: true })
}
