/**
 * migrateBoardToV2: legacy chunked + embedded boards, history, images, version notes, idempotency,
 * authorization. Legacy content is seeded with raw Admin writes (tests/v2-wire/legacy-fixture.mjs).
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { MINUTE, bucket, db, element, objectExists, seedBoard, seedLegacyChunkedBoard, unique, v2 } from './helpers.mjs'

const { migrateBoardToV2, migrateBoard } = await v2('migrate')
const { migrateAllBoardsToV2 } = await v2('migrate-all-admin')
const { indicesInListOrder } = await v2('migrate-common')
const { processHeadWrite } = await v2('checkpoint-trigger')
const { loadVersionNotes, notesVersionPath } = await v2('notes')
const format = await v2('format')

const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const call = (fn, uid, data, email) =>
  fn.run({ auth: { uid, token: email ? { email, email_verified: true } : {} }, data, rawRequest: {} })
const fails = (code) => (error) => {
  assert.equal(error.code, code, error.stack)
  return true
}
const download = async (path) => format.decodeSceneObject(new Uint8Array((await bucket.file(path).download())[0]))
const listScenes = async (boardId) => (await bucket.getFiles({ prefix: format.sceneObjectPrefix(boardId) }))[0].map((file) => file.name)

void describe('migrateBoardToV2', () => {
  void test('chunked legacy board with history, a named version, an image and version notes', async () => {
    const editorEmail = `${unique('ed')}@example.com`.toLowerCase()
    const viewerEmail = `${unique('vw')}@example.com`.toLowerCase()
    const { boardId, ownerId, projectId } = await seedBoard({ members: { [editorEmail]: 'editor', [viewerEmail]: 'viewer' } })
    const imageId = unique('image')
    const imagePath = `users/${ownerId}/boards/${boardId}/assets/${imageId}`
    await bucket.file(imagePath).save(Buffer.from(PIXEL, 'base64'), { contentType: 'image/png', resumable: false })
    const now = Date.now()
    const headScene = {
      elements: [element('A', { version: 4, versionNonce: 12 }), element('B', { version: 1, versionNonce: 3 })],
      appState: { viewBackgroundColor: '#abcdef', zoom: { value: 2 }, scrollX: 40 },
      files: {},
      deletionLedger: [],
    }
    await seedLegacyChunkedBoard({
      ownerId,
      projectId,
      boardId,
      revisions: [
        {
          scene: { elements: [element('A', { version: 3, versionNonce: 11 })], appState: { viewBackgroundColor: '#abcdef' }, files: {} },
          createdAt: new Date(now - 60 * MINUTE),
        },
        {
          scene: {
            elements: [element('A', { version: 3, versionNonce: 11 }), element('IMG', { type: 'image', fileId: imageId, version: 1, versionNonce: 2 })],
            appState: { viewBackgroundColor: '#abcdef' },
            files: { [imageId]: { id: imageId, mimeType: 'image/png', storagePath: imagePath, created: 1, dataURL: '' } },
          },
          createdAt: new Date(now - 40 * MINUTE),
          named: 'With image',
          notes: { 'slide-1': 'note of its time', 'slide-empty': '' },
        },
        { scene: headScene },
      ],
    })

    await assert.rejects(call(migrateBoardToV2, unique('stranger'), { boardId }), fails('permission-denied'))
    assert.equal((await db.doc(format.sceneHeadPath(boardId)).get()).exists, false, 'denied calls write nothing')

    // Viewers may migrate too (notes-parity.test.mjs); this test migrates as the editor.
    const result = await call(migrateBoardToV2, unique('editor'), { boardId }, editorEmail)
    assert.equal(result.migrated, true)
    assert.equal(result.source, 'chunked')
    assert.equal(result.versionsMigrated, 2, JSON.stringify(result))
    assert.equal(result.versionsFailed, 0)
    assert.deepEqual(result.droppedFields, ['deletionLedger'])

    const head = (await db.doc(format.sceneHeadPath(boardId)).get()).data()
    assert.equal(head.formatVersion, 3, 'head format 3: readers apply deltas (delta saves §4.11)')
    assert.equal(head.reason, 'migrate')
    assert.equal(head.ownerId, ownerId)
    assert.equal(head.projectId, projectId)
    assert.equal(head.revision, 3, 'versions take revisions below the head')
    assert.ok(format.isSceneObjectPathFor(boardId, head.objectPath))
    const scene = await download(head.objectPath)
    assert.equal(scene.formatVersion, 2, 'the base object stays scene format 2')
    assert.deepEqual(scene.elements, headScene.elements, 'round-trip element equality')
    assert.deepEqual(scene.appState, format.pickPersistedAppState(headScene.appState))
    assert.equal(head.elementCount, headScene.elements.length)
    assert.equal(head.sha256, format.sha256Hex(new Uint8Array((await bucket.file(head.objectPath).download())[0])))

    const versions = (await db.collection(format.sceneVersionsPath(boardId)).get()).docs.map((doc) => doc.data())
    assert.deepEqual(versions.map((version) => version.revision).sort(), [1, 2])
    for (const version of versions) {
      assert.equal(version.keptBecause, 'migrated')
      const versionScene = await download(version.objectPath)
      assert.deepEqual(version.fileIds, versionScene.fileIds)
    }
    const automatic = versions.find((version) => version.revision === 1)
    assert.equal(automatic.reason, 'edit')
    assert.ok(automatic.expiresAt.toMillis() > Date.now())
    const named = versions.find((version) => version.revision === 2)
    assert.deepEqual([named.reason, named.label, named.expiresAt], ['named', 'With image', null], 'named versions never expire')
    assert.deepEqual(named.fileIds, [imageId], 'the legacy revision with the image became a v2 version')
    const imageScene = await download(named.objectPath)
    assert.deepEqual(imageScene.files[imageId], { id: imageId, mimeType: 'image/png', created: 1 }, 'metadata only')
    assert.ok(await objectExists(format.fileObjectPath(boardId, imageId)), 'image bytes copied to boards/{id}/files')
    assert.ok(result.files.copied.includes(imageId))

    // Version notes are copied (not linked), so purging the legacy snapshots loses nothing.
    const notesRoot = (await db.doc(notesVersionPath(boardId, '2')).get()).data()
    assert.equal(notesRoot.pageCount, 1)
    assert.equal('legacyNotesRevisionId' in notesRoot, false)
    assert.deepEqual(await loadVersionNotes(boardId, '2'), { 'slide-1': 'note of its time' })
    assert.deepEqual(await loadVersionNotes(boardId, '1'), {}, 'a version without a legacy snapshot has no notes')

    // Idempotent; legacy data untouched.
    const legacyHead = (await db.doc(`boardScenes/${boardId}`).get()).data()
    const again = await call(migrateBoardToV2, ownerId, { boardId })
    assert.equal(again.migrated, false)
    assert.equal(again.head.objectPath, head.objectPath)
    assert.deepEqual((await db.doc(`boardScenes/${boardId}`).get()).data(), legacyHead)

    // The first v2 save after migration keeps the migration baseline.
    const next = { ...head, revision: head.revision + 1, objectPath: format.sceneObjectPath(boardId, head.revision + 1, '11111111-aaaa'), reason: 'edit' }
    const outcome = await processHeadWrite(boardId, head, next)
    assert.equal(outcome.keptBecause, 'migrated')
  })

  void test('a corrupt legacy head revision fails the migration and writes nothing', async () => {
    const { boardId, ownerId, projectId } = await seedBoard()
    await seedLegacyChunkedBoard({ ownerId, projectId, boardId, revisions: [{ scene: { elements: [element('A')], appState: {}, files: {} } }] })
    const head = (await db.doc(`boardScenes/${boardId}`).get()).data()
    await db.doc(`boardScenes/${boardId}/revisions/${head.headRevisionId}`).update({ candidateDigest: '0'.repeat(64) })
    await assert.rejects(migrateBoard(boardId, { actor: { uid: ownerId } }), fails('failed-precondition'))
    assert.equal((await db.doc(format.sceneHeadPath(boardId)).get()).exists, false)
    assert.deepEqual(await listScenes(boardId), [])
  })

  void test('embedded-only board: data URL image, normalized versions, concurrent calls', async () => {
    const board = await seedBoard()
    const { boardId, ownerId, projectId } = board
    const fileId = unique('embedded')
    await db.doc(`users/${ownerId}/projects/${projectId}/boards/${boardId}`).update({
      scene: {
        elements: [element('E1'), { id: 'E2', type: 'ellipse', x: 0, y: 0, width: 1, height: 1 }, element('IMG', { type: 'image', fileId })],
        appState: { theme: 'dark', selectedElementIds: { E1: true } },
        files: { [fileId]: { id: fileId, mimeType: 'image/png', created: 5, dataURL: `data:image/png;base64,${PIXEL}` } },
      },
    })
    const results = await Promise.all([1, 2, 3].map(() => migrateBoard(boardId, { actor: { uid: ownerId } })))
    assert.equal(results.filter((result) => result.migrated).length, 1, 'exactly one migration wins')
    assert.equal(new Set(results.map((result) => result.head.objectPath)).size, 1, 'everyone gets the winning head')
    const head = (await db.doc(format.sceneHeadPath(boardId)).get()).data()
    assert.equal(head.revision, 1, 'no history -> revision 1 (ADR 008 §3)')
    assert.deepEqual(await listScenes(boardId), [head.objectPath], 'losing uploads are removed')
    const scene = await download(head.objectPath)
    assert.deepEqual(scene.elements.map((item) => item.id), ['E1', 'E2', 'IMG'])
    assert.deepEqual(scene.elements[1].version, 1, 'missing version normalized')
    assert.deepEqual(scene.appState, { theme: 'dark' }, 'persisted appState subset only')
    assert.deepEqual(scene.fileIds, [fileId])
    assert.equal('dataURL' in scene.files[fileId], false)
    const [bytes] = await bucket.file(format.fileObjectPath(boardId, fileId)).download()
    assert.equal(bytes.toString('base64'), PIXEL)
    assert.equal((await db.collection(format.sceneVersionsPath(boardId)).get()).size, 0)
  })

  void test('embedded scenes on the share and the private board merge by LWW', async () => {
    const { boardId, ownerId, projectId } = await seedBoard()
    await db.doc(`users/${ownerId}/projects/${projectId}/boards/${boardId}`).update({
      scene: { elements: [element('A', { version: 2 }), element('P')], appState: { theme: 'dark' }, files: {} },
    })
    await db.doc(`boardShares/${boardId}`).update({
      scene: { elements: [element('A', { version: 3, x: 99 }), element('S')], appState: { viewBackgroundColor: '#111111' }, files: {} },
    })
    const result = await migrateBoard(boardId, { actor: { uid: ownerId } })
    assert.equal(result.source, 'embedded')
    const scene = await download(result.head.objectPath)
    assert.deepEqual(scene.elements.map((item) => [item.id, item.version]), [['A', 3], ['P', 1], ['S', 1]])
    assert.equal(scene.elements[0].x, 99)
    assert.deepEqual(scene.appState, { theme: 'dark', viewBackgroundColor: '#111111' })
  })

  void test('embedded line and arrow points are unwrapped as v1 read them (verify-boards, dev)', async () => {
    const { boardId, ownerId, projectId } = await seedBoard()
    const wrap = (point) => ({ _agenticWhiteboardNestedArray: point })
    await db.doc(`users/${ownerId}/projects/${projectId}/boards/${boardId}`).update({
      scene: { elements: [element('L', { type: 'line', points: [wrap([0, 0]), wrap([10, 5])] })], appState: {}, files: {} },
    })
    await db.doc(`boardShares/${boardId}`).update({
      scene: { elements: [element('R', { type: 'arrow', points: [wrap([0, 0]), wrap([3, 4])] })], appState: {}, files: {} },
    })
    const result = await migrateBoard(boardId, { actor: { uid: ownerId } })
    const scene = await download(result.head.objectPath)
    const byId = Object.fromEntries(scene.elements.map((item) => [item.id, item]))
    assert.deepEqual(byId.L.points, [[0, 0], [10, 5]])
    assert.deepEqual(byId.R.points, [[0, 0], [3, 4]])
  })

  void test('a v1 list out of index order keeps its drawing order (verify-boards, dev)', async () => {
    const { boardId, ownerId, projectId } = await seedBoard()
    const indices = ['a0', 'a2', 'a1', 'a1', 'a3', 'bad index', 'a4']
    const ids = indices.map((_, position) => `E${position}`)
    await db.doc(`users/${ownerId}/projects/${projectId}/boards/${boardId}`).update({
      scene: { elements: ids.map((id, position) => element(id, { index: indices[position] })), appState: {}, files: {} },
    })
    const result = await migrateBoard(boardId, { actor: { uid: ownerId } })
    const scene = await download(result.head.objectPath)
    const keys = scene.elements.map((item) => item.index)
    assert.deepEqual(scene.elements.map((item) => item.id), ids, 'list order kept')
    assert.ok(keys.every((key, position) => typeof key === 'string' && (position === 0 || keys[position - 1] < key)), `indices follow the list: ${keys}`)
    assert.equal(keys[0], 'a0', 'a key already in order stays')
    assert.equal(keys[4], 'a3', 'a key already in order stays')
    assert.equal(keys[6], 'a4', 'a key already in order stays')
  })

  void test('indicesInListOrder leaves a list the client draws in list order untouched', () => {
    const list = [element('A', { index: 'a0' }), element('B', { index: 'a1' }), element('C', { index: 'a2' })]
    assert.equal(indicesInListOrder(list), list)
    const unkeyed = [element('A', { index: 'a1' }), element('B'), element('C', { index: 'a0' })]
    assert.equal(indicesInListOrder(unkeyed), unkeyed, 'the client keeps the list order when an element has no index')
    const reversed = indicesInListOrder([element('A', { index: 'a2' }), element('B', { index: 'a1' }), element('C', { index: 'a0' })])
    const keys = reversed.map((item) => item.index)
    assert.ok(keys[0] < keys[1] && keys[1] < keys[2], keys.join())
    assert.equal(keys.filter((key) => ['a0', 'a1', 'a2'].includes(key)).length, 1, 'only one of the old keys can stay')
  })

  void test('migrate-all finds a board that exists only as a share with a scene (verify-boards, dev)', async () => {
    const { boardId, ownerId, projectId } = await seedBoard()
    await db.doc(`users/${ownerId}/projects/${projectId}/boards/${boardId}`).delete()
    await db.doc(`boardShares/${boardId}`).update({ scene: { elements: [element('S')], appState: {}, files: {} } })
    const without = await migrateAllBoardsToV2({ dryRun: true })
    assert.equal(without.entries.some((entry) => entry.boardId === boardId), false, 'not found without --include-embedded')
    const found = await migrateAllBoardsToV2({ dryRun: true, includeEmbeddedBoards: true })
    assert.deepEqual(found.entries.find((entry) => entry.boardId === boardId), { boardId, status: 'would-migrate' })
    const result = await migrateBoard(boardId, { actor: { uid: ownerId }, skipAuthorization: true })
    assert.deepEqual((await download(result.head.objectPath)).elements.map((item) => item.id), ['S'])
  })

  void test('never copies an image from another board or an arbitrary path', async () => {
    const victim = await seedBoard()
    const victimFile = unique('secret')
    const victimPath = `users/${victim.ownerId}/boards/${victim.boardId}/assets/${victimFile}`
    await bucket.file(victimPath).save(Buffer.from(PIXEL, 'base64'), { contentType: 'image/png', resumable: false })
    const board = await seedBoard()
    await db.doc(`users/${board.ownerId}/projects/${board.projectId}/boards/${board.boardId}`).update({
      scene: {
        elements: [element('IMG', { type: 'image', fileId: victimFile })],
        appState: {},
        files: { [victimFile]: { id: victimFile, mimeType: 'image/png', storagePath: victimPath } },
      },
    })
    const result = await migrateBoard(board.boardId, { actor: { uid: board.ownerId } })
    assert.deepEqual(result.files.rejected, [victimFile])
    assert.equal(await objectExists(format.fileObjectPath(board.boardId, victimFile)), false)
  })

  void test('rejects invalid ids and unauthenticated calls', async () => {
    await assert.rejects(call(migrateBoardToV2, 'u', { boardId: '../x' }), fails('invalid-argument'))
    await assert.rejects(migrateBoardToV2.run({ data: { boardId: 'abc' }, rawRequest: {} }), fails('unauthenticated'))
  })
})
