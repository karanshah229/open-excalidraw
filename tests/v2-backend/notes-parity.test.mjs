/**
 * v1 parity on v2 boards: speaker notes (migration flattening, writes, version notes for history
 * previews), reader-triggered migration, and editor rename.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { db, element, functionsModule, headDoc, putSceneObject, seedBoard, seedLegacyChunkedBoard, unique, v2 } from './helpers.mjs'

const { migrateBoardToV2 } = await v2('migrate')
const { processHeadWrite } = await v2('checkpoint-trigger')
const { renameBoardV2 } = await v2('rename')
const format = await v2('format')
const { slideNotes } = await functionsModule('slide-notes')

const call = (fn, uid, data, email) =>
  fn.run({ auth: { uid, token: email ? { email, email_verified: true } : {} }, data, rawRequest: {} })
const fails = (code) => (error) => {
  assert.equal(error.code, code, error.stack)
  return true
}
const note = async (boardId, slideId) => (await db.doc(`slideNotes/${boardId}/notes/${slideId}`).get()).data()

async function legacyBoardWithNotes() {
  const editorEmail = `${unique('ed')}@example.com`.toLowerCase()
  const viewerEmail = `${unique('vw')}@example.com`.toLowerCase()
  const board = await seedBoard({ members: { [editorEmail]: 'editor', [viewerEmail]: 'viewer' } })
  const { boardId, ownerId, projectId } = board
  // A chunked legacy board whose authoritative notes live in the legacy head's note snapshot.
  await seedLegacyChunkedBoard({
    ownerId,
    projectId,
    boardId,
    revisions: [{ scene: { elements: [element('A', { version: 2, versionNonce: 5 })], appState: {}, files: {} } }],
    notes: { 'slide-1': 'snapshot text' },
  })
  // What a v1 restore leaves behind: documents that disagree with the authoritative snapshot.
  await db.doc(`slideNotes/${boardId}/notes/slide-1`).set({ text: 'stale document', revision: 1, generation: 1 })
  await db.doc(`slideNotes/${boardId}/notes/slide-gone`).set({ text: 'removed by restore', revision: 3, generation: 1 })
  return { ...board, editorEmail, viewerEmail }
}

void describe('v2 parity: notes, reader migration, rename', () => {
  void test('a viewer migrates a legacy board; migration flattens the legacy note snapshot into the notes documents', async () => {
    const { boardId, ownerId, viewerEmail, editorEmail } = await legacyBoardWithNotes()
    await assert.rejects(call(migrateBoardToV2, unique('stranger'), { boardId }), fails('permission-denied'))
    const result = await call(migrateBoardToV2, unique('viewer'), { boardId }, viewerEmail)
    assert.equal(result.migrated, true, 'readers may migrate (server converts existing content)')
    const head = (await db.doc(format.sceneHeadPath(boardId)).get()).data()
    assert.equal(head.ownerId, ownerId, 'bound to the real owner, not the viewer')
    assert.equal(head.reason, 'migrate')

    const flat = await note(boardId, 'slide-1')
    assert.equal(flat.text, 'snapshot text', 'the snapshot wins over a v1-era document')
    assert.equal(flat.v2, true)
    assert.equal(flat.revision, 1)
    const gone = await note(boardId, 'slide-gone')
    assert.equal(gone.text, '', 'a note the snapshot no longer has is emptied')
    assert.equal(gone.v2, true)

    // Idempotent: a later migrate call never overwrites a v2 note.
    const edited = await call(slideNotes, unique('editor'), { operation: 'write', boardId, slideId: 'slide-1', text: 'v2 text', revision: 1, mutationId: unique('m') }, editorEmail)
    assert.equal(edited.conflict, false)
    const again = await call(migrateBoardToV2, ownerId, { boardId })
    assert.equal(again.migrated, false)
    assert.equal((await note(boardId, 'slide-1')).text, 'v2 text')
  })

  void test('notes on a migrated board: revision-checked, idempotent writes; legacy head untouched; list and read agree', async () => {
    const { boardId, ownerId, editorEmail, viewerEmail } = await legacyBoardWithNotes()
    await call(migrateBoardToV2, ownerId, { boardId })
    const legacyBefore = (await db.doc(`boardScenes/${boardId}`).get()).data()
    const editor = unique('editor')
    const read = await call(slideNotes, editor, { operation: 'read', boardId, slideId: 'slide-1' }, editorEmail)
    assert.equal(read.text, 'snapshot text')
    const mutationId = unique('m')
    const write = { operation: 'write', boardId, slideId: 'slide-1', text: 'after migration', revision: read.revision, mutationId }
    const saved = await call(slideNotes, editor, write, editorEmail)
    assert.deepEqual([saved.text, saved.revision, saved.conflict], ['after migration', read.revision + 1, false])
    assert.deepEqual(await call(slideNotes, editor, write, editorEmail), saved, 'a retried write returns its receipt')
    assert.equal((await call(slideNotes, editor, { ...write, mutationId: unique('m'), text: 'stale base' }, editorEmail)).conflict, true)
    const legacyAfter = (await db.doc(`boardScenes/${boardId}`).get()).data()
    assert.equal(legacyAfter.notesRevisionId, legacyBefore.notesRevisionId, 'legacy documents untouched')
    assert.deepEqual(legacyAfter, legacyBefore)
    const receipt = (await db.doc(`slideNotes/${boardId}/receipts/${mutationId}`).get()).data()
    assert.ok(receipt?.expiresAt, 'the write receipt lives under slideNotes/{id}/receipts and expires')
    await call(slideNotes, editor, { operation: 'write', boardId, slideId: 'slide-2', text: 'second', revision: 0, mutationId: unique('m') }, editorEmail)
    const listed = await call(slideNotes, editor, { operation: 'list', boardId }, editorEmail)
    assert.deepEqual(listed.notes, { 'slide-1': 'after migration', 'slide-2': 'second' })
    await assert.rejects(call(slideNotes, unique('viewer'), { operation: 'write', ...write, mutationId: unique('m') }, viewerEmail), fails('permission-denied'))
  })

  void test('v2 versions keep the notes of their time', async () => {
    const editorEmail = `${unique('ed')}@example.com`.toLowerCase()
    const { boardId, ownerId, projectId } = await seedBoard({ members: { [editorEmail]: 'editor' } })
    const editor = unique('editor')
    const t0 = Date.now() - 60 * 60_000
    const object1 = await putSceneObject(boardId, 1, { elements: [element('A')], appState: {}, files: {} })
    const head1 = headDoc({ ownerId, projectId, revision: 1, object: object1, updatedAtMs: t0 })
    await db.doc(format.sceneHeadPath(boardId)).set(head1)
    await call(slideNotes, editor, { operation: 'write', boardId, slideId: 's', text: 'version one notes', revision: 0, mutationId: unique('m') }, editorEmail)
    const object2 = await putSceneObject(boardId, 2, { elements: [element('A', { version: 2 })], appState: {}, files: {} })
    const head2 = headDoc({ ownerId, projectId, revision: 2, object: object2, updatedAtMs: Date.now() })
    await db.doc(format.sceneHeadPath(boardId)).set(head2)
    const outcome = await processHeadWrite(boardId, head1, head2)
    assert.equal(outcome.previous, 'kept')
    await call(slideNotes, editor, { operation: 'write', boardId, slideId: 's', text: 'newer notes', revision: 1, mutationId: unique('m') }, editorEmail)
    const version = await call(slideNotes, editor, { operation: 'version', boardId, versionId: '1' }, editorEmail)
    assert.deepEqual(version.notes, { s: 'version one notes' }, 'the version shows the notes it was kept with')
    const current = await call(slideNotes, editor, { operation: 'list', boardId }, editorEmail)
    assert.deepEqual(current.notes, { s: 'newer notes' })
    const missing = await call(slideNotes, editor, { operation: 'version', boardId, versionId: '99' }, editorEmail)
    assert.deepEqual(missing.notes, {})
  })

  void test('renameBoardV2: editors rename (metadata + share policy) like v1; viewers and strangers cannot', async () => {
    const editorEmail = `${unique('ed')}@example.com`.toLowerCase()
    const viewerEmail = `${unique('vw')}@example.com`.toLowerCase()
    const { boardId, ownerId, projectId } = await seedBoard({ members: { [editorEmail]: 'editor', [viewerEmail]: 'viewer' } })
    await assert.rejects(call(renameBoardV2, unique('editor'), { boardId, name: 'Early' }, editorEmail), fails('failed-precondition'))
    const object = await putSceneObject(boardId, 1, { elements: [element('A')], appState: {}, files: {} })
    await db.doc(format.sceneHeadPath(boardId)).set(headDoc({ ownerId, projectId, revision: 1, object, updatedAtMs: Date.now() }))
    await assert.rejects(call(renameBoardV2, unique('viewer'), { boardId, name: 'Nope' }, viewerEmail), fails('permission-denied'))
    await assert.rejects(call(renameBoardV2, unique('stranger'), { boardId, name: 'Nope' }), fails('permission-denied'))
    await assert.rejects(call(renameBoardV2, unique('editor'), { boardId, name: '   ' }, editorEmail), fails('invalid-argument'))
    assert.deepEqual(await call(renameBoardV2, unique('editor'), { boardId, name: 'Renamed by editor' }, editorEmail), { name: 'Renamed by editor' })
    assert.equal((await db.doc(`users/${ownerId}/projects/${projectId}/boards/${boardId}`).get()).data().name, 'Renamed by editor')
    assert.equal((await db.doc(`boardShares/${boardId}`).get()).data().boardName, 'Renamed by editor')
  })
})
