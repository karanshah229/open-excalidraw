/**
 * Purge of deleted boards and projects (finding F3; functions/src/v2/purge-deleted.ts) on the
 * emulators, phase A (functions in-process). Boards are deleted through the real callables
 * (manageBoardAccess / manageProject `delete`); time passing is simulated with `nowMs`.
 *
 * Every run passes an `include` filter or explicit ids: the emulator state is shared with the other
 * suites, whose deleted boards must not be purged here.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, test } from 'node:test'
import {
  DAY,
  FieldValue,
  PROJECT,
  Timestamp,
  clientDownload,
  clientGet,
  clientUpload,
  clientWrite,
  db,
  element,
  functionsModule,
  headDoc,
  idToken,
  objectExists,
  putFile,
  putDelta,
  putSceneObject,
  repoRoot,
  rtdb,
  unique,
  v2,
} from './helpers.mjs'

const access = await functionsModule('project-access')
const purge = await v2('purge-deleted')
const scheduled = await v2('purge-scheduled')
const format = await v2('format')

const NOW = '2026-11-27T00:00:00.000Z'
const call = (fn, uid, data) =>
  fn.run({ auth: { uid, token: { name: 'Owner Name', email: `${uid}@example.com`, email_verified: true } }, data, rawRequest: {} })
const AFTER_GRACE = () => Date.now() + purge.PURGE_GRACE_MS + DAY
const BEFORE_GRACE = () => Date.now() + purge.PURGE_GRACE_MS - DAY
const ok = (result, message) => assert.equal(result.status, 200, `${message}: ${result.status} ${JSON.stringify(result.body ?? '')}`)
const denied = (result, message) =>
  assert.ok([401, 403].includes(result.status), `${message}: expected denial, got ${result.status} ${JSON.stringify(result.body ?? '')}`)

/** A board with everything a purge removes: head + version, objects, image, notes, room, invitee. */
async function contentBoard(ownerId = unique('owner'), projectId = unique('project')) {
  const boardId = unique('board')
  const invitee = `${unique('invitee')}@example.com`.toLowerCase()
  await db.doc(`users/${ownerId}/projects/${projectId}`).set({ id: projectId, ownerId, name: 'Project', createdAt: NOW, updatedAt: NOW })
  await db
    .doc(`users/${ownerId}/projects/${projectId}/boards/${boardId}`)
    .set({ id: boardId, projectId, name: 'Secret board name', active: true, createdAt: NOW, updatedAt: NOW })
  await access.publishProjectBoard.run({ params: { ownerId, projectId, boardId } })
  await call(access.manageBoardAccess, ownerId, {
    boardId,
    projectId,
    action: 'share',
    policy: { collaborators: { [invitee]: { role: 'editor' } } },
  })
  const v1 = await putSceneObject(boardId, 1, { elements: [element('A')] })
  const v2Object = await putSceneObject(boardId, 2, { elements: [element('A', { x: 5 })] })
  const file = await putFile(boardId, unique('img'))
  await db.doc(format.sceneVersionPath(boardId, 1)).set({ formatVersion: 2, revision: 1, objectPath: v1.path, fileIds: [] })
  await db.doc(format.sceneHeadPath(boardId)).set(headDoc({ ownerId, projectId, revision: 2, object: v2Object, updatedAtMs: Date.now() }))
  await db.doc(`slideNotes/${boardId}/notes/s1`).set({ text: 'speaker note', revision: 1 })
  await db.doc(`slideNotes/${boardId}/versions/1`).set({ pageCount: 1, createdAt: Timestamp.now() })
  await db.doc(`slideNotes/${boardId}/versions/1/pages/000000`).set({ notes: { s1: 'old note' } })
  await rtdb.ref(`rooms/${boardId}/elements/r1`).set({ version: 1, versionNonce: 1, data: '{"id":"r1"}' })
  // Delta saves: two pending deltas and a compaction lease go with the head.
  await putDelta(boardId, 'pending-1', { elements: [element('A', { version: 3 })] })
  await putDelta(boardId, 'pending-2', { elements: [element('B')] })
  await db.doc(`compaction/${boardId}`).set({ holder: 'stale', expiresAt: Timestamp.fromMillis(Date.now() - 1) })
  return { ownerId, projectId, boardId, invitee, objects: [v1.path, v2Object.path, file] }
}

