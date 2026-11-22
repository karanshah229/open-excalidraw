/**
 * The editor's Excalidraw `onChange` and remote-apply bracket.
 *
 * Moved out of `BoardEditor` unchanged so it can be imported by tests
 * (`tests/remote-scene-autosave.test.ts`). It holds the rules that keep the
 * board from saving what the user did not do:
 * - load normalization and pre-interaction changes are absorbed (B02, B65);
 * - remote applies and transport-only remote changes never schedule a save (B34, B35);
 * - vanished elements become versioned tombstones (B01);
 * - the version broadcast to peers is the version persisted (B37);
 * - undoing back to the committed scene cancels the pending save (B66).
 *
 * Keep this module free of Excalidraw runtime imports.
 */
import type { BoardScene } from '@agentic-whiteboard/storage'
import { reconcileElementsAndDeletionLedger } from '../../collaboration/reconcile'
import { slideMetadata } from '../../slides/slide-model'
import type { EditorRefs } from '../editor-refs'
import { getSceneContentSignature, getSceneSignature, persistedAppState } from '../scene-signature'

export type SceneChangeRefs = Pick<
  EditorRefs,
  | 'apiRef'
  | 'elementsRef'
  | 'filesRef'
  | 'appStateRef'
  | 'deletionLedgerRef'
  | 'documentRef'
  | 'savedSignature'
  | 'committedSignatureRef'
  | 'applyingRemoteSceneRef'
  | 'remoteSceneBaseSignatureRef'
  | 'remoteSceneContentSignatureRef'
  | 'remoteSceneApplyRafRef'
  | 'persistRemoteSceneRef'
  | 'historyProtocolRef'
  | 'pendingSceneRef'
  | 'pendingSceneOwnerRef'
  | 'saveTimer'
  | 'awaitingInitialSceneRef'
  | 'hasAutoZoomedRef'
  | 'userHasInteractedRef'
  | 'restoreGateRef'
  | 'reconnectBarrierRef'
  | 'operationRef'
>

/** Values that change between renders; read through a getter so handlers stay stable. */
export interface SceneChangeDeps {
  isReadOnly: boolean
  isTransitioningCollab: boolean
  sceneSession: { publish(elements: readonly any[], appState: any, files: any): void }
  triggerAutoCenter(): void
  broadcastChanges(elements: readonly any[]): void
  scheduleSave(scene: BoardScene): void
  sendScene(elements: any[]): void
}

export type SceneChangeHandler = (elements: readonly any[], appState: Record<string, any>, files?: any) => void
export type RemoteSceneApplyHandler = (
  elements: readonly any[],
  phase: 'before' | 'after',
  persistRemote: boolean,
) => void

export interface SceneChangeSeams {
  /** Element/ledger reconcile; injectable for tests. */
  reconcile?: typeof reconcileElementsAndDeletionLedger
}

