// Risk M1: the share-snapshot and owned-cloud-scene applies called updateScene
// without captureUpdate, so remote changes could fold into the local undo stack.
import assert from 'node:assert/strict'
import {
  applyOwnedCloudScene,
  applySharedSceneSnapshot,
} from '../../apps/whiteboard/src/features/editor/persistence/remote-apply.js'

const calls: any[] = []
const makeRefs = () => ({
  apiRef: { current: { updateScene: (update: any) => calls.push(update), addFiles: () => {} } as any },
  elementsRef: { current: [{ id: 'a', version: 1, versionNonce: 5, isDeleted: false }] as any[] },
  deletionLedgerRef: { current: [] as any[] },
  filesRef: { current: {} as any },
  appStateRef: { current: {} as Record<string, unknown> },
  savedSignature: { current: undefined as string | undefined },
  committedSignatureRef: { current: undefined as string | undefined },
  pendingSceneRef: { current: null as any },
})
const remoteElements = [{ id: 'a', version: 2, versionNonce: 9, isDeleted: false, x: 10 }]

{
  const refs = makeRefs()
  const applied = applySharedSceneSnapshot(refs, { elements: remoteElements, appState: { viewBackgroundColor: '#fff' } }, false)
  assert.equal(applied, true)
  assert.equal(calls.at(-1).captureUpdate, 'NEVER', 'share snapshot apply never enters local undo')
  assert.equal(refs.elementsRef.current[0].version, 2, 'newer remote element wins LWW')
}
{
  const refs = makeRefs()
  const synced = applyOwnedCloudScene(
    refs,
    { scene: { elements: remoteElements, appState: {} }, syncStatus: 'synced', cloudGeneration: 1 } as any,
    false,
  )
  assert.equal(synced, true, 'clean owned board is marked synced')
  assert.equal(calls.at(-1).captureUpdate, 'NEVER', 'owned cloud-scene apply never enters local undo')
}
{
  // A newer local element is never rolled back by an older snapshot (B15).
  const refs = makeRefs()
  refs.elementsRef.current = [{ id: 'a', version: 7, versionNonce: 1, isDeleted: false }]
  applySharedSceneSnapshot(refs, { elements: remoteElements, appState: {} }, false)
  assert.equal(refs.elementsRef.current[0].version, 7)
}
console.log('M1 remote snapshot applies use captureUpdate NEVER: PASS')