async function contentOf(board) {
  const { boardId } = board
  const [head, versions, deltas, lease, notes, versionNotes, room, storageAccess, view, members, boardAccess, share, meta] = await Promise.all([
    db.doc(format.sceneHeadPath(boardId)).get(),
    db.collection(format.sceneVersionsPath(boardId)).get(),
    db.collection(format.sceneDeltasPath(boardId)).get(),
    db.doc(`compaction/${boardId}`).get(),
    db.collection(`slideNotes/${boardId}/notes`).get(),
    db.doc(`slideNotes/${boardId}/versions/1/pages/000000`).get(),
    rtdb.ref(`rooms/${boardId}`).get(),
    db.doc(`storageAccess/${boardId}`).get(),
    db.doc(`boardShareViews/${boardId}`).get(),
    db.collection(`boardShareViews/${boardId}/members`).get(),
    rtdb.ref(`boardAccess/${boardId}`).get(),
    db.doc(`boardShares/${boardId}`).get(),
    db.doc(`users/${board.ownerId}/projects/${board.projectId}/boards/${boardId}`).get(),
  ])
  const objects = await Promise.all(board.objects.map(objectExists))
  return {
    head: head.exists,
    versions: versions.size,
    deltas: deltas.size,
    lease: lease.exists,
    objects: objects.filter(Boolean).length,
    notes: notes.size,
    versionNotes: versionNotes.exists,
    room: room.exists(),
    storageAccess: storageAccess.exists,
    view: view.exists,
    members: members.size,
    boardAccess: boardAccess.exists(),
    share: share.data(),
    meta: meta.data(),
  }
}

function assertIntact(content, label) {
  assert.equal(content.head, true, `${label}: head`)
  assert.equal(content.versions, 1, `${label}: versions`)
  assert.equal(content.deltas, 2, `${label}: pending deltas`)
  assert.equal(content.objects, 3, `${label}: Storage objects`)
  assert.equal(content.notes, 1, `${label}: notes`)
  assert.equal(content.versionNotes, true, `${label}: version notes`)
  assert.equal(content.room, true, `${label}: room`)
}

function assertPurged(content, board, label) {
  assert.equal(content.head, false, `${label}: head deleted`)
  assert.equal(content.versions, 0, `${label}: versions deleted`)
  assert.equal(content.deltas, 0, `${label}: pending deltas deleted with the head`)
  assert.equal(content.lease, false, `${label}: compaction lease deleted`)
  assert.equal(content.objects, 0, `${label}: Storage objects deleted`)
  assert.equal(content.notes, 0, `${label}: notes deleted`)
  assert.equal(content.versionNotes, false, `${label}: version notes deleted`)
  assert.equal(content.room, false, `${label}: room deleted`)
  assert.equal(content.storageAccess, false, `${label}: storageAccess deleted`)
  assert.equal(content.view, false, `${label}: share view deleted`)
  assert.equal(content.members, 0, `${label}: share view members deleted`)
  assert.equal(content.boardAccess, false, `${label}: RTDB access mirror deleted`)
  // The policy tombstone stays, bound to the owner, without emails or names.
  assert.equal(content.share.ownerId, board.ownerId, `${label}: tombstone owner`)
  assert.equal(content.share.projectId, board.projectId, `${label}: tombstone project`)
  assert.ok(content.share.deletedAt && content.share.purgedAt, `${label}: tombstone deletedAt + purgedAt`)
  assert.deepEqual(content.share.invitedEmails, [], `${label}: no invitee emails`)
  assert.deepEqual(content.share.collaborators, {}, `${label}: no collaborators`)
  for (const key of ['boardName', 'ownerName', 'ownerEmail', 'scene'])
    assert.equal(content.share[key], undefined, `${label}: tombstone has no ${key}`)
  assert.ok(!JSON.stringify(content.share).includes(board.invitee), `${label}: invitee email gone`)
  // The owner's private metadata stays (clients can neither delete nor revive it).
  assert.ok(content.meta, `${label}: private board metadata kept`)
}