export function createSceneChangeHandlers(
  refs: SceneChangeRefs,
  getDeps: () => SceneChangeDeps,
  { reconcile = reconcileElementsAndDeletionLedger }: SceneChangeSeams = {},
) {
  const {
    apiRef,
    elementsRef,
    filesRef,
    appStateRef,
    deletionLedgerRef,
    documentRef,
    savedSignature,
    committedSignatureRef,
    applyingRemoteSceneRef,
    remoteSceneBaseSignatureRef,
    remoteSceneContentSignatureRef,
    remoteSceneApplyRafRef,
    persistRemoteSceneRef,
    historyProtocolRef,
    pendingSceneRef,
    pendingSceneOwnerRef,
    saveTimer,
    awaitingInitialSceneRef,
    hasAutoZoomedRef,
    userHasInteractedRef,
    restoreGateRef,
    reconnectBarrierRef,
    operationRef,
  } = refs

  const onRemoteSceneApply: RemoteSceneApplyHandler = (elements, phase, persistRemote) => {
    if (phase === 'before') {
      remoteSceneBaseSignatureRef.current = savedSignature.current
      applyingRemoteSceneRef.current = true
      return
    }
    // Excalidraw may normalize an incoming element while updateScene runs.
    // Read the post-update scene so remote normalization becomes the baseline.
    // Preserve any queued local snapshot,
    // timer and committed signature.
    const rendered = apiRef.current?.getSceneElementsIncludingDeleted?.() ?? elements
    elementsRef.current = [...rendered]
    filesRef.current = apiRef.current?.getFiles() ?? filesRef.current
    const appState = apiRef.current?.getAppState() ?? (appStateRef.current as any)
    appStateRef.current = { ...appStateRef.current, selectedElementIds: appState.selectedElementIds }
    const scene: BoardScene = {
      elements: [...rendered],
      files: filesRef.current as BoardScene['files'],
      appState: persistedAppState(appState),
      deletionLedger: deletionLedgerRef.current,
    }
    const signature = getSceneSignature({ ...scene, appState })
    remoteSceneContentSignatureRef.current = getSceneContentSignature({ ...scene, appState })
    const contentChanged = remoteSceneBaseSignatureRef.current !== signature
    savedSignature.current = signature
    // Excalidraw can emit onChange on the next animation frame after
    // updateScene returns. Keep the remote-apply guard through that frame so
    // the remote refresh is not mistaken for a new local edit and re-enqueued
    // into history (which can otherwise create a peer-to-peer save loop).
    if (remoteSceneApplyRafRef.current !== null) cancelAnimationFrame(remoteSceneApplyRafRef.current)
    remoteSceneApplyRafRef.current = requestAnimationFrame(() => {
      remoteSceneApplyRafRef.current = null
      applyingRemoteSceneRef.current = false
    })
    remoteSceneBaseSignatureRef.current = null
    // Remote LWW updates may normalize a live element after its originating
    // editor has already committed its snapshot. Persist the settled scene
    // through the normal debounced save path so RTDB and chunked Firestore
    // cannot remain divergent indefinitely. Read-only/spectator peers never
    // reach this path.
    // History-protocol boards persist authored edits through their accepted
    // version/outbox flow; canonical refreshes are already durable and must
    // not recursively enqueue a second mirror commit.
    if (persistRemote && contentChanged && !historyProtocolRef.current) persistRemoteSceneRef.current?.(scene)
  }

  const onChange: SceneChangeHandler = (elements, appState, files = apiRef.current?.getFiles() ?? {}) => {
    if (reconnectBarrierRef.current) return
    const { isReadOnly, isTransitioningCollab, sceneSession, triggerAutoCenter, broadcastChanges, scheduleSave, sendScene } =
      getDeps()
    const currentSceneElements = apiRef.current?.getSceneElementsIncludingDeleted?.() ?? elements
    // Slides have derived numbers, so the native Frame title editor does not apply.
    if (
      appState.editingFrame &&
      currentSceneElements.some((element: any) => element.id === appState.editingFrame && slideMetadata(element))
    ) {
      apiRef.current?.updateScene({ appState: { editingFrame: null } })
    }
    // Read-only clients and remote updates still publish current slide content.
    sceneSession.publish(currentSceneElements as any, appState as any, files)
    if (isReadOnly || isTransitioningCollab || restoreGateRef.current) return
    const stableElementBase = documentRef.current?.scene?.elements ?? elementsRef.current
    const currentIds = new Set(currentSceneElements.map((element: any) => element.id))
    const removedElements =
      !applyingRemoteSceneRef.current && userHasInteractedRef.current
        ? stableElementBase.filter((element) => !element.isDeleted && !currentIds.has(element.id))
        : []
    const incomingElements = [
      ...currentSceneElements,
      ...removedElements.map((element) => ({
        ...element,
        isDeleted: true,
        version: Number(element.version ?? 0) + 1,
        versionNonce: Math.floor(Math.random() * Number.MAX_SAFE_INTEGER),
      })),
    ]
    const reconciled = reconcile(stableElementBase, incomingElements, deletionLedgerRef.current, [])
    deletionLedgerRef.current = reconciled.deletionLedger
    elementsRef.current = reconciled.elements
    filesRef.current = files
    // Track the persisted appState keys too, not only the selection (risk H1):
    // the collab-to-solo flush, Make a copy, Share and the MCP bridge read this ref.
    appStateRef.current = {
      ...appStateRef.current,
      ...persistedAppState(appState),
      selectedElementIds: appState.selectedElementIds,
    }
    if (applyingRemoteSceneRef.current) return
    const scene = {
      elements: reconciled.elements,
      files,
      deletionLedger: reconciled.deletionLedger,
      appState: persistedAppState(appState),
    }
    const signature = getSceneSignature(scene)
    if (remoteSceneContentSignatureRef.current !== null) {
      const isRemoteTransportOnlyChange = getSceneContentSignature(scene) === remoteSceneContentSignatureRef.current
      if (isRemoteTransportOnlyChange) {
        savedSignature.current = signature
        return
      }
      remoteSceneContentSignatureRef.current = null
    }
    // 1. Initial scene mount absorption & auto-zoom
    if (awaitingInitialSceneRef.current) {
      awaitingInitialSceneRef.current = false
      if (!hasAutoZoomedRef.current) {
        triggerAutoCenter()
      }
      // A fast image-picker interaction can precede Excalidraw's first
      // normalized onChange. Preserve that edit instead of absorbing it.
      if (!userHasInteractedRef.current) {
        savedSignature.current = signature
        committedSignatureRef.current ??= signature
        return
      }
    }

    // 2. If the user has not interacted with the canvas/keyboard yet,
    // any onChange is purely internal Excalidraw normalization, font loading,
    // or layout stabilization. Absorb it and update savedSignature without triggering a save.
    if (!userHasInteractedRef.current) {
      savedSignature.current = signature
      committedSignatureRef.current ??= signature
      return
    }

    // Keep the persisted element snapshot as the merge base until a real edit.
    // Excalidraw can normalize untouched optional fields (for example an absent
    // boundElements array to []); treating that normalization as authoritative
    // rewrites every immutable chunk on the next single-element edit.
    elementsRef.current = reconciled.elements

    // 3. If there are no real changes from the last saved signature, skip
    if (signature === savedSignature.current) return
    // Excalidraw's onChange element list may omit deleted elements. RTDB
    // collaboration must still receive their tombstones so peers cannot
    // resurrect stale copies, and can apply a later undo as a newer update.
    broadcastChanges(reconciled.elements)

    // Collaboration may raise a same-version edit (especially a tombstone)
    // before it is written to RTDB. broadcastChanges updates elementsRef and
    // Excalidraw synchronously, so capture that winning version in the local
    // scene too. Otherwise the debounced save below can overwrite a nested
    // onChange save with the pre-bump version and lose the deletion on cloud
    // merge when an active copy has the same version and a lower nonce.
    const postBroadcast = reconcile(
      stableElementBase,
      elementsRef.current,
      deletionLedgerRef.current,
      [],
    )
    elementsRef.current = postBroadcast.elements
    deletionLedgerRef.current = postBroadcast.deletionLedger
    scene.elements = postBroadcast.elements
    scene.deletionLedger = postBroadcast.deletionLedger
    const persistedSignature = getSceneSignature(scene)
    savedSignature.current = persistedSignature

    // 4. Check if current scene is back to committed state (e.g. reverted via Cmd+Z)
    const isBackToCommitted = persistedSignature === committedSignatureRef.current
    if (isBackToCommitted) {
      if (saveTimer.current) {
        window.clearTimeout(saveTimer.current)
        saveTimer.current = undefined
      }
      pendingSceneRef.current = null
      pendingSceneOwnerRef.current = null
    } else {
      scheduleSave(scene as BoardScene)
    }
    if (!operationRef.current) sendScene([...elements])
  }

  return { onChange, onRemoteSceneApply }
}
