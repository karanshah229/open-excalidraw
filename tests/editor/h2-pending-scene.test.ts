// Risk H2: pendingSceneRef survived /boards/$boardId changes (the editor is not
// remounted), so after a failed flush plus "Leave anyway" board A's scene could
// be rescheduled through board B's save pipeline.
import assert from 'node:assert/strict'
import {
  dropForeignPendingScene,
  isPendingSceneOwnedBy,
  resetPendingSaveForLoad,
  setPendingScene,
} from '../../apps/whiteboard/src/features/editor/pending-scene.js'

const sceneA = { elements: [{ id: 'a' }], appState: {} } as any
const fresh = () => ({
  pendingSceneRef: { current: null as any },
  pendingSceneOwnerRef: { current: null as any },
  saveTimer: { current: undefined as number | undefined },
  remoteSceneSaveTimer: { current: undefined as number | undefined },
})

// Board change: the pending scene and both debounce timers are dropped.
{
  const refs = fresh()
  setPendingScene(refs, sceneA, { boardId: 'A', uid: 'u1' })
  refs.saveTimer.current = 11
  refs.remoteSceneSaveTimer.current = 12
  const cleared: number[] = []
  assert.equal(resetPendingSaveForLoad(refs, { boardId: 'B', uid: 'u1' }, (h) => cleared.push(h)), true)
  assert.equal(refs.pendingSceneRef.current, null, 'the pending scene of board A never reaches board B')
  assert.equal(refs.pendingSceneOwnerRef.current, null)
  assert.deepEqual(cleared, [11, 12], 'the save and remote-mirror timers are cancelled')
  assert.equal(refs.saveTimer.current, undefined)
  assert.equal(refs.remoteSceneSaveTimer.current, undefined)
}

// Same board, same account (access-recovery reload): the pending edit is kept.
{
  const refs = fresh()
  setPendingScene(refs, sceneA, { boardId: 'A', uid: 'u1' })
  refs.saveTimer.current = 21
  assert.equal(
    resetPendingSaveForLoad(refs, { boardId: 'A', uid: 'u1' }, () => assert.fail('no timer cleared')),
    false,
  )
  assert.equal(refs.pendingSceneRef.current, sceneA)
  assert.equal(refs.saveTimer.current, 21)
}

// Account switch on the same board drops it; so does sign-out.
{
  const refs = fresh()
  setPendingScene(refs, sceneA, { boardId: 'A', uid: 'u1' })
  assert.equal(isPendingSceneOwnedBy(refs, { boardId: 'A', uid: 'u2' }), false)
  assert.equal(isPendingSceneOwnedBy(refs, { boardId: 'A', uid: undefined }), false)
  assert.equal(dropForeignPendingScene(refs, { boardId: 'A', uid: 'u2' }), true)
  assert.equal(refs.pendingSceneRef.current, null)
}

// A scene captured before auth resolved stays with the account that signs in on the same board.
{
  const refs = fresh()
  setPendingScene(refs, sceneA, { boardId: 'A', uid: undefined })
  assert.equal(isPendingSceneOwnedBy(refs, { boardId: 'A', uid: 'u1' }), true)
  assert.equal(isPendingSceneOwnedBy(refs, { boardId: 'B', uid: 'u1' }), false)
}

// Clearing records no owner.
{
  const refs = fresh()
  setPendingScene(refs, null, { boardId: 'A', uid: 'u1' })
  assert.equal(refs.pendingSceneOwnerRef.current, null)
  assert.equal(dropForeignPendingScene(refs, { boardId: 'B', uid: 'u9' }), false, 'nothing pending, nothing dropped')
}
console.log('H2 pending saves keyed by board and account: PASS')