const deleteBoard = (board) =>
  call(access.manageBoardAccess, board.ownerId, { boardId: board.boardId, projectId: board.projectId, action: 'delete' })
const only = (...ids) => (kind, id) => ids.includes(id)

void describe('purge of deleted boards', () => {
  void test('nothing is purged before the grace period; everything after it; a rerun is a no-op', async () => {
    const board = await contentBoard()
    await deleteBoard(board)
    assertIntact(await contentOf(board), 'right after deletion')

    const early = await purge.runDeletedPurge({ nowMs: BEFORE_GRACE(), include: only(board.boardId) })
    assert.equal(early.boards['in-grace'] ?? 0, 0, 'the query only returns deletions older than the cutoff')
    assert.equal(early.boards.purged ?? 0, 0)
    assert.equal((await purge.purgeBoard(board.boardId, { nowMs: BEFORE_GRACE() })).status, 'in-grace')
    assertIntact(await contentOf(board), 'one day before the grace period ends')

    const dry = await purge.runDeletedPurge({ nowMs: AFTER_GRACE(), apply: false, include: only(board.boardId) })
    assert.equal(dry.boards['would-purge'], 1, JSON.stringify(dry))
    assertIntact(await contentOf(board), 'after a dry run')

    const run = await purge.runDeletedPurge({ nowMs: AFTER_GRACE(), include: only(board.boardId) })
    assert.equal(run.boards.purged, 1, JSON.stringify(run))
    assert.equal(run.objectsDeleted, 3)
    assert.equal(run.versionsDeleted, 1)
    assert.equal(run.deltasDeleted, 2)
    assert.equal(run.notesDeleted, 1)
    assert.equal(run.roomsRemoved, 1)
    assert.deepEqual(run.failures, [])
    assertPurged(await contentOf(board), board, 'after the grace period')

    const again = await purge.runDeletedPurge({ nowMs: AFTER_GRACE(), include: only(board.boardId) })
    assert.equal(again.boardsChecked, 0, 'a purged tombstone is skipped by the walk')
    assert.equal((await purge.purgeBoard(board.boardId, { nowMs: AFTER_GRACE() })).status, 'already-purged')
    assertPurged(await contentOf(board), board, 'after a rerun')
  })

  void test('a purged board stays closed: no access for the owner, the id cannot be re-bound by anyone', async () => {
    const board = await contentBoard()
    await deleteBoard(board)
    assert.equal((await purge.purgeBoard(board.boardId, { nowMs: AFTER_GRACE() })).status, 'purged')
    const owner = idToken(board.ownerId)
    const headPath = format.sceneHeadPath(board.boardId)
    const headFor = (ownerId, projectId, objectPath) => ({
      formatVersion: 3,
      ownerId,
      projectId,
      revision: 1,
      objectPath,
      sha256: 'a'.repeat(64),
      sizeBytes: 100,
      elementCount: 1,
      updatedAt: null,
      updatedBy: ownerId,
      reason: 'edit',
      label: null,
    })
    const bytes = format.encodeSceneObject(format.createSceneObject({ elements: [element('X')] }))
    const objectPath = `boards/${board.boardId}/scenes/1-${randomUUID()}.json.gz`
    denied(await clientUpload(objectPath, owner, bytes, 'application/gzip'), 'owner uploads to the purged board')
    denied(await clientWrite(headPath, owner, headFor(board.ownerId, board.projectId, objectPath), { exists: false }), 'owner re-creates the head')
    denied(await clientDownload(board.objects[2], owner), 'owner reads the (deleted) image')

    // A stranger binds the same id in their own namespace: the policy tombstone still refuses it.
    const stranger = unique('stranger')
    const strangerToken = idToken(stranger)
    const strangerProject = unique('sproject')
    ok(
      await clientWrite(`users/${stranger}/projects/${strangerProject}`, strangerToken, { id: strangerProject, ownerId: stranger, name: 'S', createdAt: NOW }, { exists: false, serverTime: [] }),
      'stranger creates a project',
    )
    ok(
      await clientWrite(
        `users/${stranger}/projects/${strangerProject}/boards/${board.boardId}`,
        strangerToken,
        { id: board.boardId, projectId: strangerProject, name: 'Mine', active: true, createdAt: NOW },
        { exists: false, serverTime: [] },
      ),
      'stranger creates board metadata with the purged id',
    )
    denied(
      await clientWrite(headPath, strangerToken, headFor(stranger, strangerProject, objectPath), { exists: false }),
      'stranger creates a head for the purged id',
    )
    await access.publishProjectBoard.run({ params: { ownerId: stranger, projectId: strangerProject, boardId: board.boardId } })
    assert.equal((await db.doc(`boardShares/${board.boardId}`).get()).data().ownerId, board.ownerId, 'the tombstone keeps its owner')
  })

  void test('live and restored boards are never purged', async () => {
    const live = await contentBoard()
    const restored = await contentBoard()
    const halfRestored = await contentBoard()
    await deleteBoard(restored)
    await deleteBoard(halfRestored)
    // Operator restore: both markers cleared. Partial restore: only the private metadata.
    await db.doc(`users/${restored.ownerId}/projects/${restored.projectId}/boards/${restored.boardId}`).update({ active: true })
    await db.doc(`boardShares/${restored.boardId}`).update({ deletedAt: FieldValue.delete() })
    await db.doc(`users/${halfRestored.ownerId}/projects/${halfRestored.projectId}/boards/${halfRestored.boardId}`).update({ active: true })

    const run = await purge.runDeletedPurge({
      nowMs: AFTER_GRACE(),
      boardIds: [live.boardId, restored.boardId, halfRestored.boardId],
    })
    assert.equal(run.boards.live, 3, JSON.stringify(run))
    assert.equal(run.boards.purged ?? 0, 0)
    for (const [board, label] of [
      [live, 'live board'],
      [restored, 'restored board'],
      [halfRestored, 'partially restored board'],
    ]) {
      const content = await contentOf(board)
      assertIntact(content, label)
      assert.equal(content.share.purgedAt, undefined, `${label}: no tombstone`)
    }
    // The walk also leaves the half-restored board (its policy is still soft-deleted) alone.
    const walk = await purge.runDeletedPurge({ nowMs: AFTER_GRACE(), include: only(halfRestored.boardId) })
    assert.equal(walk.boards.live, 1, JSON.stringify(walk))
    assertIntact(await contentOf(halfRestored), 'partially restored board after the walk')
  })

  void test('a large board is purged over several runs (bounded Storage work per run)', async () => {
    const board = await contentBoard()
    await deleteBoard(board)
    const limits = { maxObjectDeletionsPerBoard: 2 }
    const first = await purge.purgeBoard(board.boardId, { nowMs: AFTER_GRACE(), limits })
    assert.equal(first.status, 'partial')
    assert.equal(first.objectsDeleted, 2)
    const middle = await contentOf(board)
    assert.equal(middle.head, false, 'the head goes first (the daily cleanup stops walking the board)')
    assert.equal(middle.objects, 1)
    assert.equal(middle.share.purgedAt, undefined, 'not marked purged while content remains')
    const second = await purge.purgeBoard(board.boardId, { nowMs: AFTER_GRACE(), limits })
    assert.equal(second.status, 'purged')
    assertPurged(await contentOf(board), board, 'after the second run')
  })
})

