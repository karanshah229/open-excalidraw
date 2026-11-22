/** migrateBoardToV2: legacy chunked + embedded boards, history, images, idempotency, authorization. */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { bucket, db, element, objectExists, seedBoard, unique, v2, legacy } from './helpers.mjs'

const { migrateBoardToV2, migrateBoard } = await v2('migrate')
const { processHeadWrite } = await v2('checkpoint-trigger')
const format = await v2('format')
const { ensureScene, checkpointScene, loadSceneRevision } = await legacy('board-scenes')
const { boardAsset } = await legacy('board-assets')

const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const call = (fn, uid, data, email) =>
  fn.run({ auth: { uid, token: email ? { email, email_verified: true } : {} }, data, rawRequest: {} })
const fails = (code) => (error) => {
  assert.equal(error.code, code, error.stack)
  return true
}
const download = async (path) => format.decodeSceneObject(new Uint8Array((await bucket.file(path).download())[0]))
const listScenes = async (boardId) => (await bucket.getFiles({ prefix: format.sceneObjectPrefix(boardId) }))[0].map((file) => file.name)

describe('migrateBoardToV2', () => {
  test('chunked legacy board with history and an image', async () => {
    const editorEmail = `${unique('ed')}@example.com`.toLowerCase()
    const viewerEmail = `${unique('vw')}@example.com`.toLowerCase()
    const board = await seedBoard({ members: { [editorEmail]: 'editor', [viewerEmail]: 'viewer' } })
    const { boardId, ownerId, projectId } = board
    const owner = { uid: ownerId }
    await db.doc(`users/${ownerId}/projects/${projectId}/boards/${boardId}`).update({
      scene: {
        elements: [element('A', { version: 3, versionNonce: 11 })],
        appState: { viewBackgroundColor: '#abcdef', zoom: { value: 2 }, scrollX: 40 },
        files: {},
      },
    })
    await ensureScene(boardId, owner)
    let legacyHead = (await db.doc(`boardScenes/${boardId}`).get()).data()
    assert.equal(legacyHead.historyProtocolVersion, 1, 'seeded a real legacy history board')

    const imageId = unique('image')
    const imagePath = `users/${ownerId}/boards/${boardId}/assets/${imageId}`
    await call(boardAsset, ownerId, {
      operation: 'upload',
      storagePath: imagePath,
      projectId,
      generation: legacyHead.generation,
      expectedFence: legacyHead.restoreFence,
      mimeType: 'image/png',
      dataURL: `data:image/png;base64,${PIXEL}`,
    })
    const withImage = {
      elements: [element('A', { version: 3, versionNonce: 11 }), element('IMG', { type: 'image', fileId: imageId, version: 1, versionNonce: 2 })],
      appState: { viewBackgroundColor: '#abcdef' },
      files: { [imageId]: { id: imageId, mimeType: 'image/png', storagePath: imagePath, created: 1, dataURL: '' } },
    }
    await checkpointScene(boardId, withImage, legacyHead, owner)
    legacyHead = (await db.doc(`boardScenes/${boardId}`).get()).data()
    await checkpointScene(
      boardId,
      { elements: [element('A', { version: 4, versionNonce: 12 }), element('B', { version: 1, versionNonce: 3 })], appState: { viewBackgroundColor: '#abcdef' }, files: {} },
      legacyHead,
      owner,
    )
    legacyHead = (await db.doc(`boardScenes/${boardId}`).get()).data()
    const legacyScene = (await loadSceneRevision(boardId, legacyHead)).scene

    await assert.rejects(call(migrateBoardToV2, unique('stranger'), { boardId }), fails('permission-denied'))
    await assert.rejects(call(migrateBoardToV2, unique('viewer'), { boardId }, viewerEmail), fails('permission-denied'))
    assert.equal((await db.doc(format.sceneHeadPath(boardId)).get()).exists, false, 'denied calls write nothing')

    const result = await call(migrateBoardToV2, unique('editor'), { boardId }, editorEmail)
    assert.equal(result.migrated, true)
    assert.equal(result.source, 'chunked')
    assert.ok(result.versionsMigrated >= 1, JSON.stringify(result))
    assert.equal(result.versionsFailed, 0)
    assert.ok(result.droppedFields.every((field) => !['elements', 'appState', 'files'].includes(field)))

    const head = (await db.doc(format.sceneHeadPath(boardId)).get()).data()
    assert.equal(head.formatVersion, 2)
    assert.equal(head.reason, 'migrate')
    assert.equal(head.ownerId, ownerId)
    assert.equal(head.projectId, projectId)
    assert.equal(head.revision, result.versionsMigrated + 1, 'versions take revisions below the head')
    assert.ok(format.isSceneObjectPathFor(boardId, head.objectPath))
    const scene = await download(head.objectPath)
    assert.deepEqual(scene.elements, legacyScene.elements, 'round-trip element equality')
    assert.deepEqual(scene.appState, format.pickPersistedAppState(legacyScene.appState))
    assert.equal(head.elementCount, legacyScene.elements.length)
    assert.equal(head.sha256, format.sha256Hex(new Uint8Array((await bucket.file(head.objectPath).download())[0])))

    const versions = (await db.collection(format.sceneVersionsPath(boardId)).get()).docs.map((doc) => doc.data())
    assert.equal(versions.length, result.versionsMigrated)
    for (const version of versions) {
      assert.equal(version.keptBecause, 'migrated')
      assert.ok(version.revision < head.revision)
      assert.ok(version.expiresAt.toMillis() > Date.now())
      const versionScene = await download(version.objectPath)
      assert.deepEqual(version.fileIds, versionScene.fileIds)
    }
    const imageVersion = versions.find((version) => version.fileIds.includes(imageId))
    assert.ok(imageVersion, 'the legacy revision with the image became a v2 version')
    const imageScene = await download(imageVersion.objectPath)
    assert.deepEqual(imageScene.files[imageId], { id: imageId, mimeType: 'image/png', created: 1 }, 'metadata only')
    assert.ok(await objectExists(format.fileObjectPath(boardId, imageId)), 'image bytes copied to boards/{id}/files')
    assert.ok(result.files.copied.includes(imageId))

    // Idempotent; legacy data untouched.
    const again = await call(migrateBoardToV2, ownerId, { boardId })
    assert.equal(again.migrated, false)
    assert.equal(again.head.objectPath, head.objectPath)
    assert.equal((await db.doc(`boardScenes/${boardId}`).get()).data().headRevisionId, legacyHead.headRevisionId)

    // The first v2 save after migration keeps the migration baseline.
    const next = { ...head, revision: head.revision + 1, objectPath: format.sceneObjectPath(boardId, head.revision + 1, '11111111-aaaa'), reason: 'edit' }
    const outcome = await processHeadWrite(boardId, head, next)
    assert.equal(outcome.keptBecause, 'migrated')
  })

  test('embedded-only board: data URL image, normalized versions, concurrent calls', async () => {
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

  test('never copies an image from another board or an arbitrary path', async () => {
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

  test('rejects invalid ids and unauthenticated calls', async () => {
    await assert.rejects(call(migrateBoardToV2, 'u', { boardId: '../x' }), fails('invalid-argument'))
    await assert.rejects(migrateBoardToV2.run({ data: { boardId: 'abc' }, rawRequest: {} }), fails('unauthenticated'))
  })
})
