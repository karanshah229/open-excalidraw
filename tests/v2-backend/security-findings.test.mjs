/**
 * Regression tests for security findings #11 and #13 (emulators only).
 *
 * #11 Storage token URLs (`?alt=media&token=…`) bypass the rules, and any reader can learn a token
 *     (metadata read, upload response). Access narrowing on boardShares/projectShares strips every
 *     token under boards/{boardId}/ (functions/src/v2/revoke-download-tokens.ts). The deployed
 *     trigger is exercised in trigger.e2e.mjs (phase B); here the same code runs in-process.
 *     Emulator caveat: the emulator keeps tokens in its own list, so revocation goes through its
 *     admin delete_token endpoint; production clears the GCS custom metadata key instead.
 * #13 rooms/{boardId}/sessions/{id}/joinedAt must be the server time on create and can only stay
 *     or move to the server time later, so nobody can rank ahead of earlier sessions. `canEdit:
 *     true` is accepted only from callers with write access (lets live-room rank editors only).
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { describe, test } from 'node:test'
import {
  BUCKET,
  clientDownload,
  clientUpload,
  db,
  idToken,
  refreshProjectStorageAccess,
  refreshStorageAccess,
  rtdb,
  rtdbGet,
  rtdbPut,
  seedBoard,
  unique,
  v2,
} from './helpers.mjs'

const revoke = await v2('revoke-download-tokens')
const ok = (result, message) =>
  assert.ok(result.status === 200, `${message}: expected 200, got ${result.status} ${JSON.stringify(result.body ?? '')}`)
const denied = (result, message) =>
  assert.ok([401, 403].includes(result.status), `${message}: expected denial, got ${result.status} ${JSON.stringify(result.body ?? '')}`)

const objectUrl = (path) => `http://${process.env.FIREBASE_STORAGE_EMULATOR_HOST}/v0/b/${BUCKET}/o/${encodeURIComponent(path)}`
/** Rule-checked metadata read (what getMetadata / getDownloadURL do); returns the visible tokens. */
async function readTokens(path, token) {
  const response = await fetch(objectUrl(path), { headers: token ? { Authorization: `Firebase ${token}` } : {} })
  const body = await response.json().catch(() => ({}))
  return { status: response.status, tokens: String(body.downloadTokens ?? '').split(',').filter(Boolean) }
}
/** Anonymous token-URL download, exactly what a retained getDownloadURL link does. */
const fetchWithToken = async (path, downloadToken) =>
  (await fetch(`${objectUrl(path)}?alt=media&token=${encodeURIComponent(downloadToken)}`)).status

