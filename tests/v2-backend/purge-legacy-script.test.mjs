/**
 * scripts/v2/purge-legacy.mjs (emulators only): argument safety, the dry run changes nothing,
 * --apply deletes every kind of v1 data and nothing of v2, and a board without a readable v2 copy
 * keeps its v1 content (and then the shared v1 state stays too).
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { beforeEach, describe, test } from 'node:test'
import { BUCKET, PROJECT, RTDB_NS, bucket, db, element, headDoc, objectExists, putFile, putSceneObject, repoRoot, rtdb, seedBoard, seedLegacyChunkedBoard, unique } from './helpers.mjs'

const script = join(repoRoot, 'scripts', 'v2', 'purge-legacy.mjs')
const { PRODUCTION_PROJECT, legacyAssetBoard, parseArgs } = await import(pathToFileURL(script).href)
const databaseUrl = `https://${RTDB_NS}.firebaseio.com`

function runScript(...args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, '--project', PROJECT, '--database-url', databaseUrl, '--bucket', BUCKET, ...args], { cwd: repoRoot })
    let output = ''
    child.stdout.on('data', (chunk) => (output += chunk))
    child.stderr.on('data', (chunk) => (output += chunk))
    child.on('exit', (code) => resolve({ code, output }))
  })
}

const legacyScene = { elements: [element('A')], appState: {}, files: {} }

/** A board with every kind of v1 data and, unless `head` is false, its v2 copy. */
async function migratedBoard({ head = true } = {}) {
  const board = await seedBoard()
  const { boardId, ownerId, projectId } = board
  await seedLegacyChunkedBoard({ ownerId, projectId, boardId, revisions: [{ scene: legacyScene }] })
  const metadataPath = `users/${ownerId}/projects/${projectId}/boards/${boardId}`
  await db.doc(metadataPath).update({ scene: legacyScene })
  await db.doc(`boardShares/${boardId}`).update({ scene: legacyScene })
  await db.doc(`boardShares/${boardId}/history/h1`).set({ at: 1 })
  const assets = [`boards/${boardId}/assets/old.png`, `users/${ownerId}/boards/${boardId}/assets/old.png`]
  for (const path of assets) await bucket.file(path).save(Buffer.from('old'), { resumable: false })
  const fileId = unique('image')
  await putFile(boardId, fileId)
  await db.doc(`slideNotes/${boardId}/notes/s1`).set({ text: 'keep', v2: true })
  const object = await putSceneObject(boardId, 1, { elements: [element('A')], appState: {}, files: {} })
  if (head) await db.doc(`sceneHeads/${boardId}`).set(headDoc({ ownerId, projectId, revision: 1, object, updatedAtMs: Date.now() }))
  return { ...board, metadataPath, assets, object, filePath: `boards/${boardId}/files/${fileId}` }
}

/** What is left of a board's v1 data. */
async function legacyLeft(board) {
  const scenes = await db.doc(`boardScenes/${board.boardId}`).listCollections()
  const assets = await Promise.all(board.assets.map(objectExists))
  return {
    trees: scenes.length + ((await db.doc(`boardScenes/${board.boardId}`).get()).exists ? 1 : 0),
    history: (await db.collection(`boardShares/${board.boardId}/history`).get()).size,
    scenes: (await Promise.all([board.metadataPath, `boardShares/${board.boardId}`].map((path) => db.doc(path).get()))).filter((doc) => doc.data().scene !== undefined).length,
    assets: assets.filter(Boolean).length,
  }
}
const NONE = { trees: 0, history: 0, scenes: 0, assets: 0 }

describe('purge-legacy script', () => {
  // The script works on the whole project: start from empty emulators (the suite's files run one by one).
  beforeEach(async () => {
    const host = process.env.FIRESTORE_EMULATOR_HOST
    await fetch(`http://${host}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`, { method: 'DELETE' })
    await bucket.deleteFiles({ force: true })
    await rtdb.ref().set({ boards: { old: 1 }, system: { old: 1 }, rooms: { keep: 1 } })
    await db.doc('boardAssetLocations/a').set({ ownerId: 'o' })
    await db.doc('system/boardHistoryRollout').set({ migrationEnabled: true })
    await db.doc('system/v2SceneCleanup').set({ cursor: null })
    await db.doc('adminConfig/complimentaryUsers').set({ emails: [] })
  })

  void test('refuses unsafe arguments and recognises only v1 image paths', () => {
    const url = ['--database-url', `https://${PRODUCTION_PROJECT}.example`]
    assert.throws(() => parseArgs([]), /--project/)
    assert.throws(() => parseArgs(['--project', PRODUCTION_PROJECT, ...url]), /refusing to run against production/)
    assert.throws(() => parseArgs(['--project', 'another-project', ...url]), /belongs to another project/)
    assert.equal(parseArgs(['--project', PROJECT, '--database-url', databaseUrl]).apply, false)
    assert.equal(legacyAssetBoard('boards/b1/assets/x.png'), 'b1')
    assert.equal(legacyAssetBoard('users/u1/boards/b1/assets/x.png'), 'b1')
    for (const path of ['boards/b1/files/x', 'boards/b1/scenes/1-x', 'users/u1/assets/x.png'])
      assert.equal(legacyAssetBoard(path), null)
  })

  void test('dry run changes nothing; --apply deletes all v1 data and no v2 data; a re-run finds nothing', async () => {
    const board = await migratedBoard()
    const before = await legacyLeft(board)
    const dry = await runScript()
    assert.equal(dry.code, 0, dry.output)
    assert.match(dry.output, new RegExp(`would-purge +${board.boardId} trees=2 sceneFields=2 images=2`))
    assert.deepEqual(await legacyLeft(board), before)
    assert.equal((await rtdb.ref('boards').get()).exists(), true)

    const applied = await runScript('--apply')
    assert.equal(applied.code, 0, applied.output)
    assert.deepEqual(await legacyLeft(board), NONE)
    assert.deepEqual(Object.keys((await rtdb.ref().get()).val()).sort(), ['boardAccess', 'rooms'])
    for (const path of ['boardAssetLocations/a', 'system/boardHistoryRollout'])
      assert.equal((await db.doc(path).get()).exists, false, path)
    const kept = [`sceneHeads/${board.boardId}`, `boardShares/${board.boardId}`, board.metadataPath, `slideNotes/${board.boardId}/notes/s1`, 'system/v2SceneCleanup', 'adminConfig/complimentaryUsers']
    for (const path of kept) assert.equal((await db.doc(path).get()).exists, true, path)
    for (const path of [board.object.path, board.filePath]) assert.equal(await objectExists(path), true, path)

    assert.match((await runScript()).output, /summary \{"boards":0,/)
  })

  void test('a board without a readable v2 copy keeps its v1 data, and the shared v1 state stays', async () => {
    const good = await migratedBoard()
    const noHead = await migratedBoard({ head: false })
    const noObject = await migratedBoard()
    await bucket.file(noObject.object.path).delete()
    const before = await legacyLeft(noHead)
    const { code, output } = await runScript('--apply')
    assert.equal(code, 1, output)
    assert.match(output, new RegExp(`kept +${noHead.boardId} no v2 head`))
    assert.match(output, new RegExp(`kept +${noObject.boardId} scene object unreadable`))
    assert.deepEqual(await legacyLeft(good), NONE)
    assert.deepEqual(await legacyLeft(noHead), before)
    assert.deepEqual(await legacyLeft(noObject), before)
    assert.equal((await rtdb.ref('boards').get()).exists(), true)
    assert.equal((await db.doc('boardAssetLocations/a').get()).exists, true)
  })
})
