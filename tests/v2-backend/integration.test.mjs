/**
 * v2 integration: rollout gate (legacy writers refuse migrated boards), migration fence, and the
 * rule changes made when the v2 rules were merged into the real rules files (onDisconnect arming,
 * getMetadata existence checks, legacy RTDB/Firestore/Storage writes closed after migration).
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { describe, test } from 'node:test'
import {
  BUCKET,
  Timestamp,
  bucket,
  clientUpload,
  toFields,
  db,
  element,
  idToken,
  legacy,
  putFile,
  putSceneObject,
  rtdb,
  rtdbDelete,
  rtdbPut,
  seedBoard,
  unique,
  v2,
} from './helpers.mjs'

const { migrateBoard } = await v2('migrate')
const gate = await v2('rollout-gate')
const scenes = await legacy('board-scenes')
const history = await legacy('board-history')
const reset = await legacy('scene-generation-reset')
const { packScene, manifestDigest, paginateReferences } = await legacy('scene-codec')

const status = (result) => `${result.status} ${JSON.stringify(result.body ?? '')}`
const ok = (result, message) => assert.ok(result.status === 200, `${message}: expected 200, got ${status(result)}`)
const denied = (result, message) =>
  assert.ok([401, 403].includes(result.status), `${message}: expected denial, got ${status(result)}`)
const migratedError = (error) => {
  assert.equal(error.code, 'failed-precondition', error.stack)
  assert.equal(error.details?.reason, 'board-migrated', JSON.stringify(error.details))
  return true
}
/** Partial client update (updateMask), so rules see only the changed keys. */
async function clientPatch(path, token, data, serverTime = []) {
  const name = `projects/${process.env.GCLOUD_PROJECT}/databases/(default)/documents/${path}`
  const plain = Object.fromEntries(Object.entries(data).filter(([key]) => !serverTime.includes(key)))
  const response = await fetch(
    `http://${process.env.FIRESTORE_EMULATOR_HOST}/v1/projects/${process.env.GCLOUD_PROJECT}/databases/(default)/documents:commit`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        writes: [
          {
            update: { name, fields: toFields(plain) },
            updateMask: { fieldPaths: Object.keys(plain) },
            ...(serverTime.length
              ? { updateTransforms: serverTime.map((fieldPath) => ({ fieldPath, setToServerValue: 'REQUEST_TIME' })) }
              : {}),
            currentDocument: { exists: true },
          },
        ],
      }),
    },
  )
  return { status: response.status, body: await response.text() }
}
const call = (fn, uid, data) => fn.run({ auth: { uid, token: {} }, data, rawRequest: {} })
const pageId = (index) => String(index).padStart(6, '0')

/** Stage a legacy chunked commit candidate with Admin (as the old client's callables would). */
async function stageLegacy(boardId, head, payload, uploaderUid) {
  const commitId = unique('commit')
  const root = `boardScenes/${boardId}`
  const control = (await db.doc(`${root}/maintenance/control`).get()).data()
  const chunks = (await packScene(payload)).map((chunk, slot) => ({ ...chunk, chunkId: `${commitId}_${pageId(slot)}` }))
  const references = chunks.map(({ chunkId, digest }) => ({ chunkId, digest }))
  const pages = paginateReferences(references)
  const now = Timestamp.now()
  await db.doc(`${root}/uploads/${commitId}`).create({
    uploaderUid,
    expectedHeadRevisionId: head.headRevisionId,
    generation: head.generation,
    sceneFormatVersion: 1,
    sceneProtocolVersion: 2,
    expectedFence: head.restoreFence ?? 0,
    pageCount: pages.length,
    chunkCount: chunks.length,
    newChunkCount: chunks.length,
    candidateDigest: await manifestDigest(references, head.generation),
    maintenanceEpoch: control?.epoch ?? 1,
    createdAt: now,
    expiresAt: Timestamp.fromMillis(now.toMillis() + 3_600_000),
  })
  for (let slot = 0; slot < chunks.length; slot++)
    await db.doc(`${root}/chunks/${chunks[slot].chunkId}`).create({
      payload: chunks[slot].payload,
      digest: chunks[slot].digest,
      uploadId: commitId,
      slot,
      uploaderUid,
      generation: head.generation,
      kind: 'records',
    })
  for (let slot = 0; slot < pages.length; slot++)
    await db.doc(`${root}/uploads/${commitId}/pages/${pageId(slot)}`).create({ references: pages[slot] })
  return commitId
}

async function legacyEdit(boardId, ownerId, label) {
  const head = (await db.doc(`boardScenes/${boardId}`).get()).data()
  const base = await scenes.loadSceneRevision(boardId, head)
  const scene = { ...base.scene, elements: [...base.scene.elements, element(label, { version: 1, versionNonce: 7 })] }
  return { head, commitId: await stageLegacy(boardId, head, scene, ownerId) }
}

