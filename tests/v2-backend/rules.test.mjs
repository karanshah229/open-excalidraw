/** v2 security rules (Firestore head CAS, versions, Storage objects/files, RTDB rooms) as untrusted clients. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { before, describe, test } from 'node:test'
import {
  bucket,
  clientDelete,
  clientDownload,
  clientGet,
  clientList,
  clientUpload,
  clientWrite,
  db,
  idToken,
  refreshStorageAccess,
  rtdb,
  rtdbDelete,
  rtdbGet,
  rtdbPut,
  seedBoard,
  Timestamp,
  unique,
  v2,
} from './helpers.mjs'

const format = await v2('format')
const ok = (result, message) => assert.ok(result.status === 200, `${message}: expected 200, got ${result.status} ${JSON.stringify(result.body ?? '')}`)
const denied = (result, message) =>
  assert.ok([401, 403].includes(result.status), `${message}: expected denial, got ${result.status} ${JSON.stringify(result.body ?? '')}`)

const sceneBytes = () =>
  format.encodeSceneObject(format.createSceneObject({ elements: [{ id: 'a', type: 'rectangle', version: 1, versionNonce: 1 }] }))
const objectName = (revision) => `${revision}-${randomUUID()}.json.gz`

void describe('v2 rules', () => {
  let board, owner, editor, viewer, stranger
  const editorEmail = `${unique('editor')}@example.com`.toLowerCase()
  const viewerEmail = `${unique('viewer')}@example.com`.toLowerCase()
  const headFor = (revision, objectPath, extra = {}) => ({
    formatVersion: 2,
    ownerId: board.ownerId,
    projectId: board.projectId,
    revision,
    objectPath,
    sha256: 'a'.repeat(64),
    sizeBytes: 100,
    elementCount: 1,
    updatedAt: null,
    updatedBy: extra.updatedBy ?? editor.uid,
    reason: 'edit',
    label: null,
    ...extra,
  })

  before(async () => {
    board = await seedBoard({ members: { [editorEmail]: 'editor', [viewerEmail]: 'viewer' } })
    owner = { uid: board.ownerId, token: idToken(board.ownerId) }
    const e = unique('editor_uid')
    editor = { uid: e, token: idToken(e, { email: editorEmail }) }
    const v = unique('viewer_uid')
    viewer = { uid: v, token: idToken(v, { email: viewerEmail }) }
    const s = unique('stranger')
    stranger = { uid: s, token: idToken(s, { email: `${s}@example.com` }) }
  })

  void test('Storage scene objects before the head exists: storageAccess decides, uploader metadata cannot', async () => {
    const meta = (uid) => ({ uploaderUid: uid, ownerId: board.ownerId, projectId: board.projectId })
    const path = `boards/${board.boardId}/scenes/${objectName(1)}`
    denied(await clientUpload(path, viewer.token, sceneBytes(), 'application/gzip', meta(viewer.uid)), 'viewer upload')
    denied(await clientUpload(path, stranger.token, sceneBytes(), 'application/gzip', meta(stranger.uid)), 'stranger claiming the owner binding')
    denied(
      await clientUpload(path, stranger.token, sceneBytes(), 'application/gzip', { uploaderUid: stranger.uid, ownerId: stranger.uid, projectId: board.projectId }),
      'stranger declaring itself the owner',
    )
    denied(await clientUpload(path, editor.token, sceneBytes(), 'text/plain', meta(editor.uid)), 'content type')
    denied(
      await clientUpload(`boards/${board.boardId}/scenes/latest.json.gz`, editor.token, sceneBytes(), 'application/gzip', meta(editor.uid)),
      'object name pattern',
    )
    denied(
      await clientUpload(path, editor.token, sceneBytes(), 'application/gzip', { ...meta(editor.uid), uploaderUid: viewer.uid }),
      'uploaderUid must be the caller',
    )
    ok(await clientUpload(path, editor.token, sceneBytes(), 'application/gzip', meta(editor.uid)), 'editor upload')
    denied(await clientUpload(path, editor.token, sceneBytes(), 'application/gzip', meta(editor.uid)), 'objects are immutable')
    // No declared binding is needed any more (the access document carries it).
    ok(
      await clientUpload(`boards/${board.boardId}/scenes/${objectName(1)}`, editor.token, sceneBytes(), 'application/gzip', { uploaderUid: editor.uid }),
      'editor upload without declared binding',
    )
  })

  void test('Storage: a board without storageAccess is closed to everyone, even its owner', async () => {
    // Sources seeded but the server has not derived the access document yet.
    const ownerId = unique('owner')
    const projectId = unique('project')
    const boardId = unique('board')
    await db.doc(`users/${ownerId}/projects/${projectId}`).set({ ownerId, name: 'Project', active: true })
    await db.doc(`users/${ownerId}/projects/${projectId}/boards/${boardId}`).set({ name: 'Board', projectId, active: true })
    const ownerToken = idToken(ownerId)
    const meta = { uploaderUid: ownerId, ownerId, projectId }
    denied(await clientUpload(`boards/${boardId}/scenes/${objectName(1)}`, ownerToken, sceneBytes(), 'application/gzip', meta), 'owner scene upload')
    denied(await clientUpload(`boards/${boardId}/files/${unique('file')}`, ownerToken, [1, 2, 3], 'image/png', meta), 'owner file upload')
    await refreshStorageAccess(boardId, { ownerId, projectId })
    ok(await clientUpload(`boards/${boardId}/scenes/${objectName(1)}`, ownerToken, sceneBytes(), 'application/gzip', meta), 'owner upload once derived')
  })

  void test('Firestore head: create at revision 1 by an editor, bound to the real owner/project', async () => {
    const headPath = format.sceneHeadPath(board.boardId)
    const objectPath = `boards/${board.boardId}/scenes/${objectName(1)}`
    assert.equal((await clientGet(headPath, viewer.token)).status, 404, 'missing head is readable (not found, not denied)')
    denied(await clientWrite(headPath, viewer.token, headFor(1, objectPath, { updatedBy: viewer.uid }), { exists: false }), 'viewer create')
    denied(await clientWrite(headPath, editor.token, headFor(2, objectPath.replace('/1-', '/2-')), { exists: false }), 'create must be revision 1')
    denied(
      await clientWrite(headPath, editor.token, headFor(1, objectPath, { ownerId: editor.uid }), { exists: false }),
      'ownerId must be the board owner (B20 binding)',
    )
    denied(await clientWrite(headPath, editor.token, headFor(1, objectPath, { reason: 'migrate' }), { exists: false }), 'migrate is server-only')
    denied(
      await clientWrite(headPath, editor.token, headFor(1, objectPath, { lastCheckpointAt: new Date() }), { exists: false }),
      'lastCheckpointAt is reserved (null only)',
    )
    denied(
      await clientWrite(headPath, editor.token, headFor(1, `boards/other/scenes/${objectName(1)}`), { exists: false }),
      'object must belong to this board',
    )
    denied(
      await clientWrite(headPath, editor.token, headFor(1, objectPath), { exists: false, serverTime: [] }),
      'updatedAt must be request.time',
    )
    ok(await clientWrite(headPath, editor.token, headFor(1, objectPath, { lastCheckpointAt: null }), { exists: false }), 'editor create')
    ok(await clientGet(headPath, viewer.token), 'viewer reads head')
    denied(await clientGet(headPath, stranger.token), 'stranger reads head')
  })

  void test('Firestore head: compare-and-swap on revision', async () => {
    const headPath = format.sceneHeadPath(board.boardId)
    const p2 = `boards/${board.boardId}/scenes/${objectName(2)}`
    ok(await clientWrite(headPath, editor.token, headFor(2, p2), { exists: true }), 'revision 1 -> 2')
    denied(await clientWrite(headPath, editor.token, headFor(2, `boards/${board.boardId}/scenes/${objectName(2)}`), { exists: true }), 'stale base (2 -> 2)')
    denied(await clientWrite(headPath, editor.token, headFor(4, `boards/${board.boardId}/scenes/${objectName(4)}`), { exists: true }), 'skip (2 -> 4)')
    denied(await clientWrite(headPath, editor.token, headFor(3, p2), { exists: true }), 'path revision must equal head revision')
    denied(
      await clientWrite(headPath, editor.token, headFor(3, `boards/${board.boardId}/scenes/${objectName(3)}`, { projectId: 'other' }), { exists: true }),
      'projectId immutable',
    )
    denied(
      await clientWrite(headPath, viewer.token, headFor(3, `boards/${board.boardId}/scenes/${objectName(3)}`, { updatedBy: viewer.uid }), { exists: true }),
      'viewer update',
    )
    denied(
      await clientWrite(headPath, editor.token, headFor(3, `boards/${board.boardId}/scenes/${objectName(3)}`, { label: 'x' }), { exists: true }),
      'label only on named writes',
    )
    denied(
      await clientWrite(headPath, editor.token, { ...headFor(3, `boards/${board.boardId}/scenes/${objectName(3)}`), extra: 1 }, { exists: true }),
      'unknown field',
    )
    ok(
      await clientWrite(headPath, owner.token, headFor(3, `boards/${board.boardId}/scenes/${objectName(3)}`, { reason: 'named', label: 'Milestone', updatedBy: owner.uid }), { exists: true }),
      'owner named write 2 -> 3',
    )
    const stored = (await db.doc(headPath).get()).data()
    assert.equal(stored.revision, 3)
    assert.equal(stored.ownerId, board.ownerId)
  })

  void test('versions are readable by board readers and never writable by clients', async () => {
    await db.doc(format.sceneVersionPath(board.boardId, 1)).set({ revision: 1, objectPath: 'x', expiresAt: Timestamp.now() })
    ok(await clientGet(format.sceneVersionPath(board.boardId, 1), viewer.token), 'viewer get version')
    ok(await clientList(format.sceneVersionsPath(board.boardId), viewer.token), 'viewer list versions')
    denied(await clientGet(format.sceneVersionPath(board.boardId, 1), stranger.token), 'stranger get version')
    denied(await clientWrite(format.sceneVersionPath(board.boardId, 9), owner.token, { revision: 9 }, { serverTime: [] }), 'owner write version')
  })

  void test('Storage scene objects after the head exists: read/delete rules', async () => {
    const head = (await db.doc(format.sceneHeadPath(board.boardId)).get()).data()
    // The head's object exists for this test.
    await bucket.file(head.objectPath).save(Buffer.from(sceneBytes()), { contentType: 'application/gzip', metadata: { metadata: { uploaderUid: owner.uid } } })
    const failed = `boards/${board.boardId}/scenes/${objectName(4)}`
    ok(await clientUpload(failed, editor.token, sceneBytes(), 'application/gzip', { uploaderUid: editor.uid }), 'upload with head binding (no declared metadata)')
    const noUploader = `boards/${board.boardId}/scenes/${objectName(4)}`
    ok(await clientUpload(noUploader, editor.token, sceneBytes(), 'application/gzip'), 'upload without metadata')
    const download = await clientDownload(failed, viewer.token)
    assert.equal(download.status, 200, 'viewer downloads object')
    assert.equal(format.decodeSceneObject(download.bytes).elements[0].id, 'a')
    assert.equal((await clientDownload(failed, stranger.token)).status, 403, 'stranger download')
    denied(await clientDelete(failed, viewer.token), 'viewer delete')
    denied(await clientDelete(noUploader, editor.token), 'delete needs uploaderUid metadata')
    denied(await clientDelete(head.objectPath, owner.token), 'never the head object')
    assert.equal((await clientDelete(failed, editor.token)).status, 204, 'uploader deletes own failed upload')
  })

  void test('Storage files: editors create image/* once, readers read', async () => {
    const path = `boards/${board.boardId}/files/${unique('file')}`
    denied(await clientUpload(path, viewer.token, [1, 2, 3], 'image/png'), 'viewer upload file')
    denied(await clientUpload(path, editor.token, [1, 2, 3], 'text/html'), 'non-image file')
    denied(await clientUpload(`boards/${board.boardId}/files/bad.id`, editor.token, [1, 2, 3], 'image/png'), 'file id pattern')
    ok(await clientUpload(path, editor.token, [1, 2, 3], 'image/png'), 'editor upload file')
    denied(await clientUpload(path, editor.token, [4, 5, 6], 'image/png'), 'files are immutable')
    assert.equal((await clientDownload(path, viewer.token)).status, 200, 'viewer reads file')
    assert.equal((await clientDownload(path, stranger.token)).status, 403, 'stranger reads file')
    denied(await clientDelete(path, owner.token), 'files are never client-deleted')
  })

  void test('private board (no boardShares): only the owner (storageAccess from the metadata binding, then the head)', async () => {
    const privateBoard = await seedBoard({ shared: false })
    const ownerToken = idToken(privateBoard.ownerId)
    const path = `boards/${privateBoard.boardId}/scenes/${objectName(1)}`
    const meta = { ownerId: privateBoard.ownerId, projectId: privateBoard.projectId }
    denied(await clientUpload(path, stranger.token, sceneBytes(), 'application/gzip', meta), 'stranger claiming the owner')
    ok(await clientUpload(path, ownerToken, sceneBytes(), 'application/gzip', meta), 'owner upload')
    const headPath = format.sceneHeadPath(privateBoard.boardId)
    const head = { ...headFor(1, path), ownerId: privateBoard.ownerId, projectId: privateBoard.projectId, updatedBy: privateBoard.ownerId }
    denied(await clientWrite(headPath, stranger.token, { ...head, updatedBy: stranger.uid }, { exists: false }), 'stranger create')
    ok(await clientWrite(headPath, ownerToken, head, { exists: false }), 'owner create')
    denied(await clientGet(headPath, stranger.token), 'stranger read')
  })

  void test('legacy boards cannot get a fresh client head (must migrate)', async () => {
    const legacyBoard = await seedBoard({ members: { [editorEmail]: 'editor' } })
    await db.doc(`boardScenes/${legacyBoard.boardId}`).set({ ownerId: legacyBoard.ownerId, projectId: legacyBoard.projectId, headRevisionId: 'r1', generation: 1 })
    const path = `boards/${legacyBoard.boardId}/scenes/${objectName(1)}`
    const head = { ...headFor(1, path), ownerId: legacyBoard.ownerId, projectId: legacyBoard.projectId }
    denied(await clientWrite(format.sceneHeadPath(legacyBoard.boardId), editor.token, head, { exists: false }), 'create over a chunked legacy board')

    const embedded = await seedBoard({ members: { [editorEmail]: 'editor' } })
    await db.doc(`users/${embedded.ownerId}/projects/${embedded.projectId}/boards/${embedded.boardId}`).update({ scene: { elements: [{ id: 'x' }] } })
    const embeddedHead = { ...headFor(1, `boards/${embedded.boardId}/scenes/${objectName(1)}`), ownerId: embedded.ownerId, projectId: embedded.projectId }
    denied(await clientWrite(format.sceneHeadPath(embedded.boardId), editor.token, embeddedHead, { exists: false }), 'create over an embedded legacy scene')

    const empty = await seedBoard({ members: { [editorEmail]: 'editor' } })
    await db.doc(`users/${empty.ownerId}/projects/${empty.projectId}/boards/${empty.boardId}`).update({ scene: { elements: [] } })
    const emptyHead = { ...headFor(1, `boards/${empty.boardId}/scenes/${objectName(1)}`), ownerId: empty.ownerId, projectId: empty.projectId }
    ok(await clientWrite(format.sceneHeadPath(empty.boardId), editor.token, emptyHead, { exists: false }), 'empty embedded scene is not legacy content')
  })

  void test('RTDB rooms: sessions and presence are the caller own, readers may join', async () => {
    const room = format.roomPath(board.boardId)
    const editorSession = unique('s_editor')
    const viewerSession = unique('s_viewer')
    ok(await rtdbPut(`${room}/sessions/${editorSession}`, editor.token, { uid: editor.uid, joinedAt: { '.sv': 'timestamp' } }), 'editor joins')
    denied(await rtdbPut(`${room}/sessions/${unique('s')}`, editor.token, { uid: viewer.uid, joinedAt: { '.sv': 'timestamp' } }), 'session for another uid')
    denied(await rtdbPut(`${room}/sessions/${unique('s')}`, stranger.token, { uid: stranger.uid, joinedAt: { '.sv': 'timestamp' } }), 'stranger joins')
    denied(await rtdbPut(`${room}/sessions/${unique('s')}`, editor.token, { uid: editor.uid, joinedAt: { '.sv': 'timestamp' }, extra: true }), 'extra session field')
    ok(await rtdbPut(`${room}/sessions/${viewerSession}`, viewer.token, { uid: viewer.uid, joinedAt: { '.sv': 'timestamp' } }), 'viewer joins')
    denied(await rtdbDelete(`${room}/sessions/${editorSession}`, viewer.token), 'viewer removes editor session')
    const presence = (uid, extra = {}) => ({
      uid,
      name: 'Viewer',
      color: '#123456',
      role: 'viewer',
      lastSeen: { '.sv': 'timestamp' },
      cursor: { x: 1, y: 2 },
      selectedIds: { a: true },
      ...extra,
    })
    ok(await rtdbPut(`${room}/presence/${viewerSession}`, viewer.token, presence(viewer.uid)), 'viewer presence for own session')
    denied(await rtdbPut(`${room}/presence/${editorSession}`, viewer.token, presence(viewer.uid)), 'presence for another session')
    denied(await rtdbPut(`${room}/presence/${viewerSession}`, viewer.token, presence(viewer.uid, { token: 'x' })), 'extra presence field')
    denied(await rtdbPut(`${room}/presence/${viewerSession}`, viewer.token, presence(viewer.uid, { name: 'x'.repeat(200) })), 'presence name too long')
    denied(await rtdbPut(`${room}/presence/${viewerSession}`, viewer.token, presence(viewer.uid, { avatarUrl: 'javascript:alert(1)' })), 'avatar url scheme')
    ok(await rtdbGet(`${room}/sessions`, viewer.token), 'viewer reads sessions')
    denied(await rtdbGet(`${room}/sessions`, stranger.token), 'stranger reads sessions')
    ok(await rtdbDelete(`${room}/presence/${viewerSession}`, viewer.token), 'viewer removes own presence')
  })

  void test('RTDB rooms: element records are editor-only, typed, and LWW (higher version / lower nonce)', async () => {
    const elements = format.roomElementsPath(board.boardId)
    const record = (version, versionNonce, extra = {}) => ({
      version,
      versionNonce,
      data: JSON.stringify({ id: 'e1', version, versionNonce }),
      updatedBy: editor.uid,
      updatedAt: { '.sv': 'timestamp' },
      ...extra,
    })
    denied(await rtdbPut(`${elements}/e1`, viewer.token, record(1, 5, { updatedBy: viewer.uid })), 'viewer writes element')
    ok(await rtdbPut(`${elements}/e1`, editor.token, record(2, 5)), 'first write')
    denied(await rtdbPut(`${elements}/e1`, editor.token, record(2, 6)), 'same version, higher nonce loses')
    denied(await rtdbPut(`${elements}/e1`, editor.token, record(1, 1)), 'lower version loses')
    ok(await rtdbPut(`${elements}/e1`, editor.token, record(2, 4)), 'same version, lower nonce wins')
    ok(await rtdbPut(`${elements}/e1`, editor.token, record(3, 9)), 'higher version wins')
    denied(await rtdbPut(`${elements}/e2`, editor.token, record(1, 1, { updatedBy: viewer.uid })), 'updatedBy must be the caller')
    denied(await rtdbPut(`${elements}/e2`, editor.token, record(1.5, 1)), 'version must be an integer')
    denied(await rtdbPut(`${elements}/e2`, editor.token, record(1, 1, { data: 'x'.repeat(262145) })), 'record too large')
    denied(await rtdbPut(`${elements}/e2`, editor.token, record(1, 1, { extra: 1 })), 'extra record field')
    denied(await rtdbPut(`${elements}/${'x'.repeat(129)}`, editor.token, record(1, 1)), 'element id pattern')
    denied(await rtdbGet(elements, stranger.token), 'stranger reads elements')
    ok(await rtdbGet(elements, viewer.token), 'viewer reads elements')
    denied(await rtdbDelete(`${elements}/e1`, viewer.token), 'viewer deletes record')
    ok(await rtdbDelete(`${elements}/e1`, editor.token), 'editor version-checked cleanup may delete')
    assert.equal((await rtdb.ref(`${elements}/e1`).get()).exists(), false)
  })
})
