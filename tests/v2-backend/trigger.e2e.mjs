/**
 * End-to-end wiring on the functions emulator: the deployed `checkpointSceneHead` trigger reacts to
 * head writes, the `compactSceneDeltas` trigger folds deltas, the `migrateBoardToV2` callable answers over HTTP, and the download-token revocation
 * trigger (finding #11) reacts to boardShares writes, and the metadata/policy triggers and sharing
 * callables keep storageAccess/{boardId} (what storage.rules read) current. Run by run.mjs (phase B).
 */
import assert from 'node:assert/strict'
import {
  BUCKET,
  clientDownload,
  clientUpload,
  db,
  element,
  headDoc,
  idToken,
  MINUTE,
  objectExists,
  PROJECT,
  putDelta,
  putSceneObject,
  RTDB_NS,
  seedBoard,
  unique,
  v2,
} from './helpers.mjs'

const format = await v2('format')
const functionsHost = process.env.FUNCTIONS_EMULATOR_HOST ?? '127.0.0.1:9550'

// Generous: on Windows the functions emulator sometimes takes ~45 s to spawn a worker for a trigger it
// has not run yet (seen with HEAD functions too), and every later event waits behind it.
async function eventually(check, message, timeoutMs = 150_000) {
  const started = Date.now()
  for (;;) {
    if (await check()) return
    if (Date.now() - started > timeoutMs) throw new Error(`timed out: ${message}`)
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
}

const board = await seedBoard()
const headRef = db.doc(format.sceneHeadPath(board.boardId))
const versionExists = async (revision) => (await db.doc(format.sceneVersionPath(board.boardId, revision)).get()).exists
const T0 = Date.UTC(2026, 10, 10, 9)
const objects = []
const write = async (revision, minutes, extra = {}) => {
  objects[revision] = await putSceneObject(board.boardId, revision, { elements: [element(`e${revision}`)] })
  await headRef.set(headDoc({ ...board, revision, object: objects[revision], updatedAtMs: T0 + minutes * MINUTE, ...extra }))
}

await write(1, 0)
await write(2, 1)
await eventually(() => versionExists(1), 'first previous object kept as version 1')
await write(3, 2)
await eventually(async () => !(await objectExists(objects[2].path)), 'object of revision 2 deleted')
assert.equal(await versionExists(2), false)
await write(4, 3, { reason: 'named', label: 'From e2e' })
await eventually(() => versionExists(4), 'named write listed immediately')
assert.equal((await db.doc(format.sceneVersionPath(board.boardId, 4)).get()).data().label, 'From e2e')
await eventually(() => versionExists(3), 'previous object kept for a named write')
console.log('trigger e2e: checkpoint trigger OK')

// Delta saves: a delta whose oldest pending sibling is >= 5 minutes old makes the deployed trigger fold
// them; the head moves with reason compact, and the checkpoint trigger reacts to that head write.
const deltaBoard = await seedBoard()
const deltaHead = db.doc(format.sceneHeadPath(deltaBoard.boardId))
const deltaBase = await putSceneObject(deltaBoard.boardId, 1, { elements: [element('base')] })
await deltaHead.set(headDoc({ ...deltaBoard, revision: 1, object: deltaBase, updatedAtMs: Date.now() - 10 * MINUTE }))
// The recent one first: its own trigger finds nothing due, so one compaction folds both.
await putDelta(deltaBoard.boardId, 'new-1', { elements: [element('b')] })
await putDelta(deltaBoard.boardId, 'old-1', { elements: [element('a')] }, { createdAtMs: Date.now() - 6 * MINUTE })
await eventually(async () => (await deltaHead.get()).get('revision') === 2, 'delta trigger compacted the board')
const compacted = (await deltaHead.get()).data()
assert.equal(compacted.reason, 'compact')
assert.equal(compacted.foldedCount, 2)
await eventually(async () => (await db.collection(format.sceneDeltasPath(deltaBoard.boardId)).get()).empty, 'folded deltas deleted')
await eventually(
  async () => (await db.doc(format.sceneVersionPath(deltaBoard.boardId, 1)).get()).exists,
  'checkpoint trigger kept the pre-compaction base as the first version',
)
console.log('trigger e2e: delta compaction trigger OK')

// Callable over HTTP (emulator accepts unsigned ID tokens).
const embedded = await seedBoard()
await db
  .doc(`users/${embedded.ownerId}/projects/${embedded.projectId}/boards/${embedded.boardId}`)
  .update({ scene: { elements: [element('x')], appState: {}, files: {} } })
const response = await fetch(`http://${functionsHost}/${PROJECT}/us-central1/migrateBoardToV2`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken(embedded.ownerId)}` },
  body: JSON.stringify({ data: { boardId: embedded.boardId } }),
})
const body = await response.json()
assert.equal(response.status, 200, JSON.stringify(body))
assert.equal(body.result.migrated, true)
assert.equal(body.result.head.revision, 1)
const denied = await fetch(`http://${functionsHost}/${PROJECT}/us-central1/migrateBoardToV2`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken(unique('stranger'))}` },
  body: JSON.stringify({ data: { boardId: embedded.boardId } }),
})
assert.equal(denied.status, 403)
console.log('trigger e2e: migrate callable OK')

