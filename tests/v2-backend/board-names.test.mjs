/**
 * The names collaborators see come from the board's share policy (boardShares/{id}.boardName,
 * .ownerName). The owner renames through the private board document, so publishProjectBoard
 * must carry the new name into an existing policy, and a new policy must name the owner.
 * Found by the manual feature walk (2026-11-27): an editor saw the pre-rename name, and the
 * owner showed as "Owner".
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { db, functionsModule, unique } from './helpers.mjs'

const require = createRequire(import.meta.url)
const { getAuth } = require('firebase-admin/auth')
const access = await functionsModule('project-access')

async function privateBoard(name = 'First name') {
  const ownerId = unique('owner')
  const projectId = unique('project')
  const boardId = unique('board')
  await getAuth().createUser({ uid: ownerId, displayName: 'Olivia Owner', email: `${ownerId}@example.com` })
  await db.doc(`users/${ownerId}/projects/${projectId}`).set({ ownerId, name: 'Project', active: true })
  const boardRef = db.doc(`users/${ownerId}/projects/${projectId}/boards/${boardId}`)
  await boardRef.set({ name, projectId, active: true, createdAt: '2026-11-27T00:00:00.000Z', updatedAt: '2026-11-27T00:00:00.000Z' })
  const publish = () => access.publishProjectBoard.run({ params: { ownerId, projectId, boardId } })
  const policy = async () => (await db.doc(`boardShares/${boardId}`).get()).data()
  return { ownerId, projectId, boardId, boardRef, publish, policy }
}

void test('a new policy names the owner from their account when the project has no policy', async () => {
  const board = await privateBoard()
  await board.publish()
  const policy = await board.policy()
  assert.equal(policy.boardName, 'First name')
  assert.equal(policy.ownerName, 'Olivia Owner')
})

void test('an owner rename reaches the existing policy without changing access', async () => {
  const board = await privateBoard()
  await board.publish()
  const before = await board.policy()
  await board.boardRef.update({ name: 'Renamed board' })
  await board.publish()
  const after = await board.policy()
  assert.equal(after.boardName, 'Renamed board')
  assert.equal(after.accessRevision, before.accessRevision, 'a rename is not an access change')
  await board.publish()
  assert.equal((await board.policy()).boardName, 'Renamed board', 'idempotent')
})

void test('a deleted policy keeps its name', async () => {
  const board = await privateBoard()
  await board.publish()
  await db.doc(`boardShares/${board.boardId}`).update({ deletedAt: '2026-11-27T00:00:00.000Z' })
  await board.boardRef.update({ name: 'After delete' })
  await board.publish()
  assert.equal((await board.policy()).boardName, 'First name')
})
