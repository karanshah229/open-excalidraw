/**
 * Applying durable remote snapshots (share snapshot, owned cloud scene) to the
 * live canvas. Per-element LWW reconcile so a snapshot never rolls back a newer
 * local element (B15). Free of Excalidraw runtime imports for unit testing.
 */
import type { BinaryFiles } from '@excalidraw/excalidraw/types'
import type { BoardDocument, BoardScene } from '@agentic-whiteboard/storage'
import { reconcileElementsAndDeletionLedger } from '../../collaboration/reconcile'
import type { EditorRefs } from '../editor-refs'
import { getSceneSignature } from '../scene-signature'
import { CAPTURE_UPDATE_NEVER } from '../capture-update'

export type RemoteApplyRefs = Pick<
  EditorRefs,
  'apiRef' | 'elementsRef' | 'deletionLedgerRef' | 'filesRef' | 'appStateRef' | 'savedSignature' | 'committedSignatureRef' | 'pendingSceneRef'
>

/** Share-snapshot path (shared-board subscription). Returns true when the canvas was updated. */
export function applySharedSceneSnapshot(refs: RemoteApplyRefs, snapshot: BoardScene, generationChanged: boolean): boolean {
  const { apiRef, elementsRef, deletionLedgerRef, filesRef, appStateRef, savedSignature, committedSignatureRef } = refs
  // Firestore is a durable snapshot, not an authority allowed to roll
  // back newer local elements. Reconcile per element before rendering.
  const reconciled = generationChanged
    ? { elements: snapshot.elements ?? [], deletionLedger: snapshot.deletionLedger ?? [] }
    : reconcileElementsAndDeletionLedger(
        elementsRef.current,
        snapshot.elements ?? [],
        deletionLedgerRef.current,
        snapshot.deletionLedger ?? [],
      )
  const reconciledScene = {
    ...snapshot,
    elements: reconciled.elements,
    deletionLedger: reconciled.deletionLedger,
    files: { ...filesRef.current, ...snapshot.files },
  }
  const newSignature = getSceneSignature(reconciledScene as BoardScene)
  if (newSignature === savedSignature.current) return false
  savedSignature.current = newSignature
  committedSignatureRef.current = newSignature
  elementsRef.current = reconciled.elements
  deletionLedgerRef.current = reconciled.deletionLedger
  filesRef.current = (reconciledScene.files ?? {}) as BinaryFiles
  appStateRef.current = snapshot.appState
  // Remote snapshots never enter the local undo stack (B41, risk M1).
  apiRef.current?.updateScene({
    elements: reconciled.elements as any,
    captureUpdate: CAPTURE_UPDATE_NEVER,
  })
  return true
}

/** Owned cloud-scene path (workspace subscription). Returns true when the board is now clean and synced. */
export function applyOwnedCloudScene(refs: RemoteApplyRefs, document: BoardDocument, generationChanged: boolean): boolean {
  const { apiRef, elementsRef, deletionLedgerRef, filesRef, savedSignature, committedSignatureRef, pendingSceneRef } = refs
  const reconciled = generationChanged
    ? { elements: document.scene.elements, deletionLedger: document.scene.deletionLedger ?? [] }
    : reconcileElementsAndDeletionLedger(
        elementsRef.current,
        document.scene.elements,
        deletionLedgerRef.current,
        document.scene.deletionLedger ?? [],
      )
  const elements = reconciled.elements
  deletionLedgerRef.current = reconciled.deletionLedger
  elementsRef.current = elements
  filesRef.current = { ...filesRef.current, ...document.scene.files } as BinaryFiles
  apiRef.current?.addFiles(Object.values(filesRef.current))
  // Remote snapshots never enter the local undo stack (B41, risk M1).
  apiRef.current?.updateScene({ elements: elements as any, captureUpdate: CAPTURE_UPDATE_NEVER })
  if (!pendingSceneRef.current && document.syncStatus === 'synced') {
    savedSignature.current = getSceneSignature({
      ...document.scene,
      elements,
      deletionLedger: reconciled.deletionLedger,
      files: filesRef.current as BoardScene['files'],
    })
    committedSignatureRef.current = savedSignature.current
    return true
  }
  return false
}