// Finding #11: turning link sharing off strips the download tokens a link reader saw (deployed trigger).
const shared = await seedBoard({ generalAccess: 'anyone_with_link', generalRole: 'editor' })
const filePath = `boards/${shared.boardId}/files/${unique('img')}`
const objectUrl = `http://${process.env.FIREBASE_STORAGE_EMULATOR_HOST}/v0/b/${BUCKET}/o/${encodeURIComponent(filePath)}`
const upload = await clientUpload(filePath, idToken(unique('link_editor')), new Uint8Array([1, 2, 3]), 'image/png', {
  ownerId: shared.ownerId,
  projectId: shared.projectId,
})
assert.equal(upload.status, 200, JSON.stringify(upload.body))
const leakedToken = upload.body.downloadTokens
const tokenStatus = async () => (await fetch(`${objectUrl}?alt=media&token=${encodeURIComponent(leakedToken)}`)).status
assert.equal(await tokenStatus(), 200)
await db.doc(`boardShares/${shared.boardId}`).update({ name: 'Renamed only' })
await new Promise((resolve) => setTimeout(resolve, 3000))
assert.equal(await tokenStatus(), 200, 'a write that removes no reader keeps tokens')
await db.doc(`boardShares/${shared.boardId}`).update({ generalAccess: 'restricted' })
await eventually(async () => (await tokenStatus()) === 403, 'token URL refused after link sharing is turned off')
console.log('trigger e2e: download-token revocation trigger OK')

