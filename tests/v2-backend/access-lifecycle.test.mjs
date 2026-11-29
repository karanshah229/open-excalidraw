/**
 * storageAccess/{boardId} end to end on the emulators (phase A, functions in-process):
 *
 * (a) Project squatting. Project ids are client-chosen and projectShares is global, so an
 *     attacker can create users/{attacker}/projects/{victimProjectId}. manageProject must refuse
 *     to create a policy for an id another owner's boards use, and a squatter policy that exists
 *     anyway (created before the fix) must neither grant nor block: Firestore, Storage, RTDB,
 *     notes and rename all ignore it.
 * (b) Lifecycle. The sharing callables refresh storageAccess before they return, so Storage
 *     reads and uploads follow link sharing, invitations, project inheritance, project delete and
 *     board delete right after each call (no trigger needed).
 * (c) Clients can neither read nor write storageAccess (it holds invitee emails).
 *
 * Triggers are invoked with .run() where the real system would fire them (publishProjectBoard
 * for new board metadata, mirrorProjectAccess for a projectShares write).
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { describe, test } from 'node:test'
import {
  clientDownload,
  clientGet,
  clientList,
  clientUpload,
  clientWrite,
  db,
  element,
  functionsModule,
  idToken,
  putFile,
  putSceneObject,
  rtdb,
  rtdbGet,
  rtdbPut,
  unique,
  v2,
} from './helpers.mjs'

const access = await functionsModule('project-access')
const { slideNotes } = await functionsModule('slide-notes')
const { renameBoardV2 } = await v2('rename')
const format = await v2('format')

const NOW = '2026-11-27T00:00:00.000Z'
const call = (fn, uid, data, email) =>
  fn.run({
    auth: { uid, token: { name: 'Test User', ...(email ? { email, email_verified: true } : {}) } },
    data,
    rawRequest: {},
  })
const rejectsWith = (code) => (error) => {
  assert.equal(error.code, code, error.stack)
  return true
}
const ok = (result, message) =>
  assert.ok(
    result.status === 200,
    `${message}: expected 200, got ${result.status} ${JSON.stringify(result.body ?? '')}`,
  )
const denied = (result, message) =>
  assert.ok(
    [401, 403].includes(result.status),
    `${message}: expected denial, got ${result.status} ${JSON.stringify(result.body ?? '')}`,
  )
const email = (label) => `${unique(label)}@example.com`.toLowerCase()
const user = (label, mail) => {
  const uid = unique(label)
  return { uid, email: mail, token: idToken(uid, mail ? { email: mail } : {}) }
}
const sceneBytes = () => format.encodeSceneObject(format.createSceneObject({ elements: [element('upload')] }))
const scenePath = (boardId, revision) => `boards/${boardId}/scenes/${revision}-${randomUUID()}.json.gz`

/** An owner's project and active board, published by the real board-metadata trigger. */
async function ownerBoard(ownerId = unique('owner'), projectId = unique('project')) {
  const boardId = unique('board')
  await db
    .doc(`users/${ownerId}/projects/${projectId}`)
    .set({ id: projectId, ownerId, name: 'Project', createdAt: NOW, updatedAt: NOW })
  await db
    .doc(`users/${ownerId}/projects/${projectId}/boards/${boardId}`)
    .set({ id: boardId, projectId, name: 'Board', active: true, createdAt: NOW, updatedAt: NOW })
  await access.publishProjectBoard.run({ params: { ownerId, projectId, boardId } })
  const file = await putFile(boardId, unique('img'))
  const scene = (await putSceneObject(boardId, 1, { elements: [element('A')] })).path
  return { ownerId, projectId, boardId, file, scene, owner: { uid: ownerId, token: idToken(ownerId) } }
}

/** Storage as seen by `who` right now: read (file + scene object) and upload (file + scene object). */
async function storageAccessOf(board, who) {
  const read = [
    (await clientDownload(board.file, who.token)).status,
    (await clientDownload(board.scene, who.token)).status,
  ]
  const upload = [
    (await clientUpload(`boards/${board.boardId}/files/${unique('f')}`, who.token, [1, 2, 3], 'image/png')).status,
    (await clientUpload(scenePath(board.boardId, 7), who.token, sceneBytes(), 'application/gzip')).status,
  ]
  const verdict = (statuses, what) => {
    assert.ok(statuses.every((s) => s === 200) || statuses.every((s) => s === 403), `${what} disagrees: ${statuses}`)
    return statuses[0] === 200
  }
  return { read: verdict(read, 'read'), edit: verdict(upload, 'upload') }
}
async function expectStorage(board, who, expected, label) {
  assert.deepEqual(await storageAccessOf(board, who), expected, label)
}
const NONE = { read: false, edit: false }
const READ = { read: true, edit: false }
const EDIT = { read: true, edit: true }
const storageDoc = async (boardId) => (await db.doc(`storageAccess/${boardId}`).get()).data()

