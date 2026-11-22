// Risk H1: the collab-to-solo flush (and Make a copy / Share / MCP) used
// appStateRef, which onChange only updated with the selection, so it wrote the
// load-time background/grid and dropped the deletion ledger.
import assert from 'node:assert/strict'
import { createSceneChangeHandlers } from '../../apps/whiteboard/src/features/editor/persistence/scene-change-handler.js'
import { collabDowngradeScene } from '../../apps/whiteboard/src/features/editor/persistence/scene-snapshot.js'

;(globalThis as any).requestAnimationFrame = () => 0
;(globalThis as any).cancelAnimationFrame = () => {}

const loadAppState = { theme: 'light', viewBackgroundColor: '#ffffff', gridModeEnabled: false, objectsSnapModeEnabled: true }
const shape = { id: 'a', version: 1, versionNonce: 1, isDeleted: false, x: 0 }
const ref = <T>(current: T) => ({ current })
const refs = {
  apiRef: ref<any>(null),
  elementsRef: ref<any[]>([shape]),
  filesRef: ref<any>({}),
  appStateRef: ref<Record<string, unknown>>({ ...loadAppState }),
  deletionLedgerRef: ref<any[]>([{ id: 'gone', version: 3, versionNonce: 7, firstObservedDeletedAt: '2026-01-01T00:00:00.000Z', compacted: true }]),
  documentRef: ref<any>(null),
  savedSignature: ref<string | undefined>(undefined),
  committedSignatureRef: ref<string | undefined>(undefined),
  applyingRemoteSceneRef: ref(false),
  remoteSceneBaseSignatureRef: ref<any>(null),
  remoteSceneContentSignatureRef: ref<string | null>(null),
  remoteSceneApplyRafRef: ref<number | null>(null),
  persistRemoteSceneRef: ref<any>(null),
  historyProtocolRef: ref(false),
  pendingSceneRef: ref<any>(null),
  pendingSceneOwnerRef: ref<any>(null),
  saveTimer: ref<number | undefined>(undefined),
  awaitingInitialSceneRef: ref(false),
  hasAutoZoomedRef: ref(true),
  userHasInteractedRef: ref(true),
  restoreGateRef: ref(false),
  reconnectBarrierRef: ref(false),
  operationRef: ref<string | null>(null),
}
const saves: any[] = []
const { onChange } = createSceneChangeHandlers(refs, () => ({
  isReadOnly: false,
  isTransitioningCollab: false,
  sceneSession: { publish: () => {} },
  triggerAutoCenter: () => {},
  broadcastChanges: () => {},
  scheduleSave: (scene) => saves.push(scene),
  sendScene: () => {},
}))

// The user changes the background and turns the grid on in the Excalidraw UI.
const uiAppState = { ...loadAppState, viewBackgroundColor: '#123456', gridModeEnabled: true, selectedElementIds: { a: true } }
onChange([{ ...shape, version: 2, x: 5 }], uiAppState, {})
assert.equal(saves.length, 1, 'the edit is saved through the normal path')

assert.equal(refs.appStateRef.current.viewBackgroundColor, '#123456', 'appStateRef tracks the current background')
assert.equal(refs.appStateRef.current.gridModeEnabled, true, 'appStateRef tracks the grid setting')
assert.deepEqual(refs.appStateRef.current.selectedElementIds, { a: true }, 'appStateRef still tracks the selection')

const downgrade = collabDowngradeScene(refs)
assert.equal(downgrade.appState.viewBackgroundColor, '#123456', 'collab-to-solo flush writes the current background')
assert.equal(downgrade.appState.gridModeEnabled, true, 'collab-to-solo flush writes the current grid setting')
assert.equal(downgrade.appState.selectedElementIds, undefined, 'selection is not persisted')
assert.deepEqual(downgrade.deletionLedger, refs.deletionLedgerRef.current, 'collab-to-solo flush keeps the deletion ledger')
assert.deepEqual(downgrade.elements, refs.elementsRef.current, 'collab-to-solo flush writes the current elements')
console.log('H1 appState tracking and collab-to-solo flush scene: PASS')