void describe('scheduled purge switch (V2_PURGE_ENABLED)', () => {
  void test('only the exact value "true" enables the scheduled purge', () => {
    assert.equal(scheduled.PURGE_ENABLED_ENV, 'V2_PURGE_ENABLED')
    assert.equal(scheduled.purgeEnabled({}), false, 'unset: off (production until the owner enables it)')
    for (const value of ['', 'false', '0', '1', 'yes', 'TRUE', 'True', 'tru'])
      assert.equal(scheduled.purgeEnabled({ V2_PURGE_ENABLED: value }), false, `"${value}" is off`)
    assert.equal(scheduled.purgeEnabled({ V2_PURGE_ENABLED: 'true' }), true)
    assert.equal(scheduled.purgeEnabled({ V2_PURGE_ENABLED: ' true\n' }), true, 'surrounding whitespace is ignored')
  })

  void test('disabled: the scheduled run purges and records nothing; enabled: it purges and records its summary', async () => {
    const board = await contentBoard()
    await deleteBoard(board)
    const status = db.doc(purge.PURGE_STATUS_DOC)
    const before = (await status.get()).data()?.lastRunAt
    const options = { nowMs: AFTER_GRACE(), boardIds: [board.boardId] }

    assert.equal(await scheduled.runScheduledPurge(false, options), null)
    assertIntact(await contentOf(board), 'disabled run')
    const afterDisabled = (await status.get()).data()?.lastRunAt
    assert.ok(before ? afterDisabled?.isEqual(before) : afterDisabled === undefined, 'a disabled run writes no status')

    const summary = await scheduled.runScheduledPurge(true, options)
    assert.equal(summary.boards.purged, 1, JSON.stringify(summary))
    assertPurged(await contentOf(board), board, 'enabled run')
    const recorded = (await status.get()).data()
    assert.ok(recorded.lastRunAt && (!before || !recorded.lastRunAt.isEqual(before)), 'an enabled run records lastRunAt')
    assert.equal(recorded.lastSummary.boards.purged, 1)
  })
})