void describe('(a) project squatting', () => {
  void test('an attacker who claims a victim project id gets no access, cannot block the victim, and cannot share the id', async () => {
    const victim = await ownerBoard()
    const { boardId, projectId, ownerId } = victim
    const headPath = format.sceneHeadPath(boardId)
    const headFor = (revision, objectPath) => ({
      formatVersion: 3,
      ownerId,
      projectId,
      revision,
      objectPath,
      sha256: 'a'.repeat(64),
      sizeBytes: 100,
      elementCount: 1,
      updatedAt: null,
      updatedBy: ownerId,
      reason: 'edit',
      label: null,
    })
    // The victim's board has a head and its storageAccess is owner-only.
    const first = scenePath(boardId, 1)
    ok(await clientUpload(first, victim.owner.token, sceneBytes(), 'application/gzip'), 'victim uploads')
    ok(await clientWrite(headPath, victim.owner.token, headFor(1, first), { exists: false }), 'victim creates the head')

    // 1. The attacker claims the id in their own namespace (allowed: ids are client-chosen) ...
    const attacker = user('attacker', email('attacker'))
    ok(
      await clientWrite(
        `users/${attacker.uid}/projects/${projectId}`,
        attacker.token,
        { id: projectId, ownerId: attacker.uid, name: 'Mine', createdAt: NOW },
        { exists: false, serverTime: [] },
      ),
      'attacker creates a private project with the victim project id',
    )
    // ... but manageProject refuses to create the global policy for an id the victim's boards use.
    const linkEditorPolicy = {
      generalAccess: 'anyone_with_link',
      generalRole: 'editor',
      collaborators: { [attacker.email]: { role: 'editor' } },
    }
    await assert.rejects(
      call(
        access.manageProject,
        attacker.uid,
        { projectId, action: 'share', policy: linkEditorPolicy },
        attacker.email,
      ),
      rejectsWith('permission-denied'),
    )
    await assert.rejects(
      call(access.manageProject, attacker.uid, { projectId, action: 'delete' }, attacker.email),
      rejectsWith('permission-denied'),
      'nor tombstone it',
    )
    assert.equal((await db.doc(`projectShares/${projectId}`).get()).exists, false, 'no squatter policy was created')
    // Sanity: the same call on an unused id works (the refusal is about the id, not the caller).
    const own = unique('project')
    await db
      .doc(`users/${attacker.uid}/projects/${own}`)
      .set({ id: own, ownerId: attacker.uid, name: 'Own', createdAt: NOW })
    await call(
      access.manageProject,
      attacker.uid,
      { projectId: own, action: 'share', policy: linkEditorPolicy },
      attacker.email,
    )
    assert.equal((await db.doc(`projectShares/${own}`).get()).data().ownerId, attacker.uid)

    // 2. A squatter policy that exists anyway (created before the fix): link editor + invited
    //    attacker, mirrored to RTDB and propagated to storageAccess by the real trigger.
    await db.doc(`projectShares/${projectId}`).set({
      projectId,
      ownerId: attacker.uid,
      name: 'Mine',
      generalAccess: 'anyone_with_link',
      generalRole: 'editor',
      invitedEmails: [attacker.email],
      collaborators: { [attacker.email]: { email: attacker.email, role: 'editor' } },
      accessRevision: 1,
      pending: false,
    })
    await access.mirrorProjectAccess.run({ params: { projectId } })
    const linkVisitor = user('link_visitor')
    const stored = await storageDoc(boardId)
    assert.deepEqual(
      [stored.ownerId, stored.live, stored.publicRead, stored.publicWrite, stored.readerEmails, stored.editorEmails],
      [ownerId, true, false, false, [], []],
      'storageAccess ignores the squatter policy',
    )
    for (const [who, label] of [
      [attacker, 'attacker'],
      [linkVisitor, 'link visitor'],
    ]) {
      await expectStorage(victim, who, NONE, `${label}: no Storage access`)
      denied(await clientGet(headPath, who.token), `${label}: head`)
      denied(await clientList(format.sceneVersionsPath(boardId), who.token), `${label}: versions`)
      denied(await clientGet(`boardShareViews/${boardId}`, who.token), `${label}: share view`)
      denied(await rtdbGet(`rooms/${boardId}/sessions`, who.token), `${label}: RTDB room read`)
      denied(
        await rtdbPut(`rooms/${boardId}/sessions/${unique('s')}`, who.token, {
          uid: who.uid,
          joinedAt: { '.sv': 'timestamp' },
        }),
        `${label}: RTDB join`,
      )
      await assert.rejects(
        call(slideNotes, who.uid, { operation: 'list', boardId }, who.email),
        rejectsWith('permission-denied'),
        `${label}: notes`,
      )
      await assert.rejects(
        call(renameBoardV2, who.uid, { boardId, name: 'Owned' }, who.email),
        rejectsWith('permission-denied'),
        `${label}: rename`,
      )
    }
    denied(
      await clientWrite(
        headPath,
        attacker.token,
        { ...headFor(2, scenePath(boardId, 2)), updatedBy: attacker.uid },
        { exists: true },
      ),
      'attacker cannot write the head',
    )

    // 3. Nor can a squatter tombstone (deleted, pending) block the victim.
    await db.doc(`projectShares/${projectId}`).update({ deletedAt: NOW, pending: true })
    await access.mirrorProjectAccess.run({ params: { projectId } })
    assert.equal((await storageDoc(boardId)).live, true, 'storageAccess stays live')
    const owner = victim.owner
    await expectStorage(victim, owner, EDIT, 'victim keeps Storage read and upload')
    ok(await clientGet(headPath, owner.token), 'victim reads the head')
    const second = scenePath(boardId, 2)
    ok(await clientUpload(second, owner.token, sceneBytes(), 'application/gzip'), 'victim uploads revision 2')
    ok(await clientWrite(headPath, owner.token, headFor(2, second), { exists: true }), 'victim advances the head')
    ok(
      await clientGet(`users/${ownerId}/projects/${projectId}/boards/${boardId}`, owner.token),
      'victim reads board metadata',
    )
    ok(
      await clientWrite(
        `users/${ownerId}/projects/${projectId}/boards/${unique('board')}`,
        owner.token,
        { projectId, name: 'New', active: true, createdAt: NOW },
        { exists: false, serverTime: [] },
      ),
      'victim adds a board to the project',
    )
    ok(
      await rtdbPut(`rooms/${boardId}/sessions/${unique('s')}`, owner.token, {
        uid: ownerId,
        joinedAt: { '.sv': 'timestamp' },
      }),
      'victim joins the room',
    )
    const saved = await call(slideNotes, ownerId, {
      operation: 'write',
      boardId,
      slideId: 's1',
      text: 'mine',
      revision: 0,
      mutationId: unique('m'),
    })
    assert.equal(saved.conflict, false, 'victim writes notes')
    assert.deepEqual(
      await call(renameBoardV2, ownerId, { boardId, name: 'Still mine' }),
      { name: 'Still mine' },
      'victim renames',
    )
    await rtdb.ref(`rooms/${boardId}`).remove()
  })
})

