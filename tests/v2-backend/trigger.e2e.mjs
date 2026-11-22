/**
 * End-to-end wiring on the functions emulator: the deployed `checkpointSceneHead` trigger reacts to
 * head writes, and the `migrateBoardToV2` callable answers over HTTP. Run by run.mjs (phase B).
 */
import assert from 'node:assert/strict'
import { db, element, headDoc, idToken, MINUTE, objectExists, PROJECT, putSceneObject, seedBoard, unique, v2 } from './helpers.mjs'

const format = await v2('format')
const functionsHost = process.env.FUNCTIONS_EMULATOR_HOST ?? '127.0.0.1:9550'

async function eventually(check, message, timeoutMs = 45_000) {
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
process.exit(0)