void describe('purge of deleted projects', () => {
  void test('a deleted project is purged with all its boards after the grace period; its tombstone stays blocked', async () => {
    const first = await contentBoard()
    const second = await contentBoard(first.ownerId, first.projectId)
    const viewer = `${unique('projviewer')}@example.com`.toLowerCase()
    await call(access.manageProject, first.ownerId, {
      projectId: first.projectId,
      action: 'share',
      policy: { collaborators: { [viewer]: { role: 'viewer' } } },
    })
    await call(access.manageProject, first.ownerId, { projectId: first.projectId, action: 'delete' })
    assert.equal((await db.collection(`projectShareViews/${first.projectId}/members`).get()).size, 1)
    const include = only(first.projectId)

    const early = await purge.runDeletedPurge({ nowMs: BEFORE_GRACE(), include })
    assert.equal(early.projectsChecked, 0, JSON.stringify(early))
    assertIntact(await contentOf(first), 'project board before the grace period')

    const run = await purge.runDeletedPurge({ nowMs: AFTER_GRACE(), include })
    assert.equal(run.projects.purged, 1, JSON.stringify(run))
    assert.equal(run.boards.purged, 2, JSON.stringify(run))
    for (const [board, label] of [
      [first, 'first board'],
      [second, 'second board'],
    ])
      assertPurged(await contentOf(board), board, label)

    const project = (await db.doc(`projectShares/${first.projectId}`).get()).data()
    assert.equal(project.ownerId, first.ownerId)
    assert.ok(project.deletedAt && project.purgedAt)
    assert.ok(!JSON.stringify(project).includes(viewer), 'project tombstone has no invitee email')
    assert.equal(project.ownerEmail, undefined)
    assert.equal((await db.collection(`projectShareViews/${first.projectId}/members`).get()).size, 0, 'project members removed')
    const mirror = (await rtdb.ref(`projectAccess/${first.projectId}`).get()).val()
    assert.equal(mirror?.blocked, true, 'the project mirror stays blocked (a missing mirror would not block)')
    assert.ok(!JSON.stringify(mirror).includes(viewer), 'project mirror has no invitee email')
    assert.ok((await db.doc(`users/${first.ownerId}/projects/${first.projectId}`).get()).data().deletedAt, 'private project tombstone kept')

    const again = await purge.runDeletedPurge({ nowMs: AFTER_GRACE(), include })
    assert.equal(again.projectsChecked, 0, 'a purged project is skipped')
    assert.equal((await purge.purgeProject(first.projectId, { nowMs: AFTER_GRACE() })).status, 'already-purged')
  })

  void test('a restored project (B73: deletedAt cleared on the private project) keeps its content', async () => {
    const board = await contentBoard()
    await call(access.manageProject, board.ownerId, { projectId: board.projectId, action: 'delete' })
    await db.doc(`users/${board.ownerId}/projects/${board.projectId}`).update({ deletedAt: null })
    const run = await purge.runDeletedPurge({ nowMs: AFTER_GRACE(), include: only(board.projectId, board.boardId) })
    assert.equal(run.boards.purged ?? 0, 0, JSON.stringify(run))
    assert.equal(run.projects.live, 1, JSON.stringify(run))
    assert.equal((await purge.purgeBoard(board.boardId, { nowMs: AFTER_GRACE() })).status, 'live')
    assertIntact(await contentOf(board), 'restored project')
  })
})

