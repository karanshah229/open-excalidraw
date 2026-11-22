/**
 * Dirty-check signatures used by the board editor's save pipeline.
 *
 * This is the production signature (it includes the deletion ledger). The older
 * `features/scenes/scene-signature.ts` omits the ledger and is not used by the
 * editor. Kept free of Excalidraw runtime imports so it can be unit tested.
 */
import type { BoardScene } from '@agentic-whiteboard/storage'

export interface SignatureScene {
  elements?: readonly any[]
  appState?: any
  files?: BoardScene['files']
  deletionLedger?: BoardScene['deletionLedger']
}

/** The only appState keys the editor persists (scroll, zoom and selection are not saved). */
export function persistedAppState(appState: Record<string, any> | undefined | null): Record<string, unknown> {
  return {
    theme: appState?.theme,
    viewBackgroundColor: appState?.viewBackgroundColor,
    gridModeEnabled: appState?.gridModeEnabled,
    objectsSnapModeEnabled: appState?.objectsSnapModeEnabled,
  }
}

export function getSceneSignature(scene?: SignatureScene | null): string {
  if (!scene) return ''
  return JSON.stringify(
    {
      elements: scene.elements || [],
      deletionLedger: scene.deletionLedger ?? [],
      appState: persistedAppState(scene.appState),
      // File IDs identify immutable content; avoid serializing image bytes on every change.
      files: Object.keys(scene.files ?? {})
        .sort()
        .map((id) => {
          const file = scene.files![id]
          return [id, file.mimeType, Boolean(file.dataURL)]
        }),
    },
    (key, value) => (key === 'updated' ? undefined : value),
  )
}

export function getSceneContentSignature(scene: SignatureScene | null | undefined): string {
  if (!scene) return ''
  // Collaboration can update transport metadata while applying an already
  // persisted remote snapshot. Those fields decide LWW ordering but do not
  // represent a new canvas edit that needs another history publication.
  const elements = (scene.elements ?? []).map(
    ({ version: _version, versionNonce: _nonce, updated: _updated, lastModifiedBy: _actor, ...element }) => element,
  )
  return getSceneSignature({ ...scene, elements })
}