describe('v2 rollout gate: legacy writers', () => {
  test('legacy commit is allowed before migration and refused after it', async () => {
    const board = await seedBoard()
    const { boardId, ownerId } = board
    await db.doc(`users/${ownerId}/projects/${board.projectId}/boards/${boardId}`).update({
      scene: { elements: [element('A')], appState: {}, files: {} },
    })
    await scenes.ensureScene(boardId, { uid: ownerId })

    // Before: the old client's commit callable works as before.
    const before = await legacyEdit(boardId, ownerId, 'B')
    await call(scenes.commitBoardScene, ownerId, { boardId, commitId: before.commitId, sceneProtocolVersion: 2 })
    const committed = (await db.doc(`boardScenes/${boardId}`).get()).data()
    assert.notEqual(committed.headRevisionId, before.head.headRevisionId, 'legacy commit moved the legacy head')

    // A candidate staged before the migration and published after it must not land either.
    const staged = await legacyEdit(boardId, ownerId, 'C')
    const result = await migrateBoard(boardId, { actor: { uid: ownerId } })
    assert.equal(result.migrated, true)
    const migratedHead = (await db.doc(`sceneHeads/${boardId}`).get()).data()
    assert.ok(migratedHead, 'v2 head exists')

    const legacyHead = (await db.doc(`boardScenes/${boardId}`).get()).data()
    await assert.rejects(
      call(scenes.commitBoardScene, ownerId, { boardId, commitId: staged.commitId, sceneProtocolVersion: 2 }),
      migratedError,
    )
    // The in-transaction check (publication step) refuses it too, independent of the pre-check.
    await assert.rejects(scenes.commitSceneCandidate(boardId, staged.commitId, { uid: ownerId }), migratedError)
    assert.equal(
      (await db.doc(`boardScenes/${boardId}`).get()).data().headRevisionId,
      legacyHead.headRevisionId,
      'legacy head unchanged after the refused commits',
    )

    // Every other legacy writer refuses the migrated board before doing any work.
    const writers = [
      [scenes.beginBoardSceneUpload, { commitId: unique('c'), expectedHeadRevisionId: legacyHead.headRevisionId }],
      [scenes.stageBoardSceneChunk, { commitId: staged.commitId }],
      [scenes.stageBoardScenePage, { commitId: staged.commitId }],
      [scenes.ensureBoardScene, {}],
      [scenes.createNamedBoardSceneVersion, { name: 'named' }],
      [scenes.prepareBoardSceneGenerationReset, { operationId: unique('op'), versionId: unique('v') }],
      [scenes.repackBoardScene, {}],
      [reset.fenceBoardSceneGenerationReset, { operationId: unique('op') }],
      [reset.publishBoardSceneGenerationReset, { operationId: unique('op') }],
      [history.restoreBoardVersion, { operationId: unique('op'), versionId: unique('v'), expectedGeneration: 1, expectedFence: 0 }],
    ]
    for (const [fn, data] of writers)
      await assert.rejects(call(fn, ownerId, { boardId, sceneProtocolVersion: 2, ...data }), migratedError)
    await assert.rejects(
      call(history.importBoardVersion, ownerId, {
        boardId,
        commitId: unique('c'),
        sourceBaseVersionId: unique('v'),
        localBranchId: unique('b'),
        boardName: 'Board',
        capturedAt: new Date().toISOString(),
        branchSequence: 1,
      }),
      migratedError,
    )
    // Reads keep working for old clients until they reload (no fork possible).
    const listed = await call(history.boardHistory, ownerId, { boardId, operation: 'list' })
    assert.ok(listed, 'legacy history listing still answers')
    // The v2 head is untouched by all of the above.
    assert.equal((await db.doc(`sceneHeads/${boardId}`).get()).data().revision, migratedHead.revision)
  })

  test('migration retries when a legacy write lands while it converts, and keeps that write', async () => {
    const board = await seedBoard()
    const { boardId, ownerId, projectId } = board
    const boardDoc = db.doc(`users/${ownerId}/projects/${projectId}/boards/${boardId}`)
    await boardDoc.update({ scene: { elements: [element('A')], appState: {}, files: {} } })
    const original = db.runTransaction.bind(db)
    let calls = 0
    db.runTransaction = async (...args) => {
      if (calls++ === 0) {
        // An old client's embedded-scene save between the migration's read and its transaction.
        await boardDoc.update({ scene: { elements: [element('A'), element('LATE')], appState: {}, files: {} } })
      }
      return original(...args)
    }
    let result
    try {
      result = await migrateBoard(boardId, { actor: { uid: ownerId }, projectId })
    } finally {
      db.runTransaction = original
    }
    assert.equal(result.migrated, true)
    assert.ok(calls >= 2, `the first head transaction was refused and retried (${calls} transactions)`)
    const format = await v2('format')
    const head = (await db.doc(`sceneHeads/${boardId}`).get()).data()
    const [bytes] = await bucket.file(head.objectPath).download()
    const object = format.decodeSceneObject(new Uint8Array(bytes))
    assert.deepEqual(object.elements.map((e) => e.id).sort(), ['A', 'LATE'], 'the late legacy write is in the v2 head')
    const leftovers = (await bucket.getFiles({ prefix: format.sceneObjectPrefix(boardId) }))[0]
    assert.equal(leftovers.length, 1, 'the first attempt deleted its upload')
  })

  test('migration sets the legacy RTDB fence; legacy element writes are refused after it', async () => {
    const board = await seedBoard()
    const { boardId, ownerId, projectId } = board
    await db.doc(`users/${ownerId}/projects/${projectId}/boards/${boardId}`).update({
      scene: { elements: [element('A')], appState: {}, files: {} },
    })
    const token = idToken(ownerId)
    const sessionId = unique('s')
    const epoch = randomUUID()
    await rtdb.ref(`presence/${boardId}/${sessionId}`).set({ userId: ownerId, sessionId, connectionEpoch: epoch })
    await rtdb.ref(`system/sceneConnectionEpochs/${boardId}/${sessionId}`).set({ userId: ownerId, token: epoch, sceneGeneration: 1 })
    const record = (version) => ({
      id: 'A',
      version,
      versionNonce: 1,
      lastModifiedBy: ownerId,
      data: JSON.stringify(element('A', { version })),
      sessionId,
      connectionEpoch: epoch,
    })
    ok(await rtdbPut(`boards/${boardId}/elements/A`, token, record(2)), 'legacy delta before migration')
    denied(await rtdbPut(`boards/${boardId}/migratedToV2`, token, true), 'clients cannot set the fence')

    await migrateBoard(boardId, { actor: { uid: ownerId }, projectId })
    assert.equal((await rtdb.ref(`boards/${boardId}/migratedToV2`).get()).val(), true)
    denied(await rtdbPut(`boards/${boardId}/elements/A`, token, record(3)), 'legacy delta after migration')
    denied(await rtdbDelete(`boards/${boardId}/migratedToV2`, token), 'clients cannot clear the fence')

    // Re-running the migration on a migrated board re-asserts the fence (self-healing).
    await rtdb.ref(`boards/${boardId}/migratedToV2`).remove()
    const again = await migrateBoard(boardId, { actor: { uid: ownerId }, projectId })
    assert.equal(again.migrated, false)
    assert.equal((await rtdb.ref(`boards/${boardId}/migratedToV2`).get()).val(), true)
  })

  test('legacy embedded-scene and snapshot writes are refused by rules after migration; renames still work', async () => {
    const board = await seedBoard()
    const { boardId, ownerId, projectId } = board
    const token = idToken(ownerId)
    const shareScene = { elements: [element('S')], appState: {}, files: {} }
    ok(
      await clientPatch(`boardShares/${boardId}`, token, { scene: shareScene, updatedAt: null }, ['updatedAt']),
      'embedded scene save before migration',
    )
    const snapshotPath = `boards/${boardId}/snapshots/${unique('snap')}`
    ok(await clientUpload(snapshotPath, token, Buffer.from('{}'), 'application/json'), 'snapshot before migration')

    await migrateBoard(boardId, { actor: { uid: ownerId }, projectId })
    denied(
      await clientPatch(`boardShares/${boardId}`, token, { scene: { ...shareScene, elements: [] }, updatedAt: null }, ['updatedAt']),
      'embedded scene save on boardShares after migration',
    )
    denied(
      await clientPatch(`users/${ownerId}/projects/${projectId}/boards/${boardId}`, token, { scene: { elements: [], appState: {}, files: {} } }),
      'embedded scene save on the private board after migration',
    )
    ok(
      await clientPatch(`boardShares/${boardId}`, token, { boardName: 'Renamed', updatedAt: null }, ['updatedAt']),
      'rename on boardShares after migration',
    )
    ok(
      await clientPatch(`users/${ownerId}/projects/${projectId}/boards/${boardId}`, token, { name: 'Renamed' }),
      'rename on the private board after migration',
    )
    denied(
      await clientUpload(`boards/${boardId}/snapshots/${unique('snap')}`, token, Buffer.from('{}'), 'application/json'),
      'snapshot after migration',
    )
  })
})