void describe('scripts/v2/purge-deleted.mjs', () => {
  const script = join(repoRoot, 'scripts', 'v2', 'purge-deleted.mjs')
  const runScript = (args) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [script, ...args], { cwd: repoRoot, env: process.env })
      let output = ''
      child.stdout.on('data', (chunk) => (output += chunk))
      child.stderr.on('data', (chunk) => (output += chunk))
      child.on('exit', (code) => resolve({ code, output }))
    })

  void test('argument safety', async () => {
    const { parseArgs, PRODUCTION_PROJECT } = await import(pathToFileURL(script).href)
    assert.throws(() => parseArgs([]), /--project <id> is required/)
    assert.throws(() => parseArgs(['--project', PRODUCTION_PROJECT]), /refusing to run against production/)
    assert.equal(parseArgs(['--project', PRODUCTION_PROJECT, '--i-understand-production']).apply, false, 'still a dry run')
    assert.equal(parseArgs(['--project', 'demo-x']).apply, false, 'dry run by default')
    assert.equal(parseArgs(['--project', 'demo-x']).olderThanDays, 30, 'default grace period')
    assert.equal(parseArgs(['--project', 'demo-x', '--older-than-days', '0']).olderThanDays, 0)
    assert.throws(() => parseArgs(['--project', 'demo-x', '--older-than-days', '-1']), /older-than-days/)
    assert.throws(() => parseArgs(['--project', 'demo-x', '--board', '../x']), /invalid id/)
    assert.throws(() => parseArgs(['--project', 'demo-x', '--bogus']), /unknown argument/)
  })

  void test('dry run writes nothing; --apply --older-than-days 0 purges a board deleted just now', async () => {
    const board = await contentBoard()
    await deleteBoard(board)
    const tooEarly = await runScript(['--project', PROJECT, '--apply', '--board', board.boardId])
    assert.equal(tooEarly.code, 0, tooEarly.output)
    assert.match(tooEarly.output, new RegExp(`in-grace\\s+${board.boardId}`))
    const dry = await runScript(['--project', PROJECT, '--older-than-days', '0', '--board', board.boardId])
    assert.equal(dry.code, 0, dry.output)
    assert.match(dry.output, new RegExp(`would-purge\\s+${board.boardId}`))
    assertIntact(await contentOf(board), 'after the dry run')
    const applied = await runScript(['--project', PROJECT, '--apply', '--older-than-days', '0', '--board', board.boardId])
    assert.equal(applied.code, 0, applied.output)
    assert.match(applied.output, new RegExp(`purged\\s+${board.boardId}.* objects=3 versions=1 notes=1 room=true`))
    assertPurged(await contentOf(board), board, 'after the script')
    const again = await runScript(['--project', PROJECT, '--apply', '--older-than-days', '0', '--board', board.boardId])
    assert.match(again.output, new RegExp(`already-purged\\s+${board.boardId}`))
  })
})

// Clients never read a purged board's head: a missing head is "not found", the share view denied.
void test('client view of a purged board', async () => {
  const board = await contentBoard()
  await deleteBoard(board)
  await purge.purgeBoard(board.boardId, { nowMs: AFTER_GRACE() })
  const owner = idToken(board.ownerId)
  assert.equal((await clientGet(format.sceneHeadPath(board.boardId), owner)).status, 404)
  denied(await clientGet(`boardShareViews/${board.boardId}`, owner), 'share view of a purged board')
})
