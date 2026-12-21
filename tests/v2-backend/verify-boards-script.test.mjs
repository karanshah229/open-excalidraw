/**
 * scripts/v2/verify-boards.mjs on the emulators: v1 boards (chunked with an image, embedded) are
 * migrated with the real migration and verified `same`; a tampered migrated element, a live-room
 * record the migration did not copy, and a missing migrated image are reported as `differs`.
 * The pixel comparison runs too when Chrome is installed (tests/helpers/platform.mjs chromePath).
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, describe, test } from 'node:test'
import {
  PROJECT,
  bucket,
  db,
  element,
  imageElement,
  repoRoot,
  rtdb,
  seedBoard,
  seedLegacyChunkedBoard,
  v2,
} from './helpers.mjs'

const script = join(repoRoot, 'scripts', 'v2', 'verify-boards.mjs')
const { parseArgs, PRODUCTION_PROJECT } = await import(pathToFileURL(script).href)
const { migrateBoard } = await v2('migrate')
const format = await v2('format')
const { seedLegacyBoard } = await import('../v2-wire/legacy-fixture.mjs')
const { chromePath } = await import('../helpers/platform.mjs')

const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)
const out = await mkdtemp(join(tmpdir(), 'verify-boards-test-'))
after(() => rm(out, { recursive: true, force: true }))
const canRender = existsSync(chromePath())

function runScript(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, '--project', PROJECT, '--out', out, ...args], {
      cwd: repoRoot,
      env: process.env,
    })
    let output = ''
    child.stdout.on('data', (chunk) => (output += chunk))
    child.stderr.on('data', (chunk) => (output += chunk))
    child.on('exit', (code) => resolve({ code, output }))
  })
}
async function verify(boardIds, { render = false } = {}) {
  const report = join(out, `report-${Date.now()}.json`)
  const result = await runScript([
    ...boardIds.flatMap((id) => ['--board', id]),
    '--report',
    report,
    ...(render ? ['--port', '5289'] : ['--no-render']),
  ])
  const parsed = JSON.parse(await readFile(report, 'utf8'))
  return {
    ...result,
    entries: Object.fromEntries(parsed.boards.map((entry) => [entry.boardId, entry])),
    report: parsed,
  }
}
const migrate = (board) =>
  migrateBoard(board.boardId, { actor: { uid: board.ownerId }, projectId: board.projectId, skipAuthorization: true })

async function chunkedBoardWithImage() {
  const board = await seedBoard()
  const storagePath = `boards/${board.boardId}/assets/img1`
  await bucket.file(storagePath).save(PIXEL, { resumable: false, contentType: 'image/png' })
  const scene = {
    elements: [
      element('r1', {
        x: 10,
        y: 20,
        width: 100,
        height: 60,
        strokeColor: '#1e1e1e',
        backgroundColor: '#ffc9c9',
        fillStyle: 'solid',
        seed: 7,
      }),
      imageElement('i1', 'img1', { x: 200, y: 0, width: 40, height: 40 }),
      element('gone', { isDeleted: true }),
    ],
    appState: { viewBackgroundColor: '#ffffff', zoom: { value: 1 } },
    files: { img1: { id: 'img1', mimeType: 'image/png', created: 1, storagePath } },
  }
  await seedLegacyChunkedBoard({ ...board, revisions: [{ scene }] })
  return board
}

void describe('scripts/v2/verify-boards.mjs', () => {
  void test('requires an explicit project and refuses production without the extra flag', () => {
    assert.throws(() => parseArgs([]), /--project <id> is required/)
    assert.throws(() => parseArgs(['--project', PRODUCTION_PROJECT]), /refusing to run against production/)
    assert.equal(parseArgs(['--project', PRODUCTION_PROJECT, '--i-understand-production']).render, true)
    assert.throws(() => parseArgs(['--project', 'demo-x', '--board', 'a/b']), /invalid board id/)
    assert.throws(() => parseArgs(['--project', 'demo-x', '--bogus']), /unknown argument/)
  })

  void test('migrated v1 boards are the same; tampering, room-only edits and lost images are reported', async () => {
    const chunked = await chunkedBoardWithImage()
    const embedded = await seedBoard()
    await seedLegacyBoard({
      ...embedded,
      elements: [element('e1', { x: 5 }), element('e2', { x: 50 })],
      host: process.env.FIRESTORE_EMULATOR_HOST,
      project: PROJECT,
    })
    const roomBoard = await seedBoard()
    await seedLegacyChunkedBoard({
      ...roomBoard,
      revisions: [{ scene: { elements: [element('a', { x: 1 })], appState: {}, files: {} } }],
    })
    const unmigrated = await seedBoard()
    await seedLegacyChunkedBoard({
      ...unmigrated,
      revisions: [{ scene: { elements: [element('u')], appState: {}, files: {} } }],
    })

    for (const board of [chunked, embedded, roomBoard]) assert.equal((await migrate(board)).migrated, true)
    const ids = [chunked.boardId, embedded.boardId, roomBoard.boardId]

    const clean = await verify(ids, { render: canRender })
    assert.equal(clean.code, 0, clean.output)
    for (const id of ids) assert.equal(clean.entries[id].status, 'same', JSON.stringify(clean.entries[id]))
    assert.equal(
      clean.entries[chunked.boardId].comparison.files.hashes.img1.new,
      clean.entries[chunked.boardId].comparison.files.hashes.img1.old,
    )
    if (canRender)
      for (const id of ids) assert.equal(clean.entries[id].render.pixels, 0, JSON.stringify(clean.entries[id].render))
    assert.doesNotMatch(clean.output, /#ffc9c9|zoom/, 'no board content printed')

    const missing = await verify([unmigrated.boardId])
    assert.equal(missing.code, 1)
    assert.equal(missing.entries[unmigrated.boardId].status, 'not-migrated')

    // Tamper with one migrated element (the head object is overwritten in place).
    const head = (await db.doc(`sceneHeads/${chunked.boardId}`).get()).data()
    const object = format.decodeSceneObject(new Uint8Array((await bucket.file(head.objectPath).download())[0]))
    object.elements = object.elements.map((item) => (item.id === 'r1' ? { ...item, x: item.x + 300 } : item))
    await bucket
      .file(head.objectPath)
      .save(Buffer.from(format.encodeSceneObject(object)), { resumable: false, contentType: 'application/gzip' })
    // A live v1 room record newer than the committed scene (never migrated).
    await rtdb
      .ref(`boards/${roomBoard.boardId}/generations/1/elements/a`)
      .set({ id: 'a', version: 9, versionNonce: 1, data: JSON.stringify({ ...element('a', { x: 400 }), version: 9 }) })
    // The embedded board loses nothing, but the chunked board's migrated image disappears too.
    await bucket.file(format.fileObjectPath(chunked.boardId, 'img1')).delete()

    const tampered = await verify(ids, { render: canRender })
    assert.equal(tampered.code, 1, tampered.output)
    const changed = tampered.entries[chunked.boardId]
    assert.equal(changed.status, 'differs')
    assert.deepEqual(changed.comparison.elements.changed, [{ id: 'r1', fields: ['x'] }])
    assert.deepEqual(changed.comparison.files.missingNew, ['img1'])
    assert.match(tampered.output, new RegExp(`differs\\s+${chunked.boardId}\\s+\\(elements: 0/0/1`))
    const room = tampered.entries[roomBoard.boardId]
    assert.equal(room.status, 'differs')
    assert.equal(room.roomOnly, true)
    if (canRender) assert.ok(room.render.pixels > 0, 'a moved element changes pixels (anchored renders)')
    assert.equal(tampered.entries[embedded.boardId].status, 'same')
    if (canRender) {
      assert.ok(changed.render.pixels > 0)
      assert.ok(
        existsSync(changed.render.png.old) && existsSync(changed.render.png.new),
        'PNGs saved for a differing board',
      )
      assert.equal(tampered.entries[embedded.boardId].render.png, undefined, 'no PNGs for a same board')
    }
  })
})