void describe('(b) storageAccess lifecycle through the sharing callables', () => {
  const shareBoard = (board, policy, extra = {}) =>
    call(access.manageBoardAccess, board.ownerId, {
      boardId: board.boardId,
      projectId: board.projectId,
      action: 'share',
      policy,
      ...extra,
    })

  void test('link sharing on/off and invited editors/viewers take effect when the callable returns', async () => {
    const board = await ownerBoard()
    const linkUser = user('link_user')
    const editor = user('editor', email('editor'))
    const viewer = user('viewer', email('viewer'))
    const unverified = {
      ...editor,
      token: idToken(unique('unverified'), { email: editor.email, emailVerified: false }),
    }
    await expectStorage(board, board.owner, EDIT, 'owner of a new private board')
    await expectStorage(board, linkUser, NONE, 'stranger on a private board')

    await shareBoard(board, { generalAccess: 'anyone_with_link', generalRole: 'viewer' })
    await expectStorage(board, linkUser, READ, 'link viewer')
    await shareBoard(board, { generalAccess: 'anyone_with_link', generalRole: 'editor' })
    await expectStorage(board, linkUser, EDIT, 'link editor')
    await shareBoard(board, { generalAccess: 'restricted', generalRole: 'viewer' })
    await expectStorage(board, linkUser, NONE, 'link sharing off')

    await shareBoard(board, {
      collaborators: { [editor.email]: { role: 'editor' }, [viewer.email]: { role: 'viewer' } },
    })
    await expectStorage(board, editor, EDIT, 'invited editor')
    await expectStorage(board, viewer, READ, 'invited viewer')
    await expectStorage(board, unverified, NONE, 'same email, unverified')
    await shareBoard(board, { collaborators: { [viewer.email]: { role: 'viewer' } } })
    await expectStorage(board, editor, NONE, 'removed editor')
    await expectStorage(board, viewer, READ, 'remaining viewer')
    await expectStorage(board, board.owner, EDIT, 'owner throughout')
  })

  void test('project sharing is inherited, can be switched off per board, and project delete closes every board', async () => {
    const board = await ownerBoard()
    const sibling = await ownerBoard(board.ownerId, board.projectId)
    const projectEditor = user('project_editor', email('project_editor'))
    const boardViewer = user('board_viewer', email('board_viewer'))
    const shareProject = (collaborators) =>
      call(access.manageProject, board.ownerId, {
        projectId: board.projectId,
        action: 'share',
        policy: { collaborators },
      })

    await shareProject({ [projectEditor.email]: { role: 'editor' } })
    await expectStorage(board, projectEditor, EDIT, 'project editor inherits the board')
    await expectStorage(sibling, projectEditor, EDIT, 'and every other board of the project')

    await shareBoard(board, { collaborators: { [boardViewer.email]: { role: 'viewer' } }, inheritProjectAccess: false })
    await expectStorage(board, projectEditor, NONE, 'inheritance off for this board')
    await expectStorage(board, boardViewer, READ, 'board invitee')
    await expectStorage(sibling, projectEditor, EDIT, 'sibling still inherits')
    await call(access.manageBoardAccess, board.ownerId, {
      boardId: board.boardId,
      projectId: board.projectId,
      action: 'inherit',
    })
    await expectStorage(board, projectEditor, EDIT, 'inheritance back on')

    await shareProject({})
    await expectStorage(board, projectEditor, NONE, 'removed from the project')
    await expectStorage(sibling, projectEditor, NONE, 'removed from every board')
    await expectStorage(board, boardViewer, READ, 'board invitee unaffected')

    await shareProject({ [projectEditor.email]: { role: 'viewer' } })
    await call(access.manageProject, board.ownerId, { projectId: board.projectId, action: 'delete' })
    for (const [who, label] of [
      [board.owner, 'owner'],
      [projectEditor, 'project viewer'],
      [boardViewer, 'board invitee'],
    ]) {
      await expectStorage(board, who, NONE, `deleted project: ${label}`)
      await expectStorage(sibling, who, NONE, `deleted project, sibling: ${label}`)
    }
    assert.equal((await storageDoc(board.boardId)).live, false)
  })

  void test('board delete closes Storage to the owner and every reader', async () => {
    const board = await ownerBoard()
    const viewer = user('viewer', email('viewer'))
    const linkUser = user('link_user')
    await shareBoard(board, {
      generalAccess: 'anyone_with_link',
      generalRole: 'viewer',
      collaborators: { [viewer.email]: { role: 'editor' } },
    })
    await expectStorage(board, viewer, EDIT, 'invited editor before delete')
    await expectStorage(board, linkUser, READ, 'link viewer before delete')
    await call(access.manageBoardAccess, board.ownerId, {
      boardId: board.boardId,
      projectId: board.projectId,
      action: 'delete',
    })
    await expectStorage(board, board.owner, NONE, 'owner after delete')
    await expectStorage(board, viewer, NONE, 'invited editor after delete')
    await expectStorage(board, linkUser, NONE, 'link viewer after delete')
    // The private-board trigger that follows (active: false) keeps it closed.
    await access.publishProjectBoard.run({
      params: { ownerId: board.ownerId, projectId: board.projectId, boardId: board.boardId },
    })
    assert.equal((await storageDoc(board.boardId)).live, false)
  })
})