// storageAccess/{boardId} from the deployed triggers and callables alone (no in-process refresh).
{
  const ownerId = unique('owner')
  const projectId = unique('project')
  const boardId = unique('board')
  const NOW = new Date().toISOString()
  const accessOf = async () => (await db.doc(`storageAccess/${boardId}`).get()).data()
  await db.doc(`users/${ownerId}/projects/${projectId}`).set({ ownerId, name: 'Project', createdAt: NOW, updatedAt: NOW })
  await db.doc(`users/${ownerId}/projects/${projectId}/boards/${boardId}`).set({ name: 'Board', projectId, active: true, createdAt: NOW, updatedAt: NOW })
  await eventually(async () => (await accessOf())?.live === true, 'publishProjectBoard derives storageAccess for a new board')
  const owner = idToken(ownerId)
  const reader = idToken(unique('link_reader'))
  const file = `boards/${boardId}/files/${unique('img')}`
  assert.equal((await clientUpload(file, owner, new Uint8Array([1, 2, 3]), 'image/png')).status, 200, 'owner uploads')
  assert.equal((await clientDownload(file, reader)).status, 403, 'private board: a stranger cannot read')

  // Link sharing on through the deployed callable: Storage follows when the callable answers.
  const share = await fetch(`http://${functionsHost}/${PROJECT}/us-central1/manageBoardAccess`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${owner}` },
    body: JSON.stringify({ data: { boardId, projectId, action: 'share', policy: { generalAccess: 'anyone_with_link', generalRole: 'viewer' } } }),
  })
  assert.equal(share.status, 200, await share.text())
  assert.equal((await clientDownload(file, reader)).status, 200, 'link reader reads right after the callable returns')

  // Link sharing off by a direct policy write: the boardShares trigger re-derives access.
  await db.doc(`boardShares/${boardId}`).update({ generalAccess: 'restricted' })
  await eventually(async () => (await clientDownload(file, reader)).status === 403, 'boardShares trigger revokes the link reader')

  // Project deleted and restored through its metadata: the project-metadata trigger follows.
  await db.doc(`users/${ownerId}/projects/${projectId}`).update({ deletedAt: new Date().toISOString() })
  await eventually(async () => (await clientDownload(file, owner)).status === 403, 'deleted project closes Storage, even to the owner')
  await db.doc(`users/${ownerId}/projects/${projectId}`).update({ deletedAt: null })
  await eventually(async () => (await clientDownload(file, owner)).status === 200, 'restored project reopens Storage to the owner')
}
console.log('trigger e2e: storageAccess triggers and callable OK')

// A board created on a device (migrateBoardToV2 with `create`) racing the real triggers its writes
// fire (publishProjectBoard, syncBoardShareView, mirrorBoardAccessToRtdb, checkpointSceneHead): the
// call publishes the board in its creating transaction, so the triggers find everything current.
{
  const ownerId = unique('owner')
  const projectId = unique('project')
  const boardId = unique('board')
  const NOW = new Date().toISOString()
  const project = {
    id: projectId,
    name: 'General',
    ownerId,
    members: [{ principalId: ownerId, role: 'owner' }],
    createdAt: NOW,
    updatedAt: NOW,
  }
  const board = {
    id: boardId,
    projectId,
    name: 'Fresh',
    active: true,
    createdAt: NOW,
    updatedAt: NOW,
    syncStatus: 'synced',
    revision: 0,
  }
  const started = Date.now()
  const response = await fetch(`http://${functionsHost}/${PROJECT}/us-central1/migrateBoardToV2`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken(ownerId)}` },
    body: JSON.stringify({ data: { boardId, projectId, create: { project, board } } }),
  })
  const body = await response.json()
  assert.equal(response.status, 200, JSON.stringify(body))
  assert.equal(body.result.metadata, 'created')
  console.log(`trigger e2e: create call answered in ${Date.now() - started} ms`)
  const paths = [`boardShares/${boardId}`, `boardShareViews/${boardId}`, `storageAccess/${boardId}`]
  const snapshots = async () => Promise.all(paths.map((path) => db.doc(path).get()))
  const [policy, view, access] = await snapshots()
  assert.equal(policy.data().ownerId, ownerId)
  assert.equal(view.data().boardName, 'Fresh')
  assert.equal(access.data().live, true, 'Storage authorizes the owner when the call answers')
  // The functions emulator's default RTDB namespace depends on the firebase-tools version: read both.
  const mirrors = await Promise.all(
    [RTDB_NS, PROJECT].map(async (ns) => {
      const url = `http://${process.env.FIREBASE_DATABASE_EMULATOR_HOST}/boardAccess/${boardId}.json?ns=${ns}`
      return (await fetch(url, { headers: { Authorization: 'Bearer owner' } })).json()
    }),
  )
  assert.ok(
    mirrors.some((mirror) => mirror?.ownerId === ownerId && mirror.blocked === false),
    `RTDB mirror written before the call answers: ${JSON.stringify(mirrors)}`,
  )
  // Let the board, policy and head triggers run, then check none of them rewrote anything.
  const owner = idToken(ownerId)
  const file = `boards/${boardId}/files/${unique('img')}`
  assert.equal((await clientUpload(file, owner, new Uint8Array([1, 2, 3]), 'image/png')).status, 200, 'owner uploads')
  await new Promise((resolve) => setTimeout(resolve, 8000))
  const after = await snapshots()
  assert.deepEqual(
    after.map((snapshot) => snapshot.updateTime?.toMillis()),
    [policy, view, access].map((snapshot) => snapshot.updateTime.toMillis()),
    'the triggers wrote nothing',
  )
  assert.equal(after[0].data().accessRevision, 1)
}
console.log('trigger e2e: create call racing the publish triggers OK')
process.exit(0)
