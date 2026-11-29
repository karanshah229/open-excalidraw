/**
 * Rules after the v1 core was deleted: board metadata never carries a scene, `boardShares` is
 * written by functions only, legacy Storage/RTDB paths are closed, plus the rule changes made when
 * the v2 rules were merged (onDisconnect arming, getMetadata existence checks).
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  BUCKET,
  Timestamp,
  clientUpload,
  clientWrite,
  toFields,
  db,
  element,
  idToken,
  putFile,
  putSceneObject,
  rtdb,
  rtdbDelete,
  rtdbGet,
  rtdbPut,
  seedBoard,
  unique,
} from './helpers.mjs'

const status = (result) => `${result.status} ${JSON.stringify(result.body ?? '')}`
const ok = (result, message) => assert.ok(result.status === 200, `${message}: expected 200, got ${status(result)}`)
const denied = (result, message) =>
  assert.ok([401, 403].includes(result.status), `${message}: expected denial, got ${status(result)}`)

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

void describe('rules without the v1 core', () => {
  void test('board metadata never carries a scene; renames still work', async () => {
    const { boardId, ownerId, projectId } = await seedBoard()
    const token = idToken(ownerId)
    const boardPath = `users/${ownerId}/projects/${projectId}/boards/${boardId}`
    denied(await clientPatch(boardPath, token, { scene: { elements: [], appState: {}, files: {} } }), 'scene on the private board')
    denied(await clientPatch(boardPath, token, { sceneId: 'legacy' }), 'sceneId on the private board')
    ok(await clientPatch(boardPath, token, { name: 'Renamed' }), 'rename on the private board')
    const created = `users/${ownerId}/projects/${projectId}/boards/${unique('board')}`
    denied(
      await clientWrite(created, token, { name: 'New', projectId, active: true, scene: { elements: [] } }, { exists: false, serverTime: [] }),
      'create with an embedded scene',
    )
    ok(await clientWrite(created, token, { name: 'New', projectId, active: true }, { exists: false, serverTime: [] }), 'create metadata')
  })

  void test('boardShares is written by functions only (editors rename through renameBoardV2)', async () => {
    const editorEmail = `${unique('ed')}@example.com`.toLowerCase()
    const { boardId, ownerId } = await seedBoard({ members: { [editorEmail]: 'editor' } })
    const editor = idToken(unique('editor'), { email: editorEmail })
    for (const [who, token] of [['owner', idToken(ownerId)], ['editor', editor]]) {
      denied(await clientPatch(`boardShares/${boardId}`, token, { boardName: 'Renamed', updatedAt: null }, ['updatedAt']), `${who} rename`)
      denied(
        await clientPatch(`boardShares/${boardId}`, token, { scene: { elements: [element('S')], appState: {}, files: {} } }),
        `${who} embedded scene`,
      )
    }
  })

  void test('legacy Storage and RTDB paths are closed to clients', async () => {
    const { boardId, ownerId } = await seedBoard({ generalAccess: 'anyone_with_link', generalRole: 'editor' })
    const token = idToken(ownerId)
    denied(await clientUpload(`boards/${boardId}/snapshots/${unique('snap')}`, token, Buffer.from('{}'), 'application/json'), 'snapshot upload')
    denied(await clientUpload(`boards/${boardId}/assets/${unique('img')}`, token, Buffer.from([1]), 'image/png'), 'legacy asset upload')
    await rtdb.ref(`boards/${boardId}/elements/A`).set({ id: 'A', version: 1 })
    denied(await rtdbGet(`boards/${boardId}`, token), 'legacy room read')
    denied(await rtdbPut(`boards/${boardId}/elements/B`, token, { id: 'B', version: 1 }), 'legacy element write')
    denied(await rtdbPut(`presence/${boardId}/s1`, token, { userId: ownerId, sessionId: 's1' }), 'legacy presence')
    denied(await rtdbPut(`activeSessions/${boardId}/s1`, token, { userId: ownerId, sessionId: 's1', joinedAt: Date.now() }), 'lobby record')
    denied(await rtdbDelete(`system/sceneConnectionEpochs/${boardId}/s1/token`, token), 'epoch token')
  })
})

void describe('v2 rules changes from the integration', () => {
  const storageBase = () => `http://${process.env.FIREBASE_STORAGE_EMULATOR_HOST}/v0/b/${BUCKET}/o`
  const getMetadata = async (path, token) => {
    const response = await fetch(`${storageBase()}/${encodeURIComponent(path)}`, {
      headers: token ? { Authorization: `Firebase ${token}` } : {},
    })
    return { status: response.status, body: await response.text() }
  }

  void test('getMetadata of a missing file: readers get not-found, others are denied', async () => {
    const viewerEmail = `${unique('viewer')}@example.com`.toLowerCase()
    const board = await seedBoard({ members: { [viewerEmail]: 'viewer' } })
    const { boardId, ownerId, projectId } = board
    const owner = idToken(ownerId)
    const viewer = idToken(unique('viewer_uid'), { email: viewerEmail })
    const stranger = idToken(unique('stranger'))
    const missing = `boards/${boardId}/files/${unique('missing')}`

    // No head yet: storageAccess (derived from the metadata binding) already decides; only readers
    // learn "absent".
    assert.equal((await getMetadata(missing, owner)).status, 404, 'owner, no head')
    assert.equal((await getMetadata(missing, viewer)).status, 404, 'viewer, no head')
    denied(await getMetadata(missing, stranger), 'signed-in stranger, no head')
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

  void test('RTDB: arming onDisconnect remove for a record the caller is about to own', async () => {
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

    ok(await rtdbPut(`rooms/${boardId}/sessions/${sessionId}`, viewer, { uid: viewerUid, joinedAt: { '.sv': 'timestamp' } }), 'join')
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