void describe('#11 download tokens do not outlive read access', () => {
  void test('readAccessNarrowed: only changes that can remove a reader trigger revocation', () => {
    const base = {
      ownerId: 'o',
      projectId: 'p',
      generalAccess: 'anyone_with_link',
      generalRole: 'editor',
      invitedEmails: ['a@x.test', 'b@x.test'],
      inheritProjectAccess: true,
    }
    const narrowed = (after, before = base) => revoke.readAccessNarrowed(before, after)
    assert.equal(revoke.readAccessNarrowed(undefined, base), false, 'create')
    assert.equal(narrowed(base), false, 'no change')
    assert.equal(narrowed({ ...base, generalRole: 'viewer' }), false, 'role downgrade keeps read access')
    assert.equal(narrowed({ ...base, invitedEmails: [...base.invitedEmails, 'c@x.test'] }), false, 'invitee added')
    assert.equal(narrowed({ ...base, name: 'Renamed', accessRevision: 9 }), false, 'rename')
    assert.equal(narrowed(base, { ...base, generalAccess: 'restricted' }), false, 'link sharing turned on')
    assert.equal(narrowed(undefined), true, 'policy deleted')
    assert.equal(narrowed({ ...base, deletedAt: '2026-11-22T00:00:00Z' }), true, 'soft-deleted')
    assert.equal(narrowed({ ...base, generalAccess: 'restricted' }), true, 'link sharing turned off')
    assert.equal(narrowed({ ...base, invitedEmails: ['a@x.test'] }), true, 'invitee removed')
    assert.equal(narrowed({ ...base, inheritProjectAccess: false }), true, 'project inheritance off')
    assert.equal(narrowed({ ...base, projectId: 'q' }), true, 'moved to another project')
    assert.equal(narrowed({ ...base, ownerId: 'x' }), true, 'owner changed')
  })

  void test('a reader-minted token stops working once link access is revoked; owners keep rule-checked reads', async () => {
    const board = await seedBoard({ generalAccess: 'anyone_with_link', generalRole: 'editor' })
    const bind = { ownerId: board.ownerId, projectId: board.projectId }
    const reader = idToken(unique('link_reader'))
    const owner = idToken(board.ownerId)
    const file = `boards/${board.boardId}/files/${unique('img')}`
    const scene = `boards/${board.boardId}/scenes/1-${randomUUID()}.json.gz`
    const upload = await clientUpload(file, reader, new Uint8Array([137, 80, 78, 71, 9]), 'image/png', bind)
    ok(upload, 'link editor uploads an image')
    ok(await clientUpload(scene, reader, new Uint8Array([31, 139, 8, 0]), 'application/gzip', bind), 'link editor uploads a scene object')

    // Before revocation: the reader sees tokens (upload response, metadata read) and they work anonymously.
    const fileTokens = (await readTokens(file, reader)).tokens
    const sceneTokens = (await readTokens(scene, reader)).tokens
    assert.ok(fileTokens.length && sceneTokens.length, 'reader learns download tokens')
    assert.ok(fileTokens.includes(upload.body.downloadTokens), 'upload response carries a token')
    assert.equal(await fetchWithToken(file, fileTokens[0]), 200, 'token URL works before revocation')

    // Revoke link access, as manageBoardAccess would, then run the revocation the trigger runs.
    await db.doc(`boardShares/${board.boardId}`).update({ generalAccess: 'restricted' })
    // The boardShares trigger (mirrorBoardAccessToRtdb) re-derives storageAccess; see storage-access.ts.
    await refreshStorageAccess(board.boardId)
    assert.equal(await fetchWithToken(file, fileTokens[0]), 200, 'precondition: the rules alone do not stop a token URL')
    const result = await revoke.revokeBoardDownloadTokens(board.boardId)
    assert.equal(result.objects, 2)
    assert.ok(result.tokens >= 2)

    for (const token of fileTokens) assert.equal(await fetchWithToken(file, token), 403, 'old image token refused')
    for (const token of sceneTokens) assert.equal(await fetchWithToken(scene, token), 403, 'old scene token refused')
    denied(await readTokens(file, reader), 'revoked reader cannot read metadata (no fresh token)')
    denied(await clientDownload(file, reader), 'revoked reader cannot download')
    const ownerView = await readTokens(file, owner)
    assert.equal(ownerView.status, 200, 'owner still reads metadata')
    assert.ok(ownerView.tokens.every((token) => !fileTokens.includes(token)), 'only fresh tokens remain')
    const ownerDownload = await clientDownload(file, owner)
    assert.equal(ownerDownload.status, 200, 'owner rule-checked download (getBytes) still works')
    assert.deepEqual([...ownerDownload.bytes], [137, 80, 78, 71, 9])

    // Idempotent and harmless on a board with no objects.
    await revoke.revokeBoardDownloadTokens(board.boardId)
    assert.deepEqual(await revoke.revokeBoardDownloadTokens(unique('empty_board')), { objects: 0, tokens: 0 })
  })

  void test('revoking a project link strips tokens of the boards that inherit it', async () => {
    const ownerId = unique('owner')
    const projectId = unique('project')
    const boardId = unique('board')
    await db.doc(`users/${ownerId}/projects/${projectId}`).set({ ownerId, name: 'Project', active: true })
    await db.doc(`users/${ownerId}/projects/${projectId}/boards/${boardId}`).set({ name: 'Board', projectId, active: true })
    await db.doc(`projectShares/${projectId}`).set({
      ownerId,
      projectId,
      generalAccess: 'anyone_with_link',
      generalRole: 'viewer',
      invitedEmails: [],
      collaborators: {},
      pending: false,
    })
    await db.doc(`boardShares/${boardId}`).set({
      ownerId,
      projectId,
      boardName: 'Board',
      generalAccess: 'restricted',
      generalRole: 'viewer',
      inheritProjectAccess: true,
      invitedEmails: [],
      collaborators: {},
      pending: false,
    })
    // What the metadata and policy triggers derive for Storage (storageAccess/{boardId}).
    await refreshStorageAccess(boardId)
    const file = `boards/${boardId}/files/${unique('img')}`
    ok(await clientUpload(file, idToken(ownerId), new Uint8Array([1, 2, 3]), 'image/png', { ownerId, projectId }), 'owner uploads')
    const projectReader = idToken(unique('project_reader'))
    const seen = await readTokens(file, projectReader)
    assert.equal(seen.status, 200, 'project link reader reads the board file')
    assert.equal(await fetchWithToken(file, seen.tokens[0]), 200)

    await db.doc(`projectShares/${projectId}`).update({ generalAccess: 'restricted' })
    await refreshProjectStorageAccess(projectId, [ownerId]) // mirrorProjectAccess trigger
    assert.deepEqual(await revoke.revokeProjectDownloadTokens(projectId), { boards: 1, tokens: seen.tokens.length })
    for (const token of seen.tokens) assert.equal(await fetchWithToken(file, token), 403, 'old token refused')
    denied(await readTokens(file, projectReader), 'former project reader denied')
  })
})