describe('v2 rules changes from the integration', () => {
  const storageBase = () => `http://${process.env.FIREBASE_STORAGE_EMULATOR_HOST}/v0/b/${BUCKET}/o`
  const getMetadata = async (path, token) => {
    const response = await fetch(`${storageBase()}/${encodeURIComponent(path)}`, {
      headers: token ? { Authorization: `Firebase ${token}` } : {},
    })
    return { status: response.status, body: await response.text() }
  }

  test('getMetadata of a missing file: readers get not-found, others are denied', async () => {
    const viewerEmail = `${unique('viewer')}@example.com`.toLowerCase()
    const board = await seedBoard({ members: { [viewerEmail]: 'viewer' } })
    const { boardId, ownerId, projectId } = board
    const owner = idToken(ownerId)
    const viewer = idToken(unique('viewer_uid'), { email: viewerEmail })
    const stranger = idToken(unique('stranger'))
    const missing = `boards/${boardId}/files/${unique('missing')}`

    // No head yet: any signed-in caller learns only "absent" (the missing head is public anyway).
    assert.equal((await getMetadata(missing, owner)).status, 404, 'owner, no head')
    assert.equal((await getMetadata(missing, stranger)).status, 404, 'signed in, no head')
    denied(await getMetadata(missing), 'unauthenticated, no head')

    const object = await putSceneObject(boardId, 1, { elements: [element('A')] })
    await db.doc(`sceneHeads/${boardId}`).set({
      formatVersion: 2,
      ownerId,
      projectId,
      revision: 1,
      objectPath: object.path,
      sha256: object.sha256,
      sizeBytes: object.sizeBytes,
      elementCount: 1,
      updatedAt: Timestamp.now(),
      updatedBy: ownerId,
      reason: 'edit',
      label: null,
    })
    assert.equal((await getMetadata(missing, owner)).status, 404, 'owner, head')
    assert.equal((await getMetadata(missing, viewer)).status, 404, 'viewer, head')
    denied(await getMetadata(missing, stranger), 'stranger, head')

    const present = await putFile(boardId, unique('img'))
    assert.equal((await getMetadata(present, viewer)).status, 200, 'viewer reads metadata of an existing file')
    denied(await getMetadata(present, stranger), 'stranger cannot read an existing file')
  })

  test('RTDB: arming onDisconnect remove for a record the caller is about to own', async () => {
    const viewerEmail = `${unique('viewer')}@example.com`.toLowerCase()
    const board = await seedBoard({ members: { [viewerEmail]: 'viewer' } })
    const { boardId } = board
    const viewerUid = unique('viewer_uid')
    const viewer = idToken(viewerUid, { email: viewerEmail })
    const other = idToken(unique('stranger'))
    const sessionId = `s${Date.now()}`
    // Arming onDisconnect().remove() is checked as removing the (missing) record now.
    ok(await rtdbDelete(`rooms/${boardId}/sessions/${sessionId}`, viewer), 'arm session removal before first write')
    ok(await rtdbDelete(`rooms/${boardId}/presence/${sessionId}`, viewer), 'arm presence removal before first write')
    denied(await rtdbDelete(`rooms/${boardId}/sessions/${sessionId}`, other), 'no read access: still denied')

    ok(await rtdbPut(`rooms/${boardId}/sessions/${sessionId}`, viewer, { uid: viewerUid, joinedAt: Date.now() }), 'join')
    ok(
      await rtdbPut(`rooms/${boardId}/presence/${sessionId}`, viewer, { uid: viewerUid, name: 'V', color: '#000', role: 'viewer', lastSeen: Date.now() }),
      'presence for the own session',
    )
    // A second reader may arm removal of missing records but never remove someone else's.
    const peerUid = unique('peer')
    const peerEmail = `${unique('peer')}@example.com`.toLowerCase()
    await db.doc(`boardShares/${boardId}`).update({ invitedEmails: [viewerEmail, peerEmail] })
    await rtdb.ref(`boardAccess/${boardId}/readerEmails`).set(`|${viewerEmail}|${peerEmail}|`)
    const peer = idToken(peerUid, { email: peerEmail })
    ok(await rtdbDelete(`rooms/${boardId}/sessions/${sessionId}_peer`, peer), 'peer arms its own missing session')
    denied(await rtdbDelete(`rooms/${boardId}/sessions/${sessionId}`, peer), "cannot remove another user's session")
    denied(await rtdbDelete(`rooms/${boardId}/presence/${sessionId}`, peer), "cannot remove another user's presence")
    ok(await rtdbDelete(`rooms/${boardId}/presence/${sessionId}`, viewer), 'own presence removal')
    ok(await rtdbDelete(`rooms/${boardId}/sessions/${sessionId}`, viewer), 'own session removal')
  })
})

test('rollout gate helper reports migration state', async () => {
  const boardId = unique('gate')
  assert.equal(await gate.isBoardMigrated(boardId), false)
  await gate.assertBoardNotMigrated(boardId)
  await db.doc(`sceneHeads/${boardId}`).set({ formatVersion: 2 })
  assert.equal(await gate.isBoardMigrated(boardId), true)
  await assert.rejects(gate.assertBoardNotMigrated(boardId), migratedError)
})
