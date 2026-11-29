/** scripts/v2/migrate-all.mjs: argument safety, dry run writes nothing, --apply migrates (emulators only). */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, test } from 'node:test'
import { PROJECT, db, element, repoRoot, seedBoard, seedLegacyChunkedBoard } from './helpers.mjs'

const script = join(repoRoot, 'scripts', 'v2', 'migrate-all.mjs')
const { parseArgs, PRODUCTION_PROJECT } = await import(pathToFileURL(script).href)

function runScript(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { cwd: repoRoot, env: process.env })
    let output = ''
    child.stdout.on('data', (chunk) => (output += chunk))
    child.stderr.on('data', (chunk) => (output += chunk))
    child.on('exit', (code) => resolve({ code, output }))
  })
}

void describe('scripts/v2/migrate-all.mjs', () => {
  void test('requires an explicit project and refuses production without the extra flag', () => {
    assert.throws(() => parseArgs([]), /--project <id> is required/)
    assert.throws(() => parseArgs(['--project', PRODUCTION_PROJECT]), /refusing to run against production/)
    assert.equal(parseArgs(['--project', PRODUCTION_PROJECT, '--i-understand-production']).apply, false, 'still a dry run')
    assert.equal(parseArgs(['--project', 'demo-x']).apply, false, 'dry run by default')
    assert.equal(parseArgs(['--project', 'demo-x', '--apply']).apply, true)
    assert.throws(() => parseArgs(['--project', 'demo-x', '--limit', '0']), /positive integer/)
    assert.throws(() => parseArgs(['--project', 'demo-x', '--bogus']), /unknown argument/)
  })

  void test('dry run reports without writing; --apply migrates; a re-run skips migrated boards', async () => {
    const board = await seedBoard()
    const { boardId, ownerId, projectId } = board
    await seedLegacyChunkedBoard({ ownerId, projectId, boardId, revisions: [{ scene: { elements: [element('A')], appState: {}, files: {} } }] })
    // Start the walk just before this board so the run touches only it.
    const cursor = boardId.slice(0, -1)

    const dry = await runScript(['--project', PROJECT, '--start-after', cursor, '--limit', '1'])
    assert.equal(dry.code, 0, dry.output)
    assert.match(dry.output, new RegExp(`would-migrate\\s+${boardId}`))
    assert.equal((await db.doc(`sceneHeads/${boardId}`).get()).exists, false, 'dry run wrote nothing')

    const applied = await runScript(['--project', PROJECT, '--apply', '--start-after', cursor, '--limit', '1'])
    assert.equal(applied.code, 0, applied.output)
    assert.match(applied.output, new RegExp(`migrated\\s+${boardId} revision=`))
    const head = (await db.doc(`sceneHeads/${boardId}`).get()).data()
    assert.equal(head.reason, 'migrate')

    const again = await runScript(['--project', PROJECT, '--apply', '--start-after', cursor, '--limit', '1'])
    assert.match(again.output, new RegExp(`already-v2\\s+${boardId}`), again.output)
  })
})