void describe('#13 room session joinedAt is server time and canEdit needs write access', () => {
  const serverTime = { '.sv': 'timestamp' }

  void test('joinedAt: server time on create; never earlier on update', async () => {
    const board = await seedBoard({ generalAccess: 'anyone_with_link', generalRole: 'viewer' })
    const viewerUid = unique('link_viewer')
    const viewer = idToken(viewerUid)
    const sessions = `rooms/${board.boardId}/sessions`
    const owner = idToken(board.ownerId)
    ok(await rtdbPut(`${sessions}/owner1`, owner, { uid: board.ownerId, joinedAt: serverTime }), 'owner joins with server time')

    for (const [label, joinedAt] of [
      ['zero', 0],
      ['one second ago', Date.now() - 1000],
      ['30 s in the future', Date.now() + 30_000],
      ['string', 'early'],
    ])
      denied(await rtdbPut(`${sessions}/${unique('forged')}`, viewer, { uid: viewerUid, joinedAt }), `forged joinedAt (${label})`)

    // The attack from the finding: ten early sessions. Every one is refused now.
    let accepted = 0
    for (let index = 0; index < 10; index++)
      if ((await rtdbPut(`${sessions}/early-${index}`, viewer, { uid: viewerUid, joinedAt: 0 })).status === 200) accepted++
    assert.equal(accepted, 0, 'no early-ranked forged sessions')

    // Honest sessions rank after the owner's.
    ok(await rtdbPut(`${sessions}/viewer1`, viewer, { uid: viewerUid, joinedAt: serverTime }), 'viewer joins with server time')
    const list = (await rtdbGet(sessions, viewer)).body
    assert.ok(list.viewer1.joinedAt >= list.owner1.joinedAt, 'later joiner ranks later')

    // Updates: keep the value, or move to the server time (a re-join over an existing session).
    const original = list.viewer1.joinedAt
    ok(await rtdbPut(`${sessions}/viewer1`, viewer, { uid: viewerUid, joinedAt: original }), 'rewrite with the same joinedAt')
    ok(await rtdbPut(`${sessions}/viewer1/joinedAt`, viewer, original), 'child write with the same joinedAt')
    denied(await rtdbPut(`${sessions}/viewer1/joinedAt`, viewer, 0), 'move own session earlier (child write)')
    denied(await rtdbPut(`${sessions}/viewer1`, viewer, { uid: viewerUid, joinedAt: original - 1 }), 'move own session earlier')
    ok(await rtdbPut(`${sessions}/viewer1`, viewer, { uid: viewerUid, joinedAt: serverTime }), 're-join resets to server time')
    const rejoined = (await rtdbGet(`${sessions}/viewer1`, viewer)).body.joinedAt
    assert.ok(rejoined >= original, 're-join never ranks earlier')
    await rtdb.ref(sessions).remove()
  })

  void test('canEdit: true only for callers with write access; false or absent for anyone who may join', async () => {
    const editorEmail = `${unique('editor')}@example.com`.toLowerCase()
    const viewerEmail = `${unique('viewer')}@example.com`.toLowerCase()
    const board = await seedBoard({ members: { [editorEmail]: 'editor', [viewerEmail]: 'viewer' } })
    const sessions = `rooms/${board.boardId}/sessions`
    const join = (uid, token, extra) => rtdbPut(`${sessions}/${unique('s')}`, token, { uid, joinedAt: serverTime, ...extra })
    const editorUid = unique('editor_uid')
    const viewerUid = unique('viewer_uid')
    const editor = idToken(editorUid, { email: editorEmail })
    const viewer = idToken(viewerUid, { email: viewerEmail })
    ok(await join(board.ownerId, idToken(board.ownerId), { canEdit: true }), 'owner canEdit')
    ok(await join(editorUid, editor, { canEdit: true }), 'invited editor canEdit')
    denied(await join(viewerUid, viewer, { canEdit: true }), 'invited viewer cannot claim canEdit')
    ok(await join(viewerUid, viewer, { canEdit: false }), 'viewer canEdit false')
    ok(await join(viewerUid, viewer, {}), 'viewer without canEdit')
    denied(await join(editorUid, editor, { canEdit: 'yes' }), 'canEdit must be boolean')

    const linkBoard = await seedBoard({ generalAccess: 'anyone_with_link', generalRole: 'viewer' })
    const linkUid = unique('link_viewer')
    const linkViewer = idToken(linkUid)
    const linkSession = `rooms/${linkBoard.boardId}/sessions/${unique('s')}`
    denied(await rtdbPut(linkSession, linkViewer, { uid: linkUid, joinedAt: serverTime, canEdit: true }), 'link viewer cannot claim canEdit')
    ok(await rtdbPut(linkSession, linkViewer, { uid: linkUid, joinedAt: serverTime, canEdit: false }), 'link viewer joins as viewer')
    denied(await rtdbPut(`${linkSession}/canEdit`, linkViewer, true), 'link viewer cannot flip canEdit later')
    await rtdb.ref(sessions).remove()
    await rtdb.ref(`rooms/${linkBoard.boardId}`).remove()
  })
})