void describe('(c) storageAccess is server-only', () => {
  void test('no client can read, list or write it, not even the owner or an invited editor', async () => {
    const board = await ownerBoard()
    const editor = user('editor', email('editor'))
    await call(access.manageBoardAccess, board.ownerId, {
      boardId: board.boardId,
      projectId: board.projectId,
      action: 'share',
      policy: {
        generalAccess: 'anyone_with_link',
        generalRole: 'viewer',
        collaborators: { [editor.email]: { role: 'editor' } },
      },
    })
    assert.deepEqual(
      (await storageDoc(board.boardId)).editorEmails,
      [editor.email],
      'the document holds invitee emails',
    )
    const path = `storageAccess/${board.boardId}`
    const forged = {
      ownerId: editor.uid,
      projectId: board.projectId,
      live: true,
      shared: true,
      publicRead: true,
      publicWrite: true,
      readerEmails: [],
      editorEmails: [],
    }
    for (const [who, label] of [
      [board.owner, 'owner'],
      [editor, 'invited editor'],
      [user('stranger'), 'stranger'],
    ]) {
      denied(await clientGet(path, who.token), `${label} get`)
      denied(await clientList('storageAccess', who.token), `${label} list`)
      denied(await clientWrite(path, who.token, forged, { exists: true, serverTime: [] }), `${label} overwrite`)
      denied(
        await clientWrite(
          `storageAccess/${unique('board')}`,
          who.token,
          { ...forged, ownerId: who.uid },
          { exists: false, serverTime: [] },
        ),
        `${label} create`,
      )
    }
    denied(await clientGet(path, undefined), 'unauthenticated get')
    assert.equal((await storageDoc(board.boardId)).ownerId, board.ownerId, 'unchanged')
  })
})
