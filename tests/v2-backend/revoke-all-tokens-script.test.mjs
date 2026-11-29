/**
 * scripts/v2/revoke-all-download-tokens.mjs (emulators only): argument safety, the dry run changes
 * nothing, --apply makes every pre-existing token URL fail for every board it walks, a re-run is
 * harmless, and the rule-checked reads of people with access keep working.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, test } from 'node:test'
import { BUCKET, PROJECT, clientDownload, clientUpload, idToken, repoRoot, seedBoard, unique } from './helpers.mjs'

const script = join(repoRoot, 'scripts', 'v2', 'revoke-all-download-tokens.mjs')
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

const objectUrl = (path) =>
  `http://${process.env.FIREBASE_STORAGE_EMULATOR_HOST}/v0/b/${BUCKET}/o/${encodeURIComponent(path)}`
async function readTokens(path, token) {
  const response = await fetch(objectUrl(path), { headers: { Authorization: `Firebase ${token}` } })
  const body = await response.json().catch(() => ({}))
  return String(body.downloadTokens ?? '')
    .split(',')
    .filter(Boolean)
}
/** Anonymous token-URL download, what a retained getDownloadURL link does. */
const fetchWithToken = async (path, downloadToken) =>
  (await fetch(`${objectUrl(path)}?alt=media&token=${encodeURIComponent(downloadToken)}`)).status

async function boardWithObjects(count) {
  const board = await seedBoard()
  const owner = idToken(board.ownerId)
  const bind = { ownerId: board.ownerId, projectId: board.projectId }
  const objects = []
  for (let index = 0; index < count; index++) {
    const path =
      index % 2
        ? `boards/${board.boardId}/scenes/${index}-${randomUUID()}.json.gz`
        : `boards/${board.boardId}/files/${unique('img')}`
    const upload = await clientUpload(
      path,
      owner,
      new Uint8Array([137, 80, 78, 71, index]),
      index % 2 ? 'application/gzip' : 'image/png',
      bind,
    )
    assert.equal(upload.status, 200, `upload ${path}: ${JSON.stringify(upload.body)}`)
    const tokens = await readTokens(path, owner)
    assert.ok(tokens.length, `object ${path} has a download token`)
    objects.push({ path, tokens })
  }
  return { ...board, owner, objects }
}

/** The script output never contains a download token of the given objects. */
function assertNoTokenPrinted(output, objects) {
  for (const { tokens } of objects)
    for (const token of tokens) assert.ok(!output.includes(token), 'no token is printed')
}

void describe('scripts/v2/revoke-all-download-tokens.mjs', () => {
  void test('requires an explicit project and refuses production without the extra flag', async () => {
    assert.throws(() => parseArgs([]), /--project <id> is required/)
    assert.throws(() => parseArgs(['--project', PRODUCTION_PROJECT]), /refusing to run against production/)
    assert.throws(() => parseArgs(['--project', PRODUCTION_PROJECT, '--apply']), /refusing to run against production/)
    assert.equal(
      parseArgs(['--project', PRODUCTION_PROJECT, '--i-understand-production']).apply,
      false,
      'still a dry run',
    )
    assert.equal(parseArgs(['--project', 'demo-x']).apply, false, 'dry run by default')
    assert.equal(parseArgs(['--project', 'demo-x', '--apply']).apply, true)
    assert.throws(() => parseArgs(['--project', 'demo-x', '--limit', '0']), /positive integer/)
    assert.throws(() => parseArgs(['--project', 'demo-x', '--start-after', 'a/b']), /invalid --start-after/)
    assert.throws(() => parseArgs(['--project', 'demo-x', '--bogus']), /unknown argument/)
    const refused = await runScript(['--project', PRODUCTION_PROJECT, '--apply'])
    assert.equal(refused.code, 2, refused.output)
    assert.match(refused.output, /refusing to run against production/)
  })

  void test('dry run writes nothing; --apply revokes every old token; a re-run is harmless', async () => {
    const first = await boardWithObjects(3)
    const second = await boardWithObjects(1)
    const boards = [first, second].sort((a, b) => (a.boardId < b.boardId ? -1 : 1))
    // Walk only this test's two boards: start just before the first, stop after two boards.
    const scope = ['--start-after', boards[0].boardId.slice(0, -1), '--limit', '2']
    const allObjects = boards.flatMap((board) => board.objects)
    for (const { path, tokens } of allObjects)
      assert.equal(await fetchWithToken(path, tokens[0]), 200, 'token URL works before')

    const dry = await runScript(['--project', PROJECT, ...scope])
    assert.equal(dry.code, 0, dry.output)
    for (const board of boards)
      assert.match(
        dry.output,
        new RegExp(`would-revoke ${board.boardId} objects=${board.objects.length}/${board.objects.length} tokens=\\d+`),
      )
    assert.match(dry.output, /"boards":2,/, dry.output)
    for (const { path, tokens } of allObjects)
      assert.equal(await fetchWithToken(path, tokens[0]), 200, 'dry run revoked nothing')
    assertNoTokenPrinted(dry.output, allObjects)

    const applied = await runScript(['--project', PROJECT, '--apply', ...scope])
    assert.equal(applied.code, 0, applied.output)
    for (const board of boards)
      assert.match(applied.output, new RegExp(`revoked\\s+${board.boardId} objects=${board.objects.length} tokens=`))
    for (const { path, tokens } of allObjects)
      for (const token of tokens) assert.equal(await fetchWithToken(path, token), 403, `old token refused for ${path}`)
    assertNoTokenPrinted(applied.output, allObjects)

    // People with access keep their rule-checked reads (getBytes) and only see fresh tokens.
    for (const board of boards)
      for (const { path, tokens } of board.objects) {
        assert.equal((await clientDownload(path, board.owner)).status, 200, 'owner still downloads')
        assert.ok(
          (await readTokens(path, board.owner)).every((token) => !tokens.includes(token)),
          'only fresh tokens remain',
        )
      }

    const again = await runScript(['--project', PROJECT, '--apply', ...scope])
    assert.equal(again.code, 0, again.output)
    for (const { path, tokens } of allObjects) assert.equal(await fetchWithToken(path, tokens[0]), 403, 'still revoked')
  })
})
