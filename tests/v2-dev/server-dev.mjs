// Real-dev server suite: deployed functions inventory, TTL policy, callable authorization and
// error hygiene, callable latency, the checkpoint trigger, board/project deletion, retention and
// room cleanup, and the legacy (v1) migration on real infrastructure.
//
//   node tests/v2-dev/server-dev.mjs                       # everything
//   node tests/v2-dev/server-dev.mjs --only=inventory,callables,checkpoint,deletion,retention,migration
//
// Read-only towards the project (no deploys, no settings, no TTL/index/IAM changes). Data: only
// `coretest-` users' boards; legacy content is seeded with Admin writes guarded by assertTestPath.
// The scheduled cleanup function is NOT triggered (it would walk every board in dev); retention
// and room cleanup are verified by running the deployed library code (functions/lib) locally,
// with Admin credentials, against this run's test boards only.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { appCheckOn, appCheckToken, createTestUser, devAdmin, repoRoot, DEV_PROJECT, DEV_BUCKET, DEV_RTDB } from './dev-env.mjs'
import { packLegacyScene, rectangle } from '../v2-wire/legacy-fixture.mjs'
import {
  adminGet,
  adminSet,
  assertTestPath,
  attempt,
  closeAll,
  commitHead,
  createBoard,
  createProject,
  ensureHead,
  fbDb,
  fbFs,
  format,
  Ledger,
  nowIso,
  pngBytes,
  readHeadAs,
  REGION,
  rect,
  sceneBytes,
  shareBoard,
  shareProject,
  signInActor,
  sleep,
  uuid,
  waitFor,
} from './security-kit.mjs'

const only = new Set(
  (process.argv.find((arg) => arg.startsWith('--only='))?.slice(7) ?? 'inventory,callables,checkpoint,deletion,retention,migration').split(','),
)
const L = new Ledger('server-dev')
const { db, bucket, rtdb, Timestamp } = devAdmin()
const DAY = 24 * 60 * 60 * 1000
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
const LEAK = /\bat \S+ \(|\.ts:\d|\.js:\d|node_modules|\/workspace\/|stack|googleapis\.com|projects\/open-excalidraw|TypeError|ReferenceError|Cannot read prop/i

async function adminAccessToken() {
  return (await devAdmin().app.options.credential.getAccessToken()).access_token
}
async function adminObject(boardId, revision, elements) {
  const bytes = sceneBytes(elements)
  const path = format.sceneObjectPath(boardId, revision, uuid())
  await assertTestPath(path)
  await bucket.file(path).save(Buffer.from(bytes), { contentType: 'application/gzip' })
  return { objectPath: path, sha256: format.sha256Hex(bytes), sizeBytes: bytes.byteLength, elementCount: elements.length }
}
/** Client CAS commit of an object that Admin uploaded (client Storage writes fail on dev; see security-dev). */
async function commit(actor, boardId, elements, extra = {}) {
  const head = await adminGet(`sceneHeads/${boardId}`)
  const write = await adminObject(boardId, head.revision + 1, elements)
  const started = Date.now()
  await commitHead(actor, boardId, head.revision, { ...write, ...extra })
  return { revision: head.revision + 1, objectPath: write.objectPath, committedAt: started }
}
const exists = async (path) => (await bucket.file(path).exists())[0]
const listObjects = async (prefix) => (await bucket.getFiles({ prefix }))[0].map((file) => file.name)

// ---------------------------------------------------------------------------------------------
// Shared setup
// ---------------------------------------------------------------------------------------------
console.log('== setup')
const users = {}
for (const label of ['owner', 'editor', 'viewer', 'presenter', 'projEditor', 'projViewer', 'stranger'])
  users[label] = await createTestUser(`srv-${label}`)
const A = {}
for (const [label, user] of Object.entries(users)) A[label] = await signInActor(label, user)
A.anon = await signInActor('anon', null)
const owner = A.owner
const P = await createProject(owner, 'Srv project')
const board = await createBoard(owner, P, 'Srv board')
await shareProject(owner, P, { members: { [users.projEditor.email]: 'editor', [users.projViewer.email]: 'viewer' } })
await shareBoard(owner, board.boardId, P, {
  members: { [users.editor.email]: 'editor', [users.viewer.email]: 'viewer', [users.presenter.email]: 'presentation' },
})
await ensureHead(owner, board.boardId, P)
const B = board.boardId

// ---------------------------------------------------------------------------------------------
// Inventory: deployed functions vs exports, TTL policies, scheduler job
// ---------------------------------------------------------------------------------------------
if (only.has('inventory')) {
  console.log('\n== inventory')
  const exported = new Set()
  for (const file of ['functions/src/index.ts', 'functions/src/v2/index.ts']) {
    const source = readFileSync(join(repoRoot, file), 'utf8')
    for (const block of source.matchAll(/export\s*\{([^}]*)\}\s*from/g))
      for (const name of block[1].split(',').map((item) => item.trim()).filter(Boolean)) exported.add(name)
    for (const match of source.matchAll(/export const (\w+)\s*=\s*on\w+/g)) exported.add(match[1])
  }
  const cli = join(repoRoot, 'node_modules', '.bin', process.platform === 'win32' ? 'firebase.cmd' : 'firebase')
  const raw = execFileSync(cli, ['functions:list', '--project', DEV_PROJECT, '--json'], { encoding: 'utf8', shell: process.platform === 'win32', maxBuffer: 16 << 20 })
  const listed = JSON.parse(raw.slice(raw.indexOf('{')))
  const deployed = (listed.result ?? []).map((fn) => ({ id: fn.id, region: fn.region, trigger: fn.httpsTrigger ? 'https' : fn.callableTrigger ? 'callable' : fn.eventTrigger?.eventType ?? (fn.scheduleTrigger ? 'schedule' : 'other') }))
  const names = new Set(deployed.map((fn) => fn.id))
  const missing = [...exported].filter((name) => !names.has(name))
  const stale = [...names].filter((name) => !exported.has(name))
  L.note('inventory', 'deployed functions', deployed)
  L.assert('inventory', `every exported function is deployed (${exported.size} exported)`, missing.length === 0, { missing })
  L.assert('inventory', `no stale deployed function (${names.size} deployed)`, stale.length === 0, { stale })
  L.assert('inventory', 'all functions in the configured region', deployed.every((fn) => fn.region === REGION), [...new Set(deployed.map((fn) => fn.region))])

  const token = await adminAccessToken()
  const H = { Authorization: `Bearer ${token}` }
  for (const [group, field] of [
    ['versions', 'expiresAt'],
    ['receipts', 'expiresAt'],
  ]) {
    const response = await fetch(`https://firestore.googleapis.com/v1/projects/${DEV_PROJECT}/databases/(default)/collectionGroups/${group}/fields/${field}`, { headers: H })
    const body = await response.json()
    const ttl = body.ttlConfig?.state ?? 'none'
    L.note('inventory', `TTL policy ${group}.${field}`, { status: response.status, ttl, indexes: body.indexConfig?.indexes?.map((index) => `${index.queryScope}:${index.state}`) })
    if (group === 'receipts') L.assert('inventory', 'TTL policy on receipts.expiresAt is ACTIVE (firestore.indexes.json ttl: true)', ttl === 'ACTIVE', ttl)
    if (group === 'versions')
      L.assert('inventory', 'versions.expiresAt: no Firestore TTL (repo relies on cleanupV2Scenes; expiresAt indexed)', ttl === 'none' || ttl === 'ACTIVE', ttl)
  }
  const jobs = await (await fetch(`https://cloudscheduler.googleapis.com/v1/projects/${DEV_PROJECT}/locations/${REGION}/jobs`, { headers: H })).json()
  const job = (jobs.jobs ?? []).find((entry) => /cleanupV2Scenes/i.test(entry.name))
  L.note('inventory', 'cleanupV2Scenes scheduler job', job ? { schedule: job.schedule, state: job.state, lastAttemptTime: job.lastAttemptTime, status: job.status ?? 'ok' } : jobs.error?.status ?? 'not found')
  L.assert('inventory', 'cleanupV2Scenes scheduler job exists and is ENABLED', job?.state === 'ENABLED', job?.state)
}

// ---------------------------------------------------------------------------------------------
// Callables: authorization, error hygiene, latency
// ---------------------------------------------------------------------------------------------
function hygiene(section, label, outcome) {
  if (outcome.result === 'allow') return
  const text = `${outcome.message ?? ''} ${JSON.stringify(outcome.details ?? '')}`
  if (LEAK.test(text)) L.assert(section, `${label}: error is clean`, false, text.slice(0, 300))
}
async function call(section, actorLabel, actor, name, data, expected, op = name) {
  const row = await L.check(section, actorLabel, `${op}`, expected, () => actor.call(name, data))
  hygiene(section, `${actorLabel} ${op}`, { result: row.actual, message: row.message })
  return row
}
/** A raw callable request, with a valid App Check token when V2_DEV_APP_CHECK=1 (or `appCheck`). */
async function raw(name, data, token, appCheck = appCheckOn) {
  const response = await fetch(`https://${REGION}-${DEV_PROJECT}.cloudfunctions.net/${name}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(appCheck ? { 'X-Firebase-AppCheck': (await appCheckToken()).token } : {}),
    },
    body: typeof data === 'string' ? data : JSON.stringify({ data }),
  })
  return { status: response.status, body: await response.text() }
}

if (only.has('callables')) {
  console.log('\n== callables')
  const S = 'callables'
  // listSharedProjects
  await call(S, 'anon', A.anon, 'listSharedProjects', {}, 'allow', 'listSharedProjects {}')
  await call(S, 'anon', A.anon, 'listSharedProjects', { includeOwnedPolicies: true }, 'deny', 'listSharedProjects includeOwnedPolicies')
  const asEditor = await A.projEditor.call('listSharedProjects', { includeDirectBoards: true })
  const sharedP = asEditor.projects.find((project) => project.id === P)
  L.assert(S, 'project editor sees the shared project as editor', sharedP?.role === 'editor')
  L.assert(S, 'project editor gets no share policy / invitee emails', !sharedP?.sharePolicy && !JSON.stringify(asEditor).includes(users.projViewer.email.toLowerCase()))
  const asStranger = await A.stranger.call('listSharedProjects', { projectId: P })
  L.assert(S, 'stranger listSharedProjects {projectId} returns nothing', asStranger.projects.length === 0 && asStranger.boards.length === 0)
  const asInvitee = await A.viewer.call('listSharedProjects', { includeDirectBoards: true })
  L.assert(S, 'direct invitee sees the board but not the private project name', asInvitee.directBoards?.some((entry) => entry.id === B && entry.project.name === 'Shared boards'))
  // manageProject (owner only)
  await call(S, 'owner', owner, 'manageProject', { projectId: P, action: 'rename', name: 'Srv project renamed' }, 'allow', 'manageProject rename')
  for (const label of ['projEditor', 'stranger', 'anon'])
    await call(S, label, A[label], 'manageProject', { projectId: P, action: 'rename', name: 'pwned' }, 'deny', 'manageProject rename')
  await call(S, 'projEditor', A.projEditor, 'manageProject', { projectId: P, action: 'share', policy: { generalAccess: 'anyone_with_link', generalRole: 'editor' } }, 'deny', 'manageProject share')
  await call(S, 'projEditor', A.projEditor, 'manageProject', { projectId: P, action: 'delete' }, 'deny', 'manageProject delete')
  await call(S, 'owner', owner, 'manageProject', { projectId: P, action: 'bogus' }, 'invalid', 'manageProject unknown action')
  await call(S, 'owner', owner, 'manageProject', { projectId: '../x', action: 'rename', name: 'x' }, 'invalid', 'manageProject bad id')
  // manageBoardAccess (owner only)
  await call(S, 'owner', owner, 'manageBoardAccess', { boardId: B, projectId: P, action: 'capabilities' }, 'allow', 'manageBoardAccess capabilities')
  for (const label of ['editor', 'projEditor', 'stranger', 'anon'])
    await call(S, label, A[label], 'manageBoardAccess', { boardId: B, projectId: P, action: 'share', policy: { generalAccess: 'anyone_with_link', generalRole: 'editor' } }, 'deny', 'manageBoardAccess share')
  // createProjectBoard (project owner/editor)
  await call(S, 'projEditor', A.projEditor, 'createProjectBoard', { projectId: P, boardId: uuid(), name: 'by project editor' }, 'allow', 'createProjectBoard')
  for (const label of ['projViewer', 'editor', 'stranger', 'anon'])
    await call(S, label, A[label], 'createProjectBoard', { projectId: P, boardId: uuid(), name: 'x' }, 'deny', 'createProjectBoard')
  await call(S, 'projEditor', A.projEditor, 'createProjectBoard', { projectId: P, boardId: B, name: 'collide' }, ['deny', 'error', 'invalid', 'precondition'], 'createProjectBoard existing board id')
  // renameBoardV2 (owner/editor)
  for (const [label, expected] of [['owner', 'allow'], ['editor', 'allow'], ['projEditor', 'allow'], ['viewer', 'deny'], ['presenter', 'deny'], ['projViewer', 'deny'], ['stranger', 'deny'], ['anon', 'deny']])
    await call(S, label, A[label], 'renameBoardV2', { boardId: B, name: `Renamed by ${label}` }, expected, 'renameBoardV2')
  await call(S, 'editor', A.editor, 'renameBoardV2', { boardId: B, name: 'x'.repeat(600) }, 'invalid', 'renameBoardV2 600 chars')
  L.assert(S, 'rename reached boardShares and the owner metadata', (await adminGet(`boardShares/${B}`))?.boardName === 'Renamed by projEditor' && (await adminGet(`users/${owner.uid}/projects/${P}/boards/${B}`))?.name === 'Renamed by projEditor')
  // slideNotes
  const write = (actor, text, revision) => actor.call('slideNotes', { operation: 'write', boardId: B, projectId: P, slideId: 'slide-1', text, revision, mutationId: uuid() })
  await L.check(S, 'editor', 'slideNotes write', 'allow', () => write(A.editor, 'note by editor', 0))
  for (const label of ['viewer', 'presenter', 'stranger', 'anon']) await L.check(S, label, 'slideNotes write', 'deny', () => write(A[label], 'x', 1))
  for (const [label, expected] of [['owner', 'allow'], ['editor', 'allow'], ['presenter', 'allow'], ['projEditor', 'allow'], ['viewer', 'deny'], ['projViewer', 'deny'], ['stranger', 'deny'], ['anon', 'deny']])
    await call(S, label, A[label], 'slideNotes', { operation: 'list', boardId: B, projectId: P }, expected, 'slideNotes list')
  const stale = await A.owner.call('slideNotes', { operation: 'write', boardId: B, projectId: P, slideId: 'slide-1', text: 'stale', revision: 0, mutationId: uuid() })
  L.assert(S, 'slideNotes stale revision answers conflict', stale.conflict === true)
  await call(S, 'editor', A.editor, 'slideNotes', { operation: 'write', boardId: B, projectId: P, slideId: 'slide-1', text: 'x'.repeat(20001), revision: 1, mutationId: uuid() }, 'invalid', 'slideNotes oversized note')
  // migrateBoardToV2 on an existing head (read access returns the head)
  for (const [label, expected] of [['owner', 'allow'], ['editor', 'allow'], ['viewer', 'allow'], ['presenter', 'allow'], ['stranger', 'deny'], ['anon', 'deny']])
    await call(S, label, A[label], 'migrateBoardToV2', { boardId: B }, expected, 'migrateBoardToV2 (head exists)')
  await call(S, 'owner', owner, 'migrateBoardToV2', { boardId: 'a/b' }, 'invalid', 'migrateBoardToV2 bad id')

  // Raw HTTP error hygiene (what a hostile client sees)
  const token = await A.stranger.idToken()
  const cases = [
    ['migrateBoardToV2', { boardId: 123 }, token],
    ['migrateBoardToV2', { boardId: B }, null],
    ['slideNotes', { operation: 'write', boardId: B, slideId: 's', text: {}, revision: 'x', mutationId: 1 }, token],
    ['manageBoardAccess', { boardId: B }, token],
    ['manageProject', null, token],
    ['createProjectBoard', { projectId: P, boardId: B }, await A.projEditor.idToken()],
    ['renameBoardV2', { boardId: B, name: ['x'] }, token],
    ['listSharedProjects', { projectId: { $gt: '' } }, token],
    ['migrateBoardToV2', '{not json', token],
  ]
  for (const [name, data, auth] of cases) {
    const response = await raw(name, data, auth)
    const leak = LEAK.test(response.body)
    L.assert(S, `raw ${name} ${typeof data === 'string' ? 'malformed body' : JSON.stringify(data)?.slice(0, 60)} -> ${response.status}: no internals leaked`, !leak && response.status !== 200, response.body.slice(0, 200))
  }

  // Latency: first call (may be cold) vs warm median of 5
  const latency = {}
  const timed = async (name, fn) => {
    const samples = []
    for (let index = 0; index < 6; index++) {
      const started = Date.now()
      await fn()
      samples.push(Date.now() - started)
    }
    latency[name] = { first: samples[0], warmMedian: median(samples.slice(1)), warmMax: Math.max(...samples.slice(1)) }
  }
  await timed('listSharedProjects', () => A.projEditor.call('listSharedProjects', { includeDirectBoards: true }))
  await timed('slideNotes list', () => A.editor.call('slideNotes', { operation: 'list', boardId: B, projectId: P }))
  await timed('renameBoardV2', () => A.editor.call('renameBoardV2', { boardId: B, name: 'Timing' }))
  await timed('migrateBoardToV2 (existing head)', () => A.viewer.call('migrateBoardToV2', { boardId: B }))
  await timed('manageBoardAccess capabilities', () => owner.call('manageBoardAccess', { boardId: B, projectId: P, action: 'capabilities' }))
  const newBoards = []
  await timed('createProjectBoard', async () => newBoards.push((await A.projEditor.call('createProjectBoard', { projectId: P, boardId: uuid(), name: 't' })).id))
  await timed('migrateBoardToV2 (new board, first head)', async () => {
    const id = newBoards.shift()
    await A.projEditor.call('migrateBoardToV2', { boardId: id })
  })
  L.note(S, 'callable latency ms (first call of this run, then warm median/max of 5)', latency)
}

// ---------------------------------------------------------------------------------------------
// checkpointSceneHead
// ---------------------------------------------------------------------------------------------
const versionsOf = async (boardId) => Object.fromEntries((await db.collection(`sceneHeads/${boardId}/versions`).get()).docs.map((doc) => [doc.id, doc.data()]))
const ms = (value) => (value?.toMillis ? value.toMillis() : null)

if (only.has('checkpoint') || only.has('retention')) {
  console.log('\n== checkpoint trigger')
  const S = 'checkpoint'
  const C = (await createBoard(owner, P, 'Srv checkpoint')).boardId
  const migrated = await ensureHead(owner, C, P)
  L.assert(S, 'first head from migrateBoardToV2 (source none, revision 1, reason migrate)', migrated.migrated && migrated.source === 'none' && migrated.head.revision === 1)
  const r1 = await adminGet(`sceneHeads/${C}`)
  // edit after migrate: the migrated object is kept (keptBecause migrated)
  const e2 = await commit(A.projEditor, C, [rect('a', 0, 0, 2)])
  const v1 = await waitFor('versions/1', async () => (await versionsOf(C))['1'], { timeout: 90_000 })
  L.note(S, 'trigger latency: head write -> versions/1 visible', { ms: v1.ms })
  L.assert(S, 'versions/1 keptBecause migrated', v1.value.keptBecause === 'migrated', v1.value.keptBecause)
  L.assert(S, 'versions/1 expiresAt = createdAt + 30 days', ms(v1.value.expiresAt) - ms(v1.value.createdAt) === 30 * DAY, { createdAt: ms(v1.value.createdAt), expiresAt: ms(v1.value.expiresAt) })
  L.assert(S, 'versions/1 objectPath is the migrated object', v1.value.objectPath === r1.objectPath)
  // a quick second edit: the previous (unnamed, < 5 min) object is deleted, no version
  const e3 = await commit(A.projEditor, C, [rect('a', 0, 0, 3)])
  const deleted = await waitFor('rev 2 object deleted', async () => !(await exists(e2.objectPath)), { timeout: 90_000 }).catch(() => null)
  L.assert(S, 'quick re-edit: previous object deleted by the trigger', Boolean(deleted), deleted ? { ms: deleted.ms } : 'still present after 90 s')
  L.assert(S, 'quick re-edit: no versions/2', !(await versionsOf(C))['2'])
  // a note, then a named save: listed immediately with label and no expiry; the previous kept
  await owner.call('slideNotes', { operation: 'write', boardId: C, projectId: P, slideId: 'slide-1', text: 'note at milestone', revision: 0, mutationId: uuid() })
  const n4 = await commit(owner, C, [rect('a', 0, 0, 4)], { reason: 'named', label: 'Milestone 1' })
  const v4 = await waitFor('versions/4', async () => (await versionsOf(C))['4'], { timeout: 90_000 })
  L.assert(S, 'named save listed as versions/4 with label', v4.value.label === 'Milestone 1' && v4.value.keptBecause === 'named', { label: v4.value.label, keptBecause: v4.value.keptBecause, ms: v4.ms })
  L.assert(S, 'named version never expires (expiresAt null)', v4.value.expiresAt === null)
  const v3 = await waitFor('versions/3', async () => (await versionsOf(C))['3'], { timeout: 90_000 })
  L.assert(S, 'object before a named save kept (versions/3) with 30-day expiry', v3.value.keptBecause === 'named' && ms(v3.value.expiresAt) - ms(v3.value.createdAt) === 30 * DAY, v3.value.keptBecause)
  L.assert(S, 'versions/3 still points at an existing object', await exists(e3.objectPath))
  const notes4 = await A.projEditor.call('slideNotes', { operation: 'version', boardId: C, projectId: P, versionId: '4' }).catch((error) => ({ error: error.message }))
  L.assert(S, 'version notes snapshot of the named version', notes4.notes?.['slide-1'] === 'note at milestone', notes4)
  await commit(A.projEditor, C, [rect('a', 0, 0, 5)])
  await sleep(8000)
  L.assert(S, 'edit after a named save keeps the named object (not deleted)', await exists(n4.objectPath))
  L.assert(S, 'viewer lists versions through the rules', (await attempt(() => fbFs.getDocsFromServer(fbFs.collection(A.projViewer.fs, 'sceneHeads', C, 'versions')))).value?.size === 3)
  globalThis.checkpointBoard = C
}

// ---------------------------------------------------------------------------------------------
// Retention and room cleanup: the deployed cleanup code (functions/lib) run locally on test boards
// ---------------------------------------------------------------------------------------------
if (only.has('retention')) {
  console.log('\n== retention + room cleanup (library run, test board only)')
  const S = 'retention'
  const C = globalThis.checkpointBoard
  const head = await adminGet(`sceneHeads/${C}`)
  const headScene = format.decodeSceneObject(new Uint8Array((await bucket.file(head.objectPath).download())[0]))
  // room: a record the head already contains, one newer than the head, and stale presence; no sessions
  const headElement = headScene.elements[0]
  const editor = A.projEditor
  await fbDb.set(fbDb.ref(editor.db, `rooms/${C}/elements/${headElement.id}`), { version: headElement.version, versionNonce: headElement.versionNonce, data: JSON.stringify(headElement), updatedBy: editor.uid, updatedAt: fbDb.serverTimestamp() })
  await fbDb.set(fbDb.ref(editor.db, `rooms/${C}/elements/newer`), { version: 9, versionNonce: 1, data: JSON.stringify(rect('newer', 1, 1, 9)), updatedBy: editor.uid, updatedAt: fbDb.serverTimestamp() })
  const session = `s-${uuid().slice(0, 8)}`
  await fbDb.set(fbDb.ref(editor.db, `rooms/${C}/sessions/${session}`), { uid: editor.uid, joinedAt: fbDb.serverTimestamp() })
  await fbDb.set(fbDb.ref(editor.db, `rooms/${C}/presence/${session}`), { uid: editor.uid, name: 'e', color: '#000000', role: 'editor', lastSeen: fbDb.serverTimestamp() })
  await fbDb.remove(fbDb.ref(editor.db, `rooms/${C}/sessions/${session}`))
  const orphan = await adminObject(C, 1000, [rect('orphan')])
  const orphanFile = `boards/${C}/files/orphan-file`
  await bucket.file(orphanFile).save(pngBytes(), { contentType: 'image/png' })
  const before = await versionsOf(C)
  // The library uses the default Admin app; initialise it for dev (same credentials as devAdmin).
  const req = createRequire(join(repoRoot, 'functions', 'package.json'))
  const { initializeApp, applicationDefault, getApps } = req('firebase-admin/app')
  if (!getApps().some((app) => app.name === '[DEFAULT]'))
    initializeApp({ credential: applicationDefault(), projectId: DEV_PROJECT, storageBucket: DEV_BUCKET, databaseURL: DEV_RTDB })
  const { cleanupBoard } = await import(new URL('../../functions/lib/v2/cleanup-board.js', import.meta.url))
  if (!(await adminGet(`sceneHeads/${C}`))?.ownerId?.startsWith('coretest-')) throw new Error('refusing cleanup of a non-test board')
  const started = Date.now()
  const result = await cleanupBoard(C, Date.now() + 31 * DAY)
  L.note(S, 'cleanupBoard(now + 31 days) result', { ...result, ms: Date.now() - started })
  const after = await versionsOf(C)
  L.assert(S, 'expired automatic versions deleted (1 and 3)', !after['1'] && !after['3'] && before['1'] && before['3'], Object.keys(after))
  L.assert(S, 'named version kept', Boolean(after['4']))
  L.assert(S, 'expired version objects deleted', !(await exists(before['1'].objectPath)) && !(await exists(before['3'].objectPath)))
  L.assert(S, 'head object kept', await exists(head.objectPath))
  L.assert(S, 'orphan scene object (older than grace) deleted', !(await exists(orphan.objectPath)))
  L.assert(S, 'orphan image file deleted', !(await exists(orphanFile)))
  const room = (await rtdb.ref(`rooms/${C}`).get()).val() ?? {}
  L.assert(S, 'room: record contained in the head removed, newer record kept, stale presence removed', !room.elements?.[headElement.id] && Boolean(room.elements?.newer) && !room.presence?.[session], room)
}

// ---------------------------------------------------------------------------------------------
// Board and project deletion
// ---------------------------------------------------------------------------------------------
if (only.has('deletion')) {
  console.log('\n== deletion')
  const S = 'deletion'
  const D = (await createBoard(owner, P, 'Srv to delete')).boardId
  await shareBoard(owner, D, P, { members: { [users.editor.email]: 'editor' } })
  await ensureHead(owner, D, P)
  await commit(owner, D, [rect('d1')], { reason: 'named', label: 'kept' })
  await bucket.file(`boards/${D}/files/img-d`).save(pngBytes(), { contentType: 'image/png' })
  await owner.call('slideNotes', { operation: 'write', boardId: D, projectId: P, slideId: 's1', text: 'deleted board note', revision: 0, mutationId: uuid() })
  await fbDb.set(fbDb.ref(A.editor.db, `rooms/${D}/elements/r1`), { version: 1, versionNonce: 1, data: '{"id":"r1"}', updatedBy: A.editor.uid, updatedAt: fbDb.serverTimestamp() })
  await waitFor('named version on D', async () => Object.keys(await versionsOf(D)).length > 0)
  const started = Date.now()
  await owner.call('manageBoardAccess', { boardId: D, projectId: P, action: 'delete' })
  L.note(S, 'manageBoardAccess delete returned', { ms: Date.now() - started })
  await L.check(S, 'editor', 'read head of deleted board', 'deny', () => readHeadAs(A.editor, D))
  await L.check(S, 'owner', 'read head of deleted board', 'deny', () => readHeadAs(owner, D))
  await L.check(S, 'editor', 'rtdb read room of deleted board', 'deny', () => fbDb.get(fbDb.ref(A.editor.db, `rooms/${D}/elements`)))
  await L.check(S, 'editor', 'renameBoardV2 on deleted board', 'deny', () => A.editor.call('renameBoardV2', { boardId: D, name: 'x' }))
  await L.check(S, 'owner', 'slideNotes list on deleted board', 'deny', () => owner.call('slideNotes', { operation: 'list', boardId: D, projectId: P }))
  await sleep(60_000)
  const remains = {
    sceneHead: Boolean(await adminGet(`sceneHeads/${D}`)),
    versions: Object.keys(await versionsOf(D)).length,
    storageObjects: (await listObjects(`boards/${D}/`)).length,
    notes: (await db.collection(`slideNotes/${D}/notes`).get()).size,
    roomRecords: Object.keys((await rtdb.ref(`rooms/${D}/elements`).get()).val() ?? {}).length,
    boardShares: (await adminGet(`boardShares/${D}`))?.deletedAt ? 'soft-deleted' : 'live',
  }
  L.note(S, 'what remains 60 s after board deletion (soft delete; purged after the 30-day grace period)', remains)
  // Finding F3 (docs/rework/dev-security-2026-11-27.md): the purge (functions/src/v2/purge-deleted.ts,
  // daily `purgeDeletedV2Boards`) deletes the content once the grace period has passed. Verified here
  // with the operator path (the deployed library code run locally, grace 0, this test board only),
  // like `scripts/v2/purge-deleted.mjs --board <id> --older-than-days 0 --apply`.
  const purgeLib = await deletedPurgeLibrary()
  if (!(await adminGet(`boardShares/${D}`))?.ownerId?.startsWith('coretest-')) throw new Error('refusing to purge a non-test board')
  const purgeResult = await purgeLib.purgeBoard(D, { graceMs: 0 })
  L.note(S, 'operator purge of the deleted board (grace 0)', purgeResult)
  L.assert(S, 'F3: purge reports the board purged', purgeResult.status === 'purged', purgeResult)
  const afterPurge = {
    sceneHead: Boolean(await adminGet(`sceneHeads/${D}`)),
    versions: Object.keys(await versionsOf(D)).length,
    storageObjects: (await listObjects(`boards/${D}/`)).length,
    notes: (await db.collection(`slideNotes/${D}/notes`).get()).size,
    roomRecords: Object.keys((await rtdb.ref(`rooms/${D}/elements`).get()).val() ?? {}).length,
    tombstone: await adminGet(`boardShares/${D}`),
  }
  L.assert(
    S,
    'F3: purged board has no head, versions, Storage objects, notes or room records',
    !afterPurge.sceneHead && !afterPurge.versions && !afterPurge.storageObjects && !afterPurge.notes && !afterPurge.roomRecords,
    afterPurge,
  )
  L.assert(
    S,
    'F3: policy tombstone kept (owner binding, deletedAt, purgedAt) without invitee emails',
    afterPurge.tombstone?.ownerId === owner.uid && Boolean(afterPurge.tombstone?.deletedAt && afterPurge.tombstone?.purgedAt) && !JSON.stringify(afterPurge.tombstone).includes(users.editor.email),
    afterPurge.tombstone,
  )
  // A missing head reads as "not found" by design (firestore.rules); the owner gets no content.
  const ownerView = await attempt(() => readHeadAs(owner, D))
  L.assert(S, 'F3: owner reads no head for the purged board', ownerView.result !== 'allow' || ownerView.value == null, ownerView)

  const E = await createProject(owner, 'Srv project to delete')
  const EB = (await createBoard(owner, E, 'Srv board in deleted project')).boardId
  await shareProject(owner, E, { members: { [users.projViewer.email]: 'viewer' } })
  await ensureHead(owner, EB, E)
  await L.check(S, 'projViewer', 'read head before project deletion', 'allow', () => readHeadAs(A.projViewer, EB))
  const t = Date.now()
  await owner.call('manageProject', { projectId: E, action: 'delete' })
  L.note(S, 'manageProject delete returned', { ms: Date.now() - t })
  await L.check(S, 'projViewer', 'read head after project deletion', 'deny', () => readHeadAs(A.projViewer, EB))
  await L.check(S, 'owner', 'read own head after project deletion', 'deny', () => readHeadAs(owner, EB))
  await L.check(S, 'owner', 'read own board metadata after project deletion', 'deny', () => fbFs.getDocFromServer(fbFs.doc(owner.fs, 'users', owner.uid, 'projects', E, 'boards', EB)))
  await L.check(S, 'owner', 'createProjectBoard in deleted project', 'deny', () => owner.call('createProjectBoard', { projectId: E, boardId: uuid(), name: 'x' }))
  await sleep(10_000)
  L.note(S, 'what remains after project deletion', {
    sceneHead: Boolean(await adminGet(`sceneHeads/${EB}`)),
    storageObjects: (await listObjects(`boards/${EB}/`)).length,
    boardShares: (await adminGet(`boardShares/${EB}`))?.deletedAt ? 'soft-deleted' : 'live (project tombstone only)',
  })
  if ((await adminGet(`projectShares/${E}`))?.ownerId !== owner.uid || !owner.uid.startsWith('coretest-'))
    throw new Error('refusing to purge a non-test project')
  const projectPurge = await purgeLib.purgeProject(E, { graceMs: 0 })
  L.note(S, 'operator purge of the deleted project (grace 0)', { status: projectPurge.status, boards: projectPurge.boards.map((b) => [b.boardId, b.status]) })
  L.assert(S, 'F3: deleted project purged with its board', projectPurge.status === 'purged' && projectPurge.boards.some((b) => b.boardId === EB && b.status === 'purged'), projectPurge)
  L.assert(
    S,
    'F3: purged project board has no head or Storage objects; project tombstone stays',
    !(await adminGet(`sceneHeads/${EB}`)) && (await listObjects(`boards/${EB}/`)).length === 0 && Boolean((await adminGet(`projectShares/${E}`))?.purgedAt),
  )
}

/** The deployed purge library (functions/lib) on the default Admin app, initialised for dev. */
async function deletedPurgeLibrary() {
  const req = createRequire(join(repoRoot, 'functions', 'package.json'))
  const { initializeApp, applicationDefault, getApps } = req('firebase-admin/app')
  if (!getApps().some((app) => app.name === '[DEFAULT]'))
    initializeApp({ credential: applicationDefault(), projectId: DEV_PROJECT, storageBucket: DEV_BUCKET, databaseURL: DEV_RTDB })
  // firebase-functions params are read at module load by the shared code.
  process.env.FIRESTORE_FUNCTION_REGION ??= 'us-central1'
  process.env.SYNC_ACCESS_FUNCTION_REGION ??= 'us-central1'
  process.env.ASSET_ENFORCE_APP_CHECK ??= 'false'
  return import(new URL('../../functions/lib/v2/purge-deleted.js', import.meta.url))
}

// ---------------------------------------------------------------------------------------------
// Legacy (v1) migration on real infrastructure
// ---------------------------------------------------------------------------------------------
async function adminBatchSet(entries, ownerHint) {
  for (let index = 0; index < entries.length; index += 400) {
    const batch = db.batch()
    for (const [path, data] of entries.slice(index, index + 400)) {
      if (index === 0) await assertTestPath(path, ownerHint)
      batch.set(db.doc(path), data, { merge: true })
    }
    await batch.commit()
  }
}
function legacyScene(count, { files = {}, images = [], variant = 0 } = {}) {
  const elements = []
  for (let index = 0; index < count; index++) {
    const element = rectangle(`el-${index}`, (index % 60) * 130, Math.floor(index / 60) * 90, { index: `a${index}`, version: 3 + (index < variant ? 1 : 0) })
    if (index < variant) element.x += 5
    elements.push(element)
  }
  for (const [index, fileId] of images.entries())
    elements.push({ ...rectangle(`img-${fileId}`, -400, index * 300, { index: `Z${index}` }), type: 'image', fileId, status: 'saved', scale: [1, 1] })
  return { elements, appState: { viewBackgroundColor: '#fafafa', gridSize: 20, theme: 'light' }, files }
}
/** v1 chunked revisions (content-addressed chunks, paged manifest) as legacy-scene-read.ts reads them. */
async function seedChunked({ ownerId, projectId, boardId, revisions, headNotes }) {
  const chunkEntries = new Map()
  const entries = []
  const ids = []
  for (const [index, revision] of revisions.entries()) {
    const revisionId = `rev_${index}`
    ids.push(revisionId)
    const { chunks, references, candidateDigest } = packLegacyScene(revision.scene, { generation: 1, recordsPerChunk: 12 })
    for (const chunk of chunks) chunkEntries.set(chunk.chunkId, [`boardScenes/${boardId}/chunks/${chunk.chunkId}`, { payload: chunk.payload, digest: chunk.digest, generation: 1, kind: 'records' }])
    entries.push([`boardScenes/${boardId}/revisions/${revisionId}/pages/000000`, { references }])
    entries.push([`boardScenes/${boardId}/revisions/${revisionId}`, { generation: 1, sceneFormatVersion: 1, pageCount: 1, chunkCount: chunks.length, candidateDigest }])
    let notesRevisionId = null
    if (revision.notes) {
      notesRevisionId = `notes_${index}`
      const snapshot = Object.fromEntries(Object.entries(revision.notes).map(([slide, text]) => [slide, { text, revision: 1, updatedAt: '2026-11-01T00:00:00.000Z' }]))
      entries.push([`boardScenes/${boardId}/noteRevisions/${notesRevisionId}/pages/000000`, { notes: snapshot }])
      entries.push([`boardScenes/${boardId}/noteRevisions/${notesRevisionId}`, { pageCount: 1, createdAt: nowIso() }])
    }
    if (index === revisions.length - 1) continue
    const notesRef = notesRevisionId ? { notesRevisionId } : {}
    entries.push([`boardScenes/${boardId}/versions/entry_${index}`, {
      sceneRevisionId: revisionId,
      sceneGeneration: 1,
      serverCreatedAt: Timestamp.fromDate(revision.createdAt),
      expiresAt: Timestamp.fromMillis(revision.createdAt.getTime() + 30 * DAY),
      actorUid: ownerId,
      ...notesRef,
    }])
    if (revision.named)
      entries.push([`boardScenes/${boardId}/versions/named_${index}`, { kind: 'named', revisionId, generation: 1, name: revision.named, createdAt: Timestamp.fromDate(revision.createdAt), createdBy: ownerId, ...notesRef }])
  }
  if (headNotes) {
    const snapshot = Object.fromEntries(Object.entries(headNotes).map(([slide, text]) => [slide, { text, revision: 1, updatedAt: '2026-11-01T00:00:00.000Z' }]))
    entries.push([`boardScenes/${boardId}/noteRevisions/notes_head/pages/000000`, { notes: snapshot }])
    entries.push([`boardScenes/${boardId}/noteRevisions/notes_head`, { pageCount: 1, createdAt: nowIso() }])
  }
  // Head first (marks ownership for assertTestPath), then the tree.
  await adminSet(`boardScenes/${boardId}`, { ownerId, projectId, headRevisionId: ids.at(-1), generation: 1, historyProtocolVersion: 1, restoreFence: 0, ...(headNotes ? { notesRevisionId: 'notes_head' } : {}) }, ownerId)
  await adminBatchSet([...chunkEntries.values(), ...entries], ownerId)
  return { ids, chunkCount: chunkEntries.size }
}
async function headObject(boardId) {
  const head = await adminGet(`sceneHeads/${boardId}`)
  return { head, scene: format.decodeSceneObject(new Uint8Array((await bucket.file(head.objectPath).download())[0])) }
}
const canonical = (element) => format.canonicalStringify(element)
/**
 * The migrated list equals the legacy list element by element and in order, except `index`: the
 * fixture gives every element 'a0' (as some v1 boards had), and the migration re-keys such a list in
 * list order (indicesInListOrder) so the new client, which sorts by index, draws it as v1 did.
 */
const sameDrawing = (migrated, legacy) =>
  migrated.length === legacy.length &&
  migrated.every((element, position) => canonical({ ...element, index: null }) === canonical({ ...legacy[position], index: null })) &&
  migrated.every((element, position) => typeof element.index === 'string' && (position === 0 || migrated[position - 1].index < element.index))

if (only.has('migration')) {
  console.log('\n== legacy migration')
  const S = 'migration'
  const LP = await createProject(owner, 'Srv legacy project')
  const LG1 = (await createBoard(owner, LP, 'Legacy chunked 3000')).boardId
  const LG2 = (await createBoard(owner, LP, 'Legacy chunked small')).boardId
  const EMB = (await createBoard(owner, LP, 'Legacy embedded')).boardId
  await shareBoard(owner, LG1, LP, { members: { [users.editor.email]: 'editor', [users.viewer.email]: 'viewer' } })
  await shareBoard(owner, EMB, LP, { members: { [users.editor.email]: 'editor', [users.viewer.email]: 'viewer' } })

  // Images: two in the legacy asset root, one embedded data URL.
  const imageIds = ['legacyimg1', 'legacyimg2', 'legacyimg3']
  const assetBytes = { legacyimg1: pngBytes(), legacyimg2: Buffer.concat([pngBytes(), Buffer.from([0])]) }
  for (const id of ['legacyimg1', 'legacyimg2']) {
    const path = `users/${owner.uid}/boards/${LG1}/assets/${id}`
    await assertTestPath(path)
    await bucket.file(path).save(assetBytes[id], { contentType: 'image/png' })
  }
  const files = {
    legacyimg1: { id: 'legacyimg1', mimeType: 'image/png', storagePath: `users/${owner.uid}/boards/${LG1}/assets/legacyimg1`, created: 1 },
    legacyimg2: { id: 'legacyimg2', mimeType: 'image/png', storagePath: `users/${owner.uid}/boards/${LG1}/assets/legacyimg2`, created: 1 },
    legacyimg3: { id: 'legacyimg3', mimeType: 'image/png', dataURL: `data:image/png;base64,${pngBytes().toString('base64')}`, created: 1 },
  }
  const now = Date.now()
  const revisions = [
    { scene: legacyScene(2990, { files, images: imageIds, variant: 1 }), createdAt: new Date(now - 10 * DAY) },
    { scene: legacyScene(2995, { files, images: imageIds, variant: 2 }), createdAt: new Date(now - 9 * DAY) },
    { scene: legacyScene(2997, { files, images: imageIds, variant: 3 }), createdAt: new Date(now - 5 * DAY), named: 'Legacy milestone', notes: { 'slide-1': 'milestone note' } },
    { scene: legacyScene(2997, { files, images: imageIds, variant: 4 }), createdAt: new Date(now - 2 * DAY) },
    { scene: legacyScene(2997, { files, images: imageIds, variant: 5 }), createdAt: new Date(now - 60 * 60 * 1000) },
    { scene: legacyScene(2997, { files, images: imageIds, variant: 6 }) },
  ]
  const headNotes = { 'slide-1': 'current legacy note', 'slide-2': 'second slide note' }
  let t = Date.now()
  const seeded = await seedChunked({ ownerId: owner.uid, projectId: LP, boardId: LG1, revisions, headNotes })
  L.note(S, 'seeded chunked legacy board', { elements: revisions.at(-1).scene.elements.length, revisions: revisions.length, chunks: seeded.chunkCount, ms: Date.now() - t })
  await seedChunked({ ownerId: owner.uid, projectId: LP, boardId: LG2, revisions: [{ scene: legacyScene(50), createdAt: new Date(now - DAY) }, { scene: legacyScene(60) }] })
  const embScene = legacyScene(200, { files: { embimg: { id: 'embimg', mimeType: 'image/png', dataURL: `data:image/png;base64,${pngBytes().toString('base64')}`, created: 1 } }, images: ['embimg'] })
  await adminSet(`users/${owner.uid}/projects/${LP}/boards/${EMB}`, { scene: embScene })

  // v2NoLegacyContent: no client head over legacy content
  const createHeadOver = (actor, boardId) =>
    fbFs.setDoc(fbFs.doc(actor.fs, 'sceneHeads', boardId), {
      formatVersion: 3, ownerId: owner.uid, projectId: LP, revision: 1, objectPath: format.sceneObjectPath(boardId, 1, uuid()),
      sha256: 'c'.repeat(64), sizeBytes: 10, elementCount: 0, updatedAt: fbFs.serverTimestamp(), updatedBy: actor.uid, reason: 'edit', label: null,
    })
  await L.check(S, 'editor', 'client head create over chunked legacy board', 'deny', () => createHeadOver(A.editor, LG1))
  await L.check(S, 'owner', 'client head create over chunked legacy board', 'deny', () => createHeadOver(owner, LG1))
  await L.check(S, 'editor', 'client head create over embedded legacy board', 'deny', () => createHeadOver(A.editor, EMB))
  await L.check(S, 'owner', 'client head create over embedded legacy board', 'deny', () => createHeadOver(owner, EMB))
  // strangers cannot migrate (and must not create a head)
  await L.check(S, 'stranger', 'migrateBoardToV2 legacy board', 'deny', () => A.stranger.call('migrateBoardToV2', { boardId: LG1, projectId: LP }))
  await L.check(S, 'anon', 'migrateBoardToV2 legacy board', 'deny', () => A.anon.call('migrateBoardToV2', { boardId: LG1 }))
  L.assert(S, 'no head after refused migrations', !(await adminGet(`sceneHeads/${LG1}`)))

  // concurrent migration of LG1 by the editor and the viewer
  t = Date.now()
  // A dropped connection (the SDK reports `internal` with status 0, while the server answered 200;
  // seen 2026-11-29 behind a busy proxy) is retried once: migration is idempotent, so the retry must
  // still return the same head. The note records any retry.
  const migrateConcurrently = async (actor) => {
    const first = await attempt(() => actor.call('migrateBoardToV2', { boardId: LG1, projectId: LP }))
    if (first.result !== 'error' || first.code !== 'functions/internal') return first
    const again = await attempt(() => actor.call('migrateBoardToV2', { boardId: LG1, projectId: LP }))
    return { ...again, retriedAfter: first.message }
  }
  const [byEditor, byViewer] = await Promise.all([migrateConcurrently(A.editor), migrateConcurrently(A.viewer)])
  L.note(S, 'concurrent migration (editor + viewer) of the 3,000-element board', { ms: Date.now() - t, editor: { result: byEditor.result, ms: byEditor.ms, migrated: byEditor.value?.migrated, msg: byEditor.message, retriedAfter: byEditor.retriedAfter }, viewer: { result: byViewer.result, ms: byViewer.ms, migrated: byViewer.value?.migrated, msg: byViewer.message, retriedAfter: byViewer.retriedAfter } })
  L.assert(S, 'both concurrent calls succeed', byEditor.result === 'allow' && byViewer.result === 'allow')
  L.assert(S, 'exactly one concurrent call migrated', [byEditor, byViewer].filter((r) => r.value?.migrated).length === 1)
  L.assert(S, 'both calls return the same head', byEditor.value?.head?.objectPath === byViewer.value?.head?.objectPath && Boolean(byEditor.value?.head?.objectPath))
  const winner = [byEditor, byViewer].find((r) => r.value?.migrated)?.value
  L.note(S, 'migration report', winner && { source: winner.source, revision: winner.head.revision, versionsMigrated: winner.versionsMigrated, versionsFailed: winner.versionsFailed, skipped: winner.versionsSkippedForTime, files: winner.files, droppedFields: winner.droppedFields })
  const again = await owner.call('migrateBoardToV2', { boardId: LG1, projectId: LP })
  L.assert(S, 'idempotent: owner re-call returns the same head, migrated false', again.migrated === false && again.head.objectPath === byEditor.value?.head?.objectPath)

  const { head, scene } = await headObject(LG1)
  const legacyHead = revisions.at(-1).scene
  L.assert(S, 'head: reason migrate, owner/project binding, revision K+1', head.reason === 'migrate' && head.ownerId === owner.uid && head.projectId === LP && head.revision === 6, { reason: head.reason, revision: head.revision })
  L.assert(S, `head: ${legacyHead.elements.length} elements, equal to the legacy head in list order`, sameDrawing(scene.elements, legacyHead.elements))
  L.assert(S, 'head: persisted appState subset only', format.canonicalStringify(scene.appState) === format.canonicalStringify({ viewBackgroundColor: '#fafafa', theme: 'light' }), scene.appState)
  L.assert(S, 'head: file metadata without storagePath/dataURL, all three file ids', imageIds.every((id) => scene.files[id] && !scene.files[id].dataURL && !scene.files[id].storagePath) && imageIds.every((id) => scene.fileIds.includes(id)))
  for (const id of imageIds) {
    const path = `boards/${LG1}/files/${id}`
    const present = await exists(path)
    const bytes = present ? (await bucket.file(path).download())[0] : null
    const expected = assetBytes[id] ?? pngBytes()
    L.assert(S, `image ${id} copied byte-equal`, present && Buffer.compare(bytes, expected) === 0)
  }
  const versions = await versionsOf(LG1)
  L.assert(S, 'five legacy history entries became versions 1..5', JSON.stringify(Object.keys(versions).sort((a, b) => a.localeCompare(b))) === JSON.stringify(['1', '2', '3', '4', '5']), Object.keys(versions))
  const namedVersion = Object.values(versions).find((version) => version.reason === 'named')
  L.assert(S, 'named legacy version: label kept, no expiry', namedVersion?.label === 'Legacy milestone' && namedVersion?.expiresAt === null, namedVersion && { label: namedVersion.label, expiresAt: namedVersion.expiresAt })
  for (const [revision, version] of Object.entries(versions)) {
    const legacy = revisions[Number(revision) - 1]
    const object = format.decodeSceneObject(new Uint8Array((await bucket.file(version.objectPath).download())[0]))
    const okElements = sameDrawing(object.elements, legacy.scene.elements)
    const expiryOk = version.reason === 'named' ? version.expiresAt === null : ms(version.expiresAt) === legacy.createdAt.getTime() + 30 * DAY
    L.assert(S, `version ${revision}: content equals legacy revision, createdAt and expiry kept`, okElements && ms(version.createdAt) === legacy.createdAt.getTime() && expiryOk, { elements: object.elements.length })
  }
  const objects = await listObjects(`boards/${LG1}/scenes/`)
  L.assert(S, 'no orphan scene objects from the losing concurrent migration', objects.length === 6, { objects: objects.length })
  const notes = await A.editor.call('slideNotes', { operation: 'list', boardId: LG1, projectId: LP })
  L.assert(S, 'current speaker notes migrated', JSON.stringify(notes.notes) === JSON.stringify(headNotes), notes.notes)
  const namedRevision = Object.entries(versions).find(([, version]) => version.reason === 'named')?.[0]
  const versionNotes = await owner.call('slideNotes', { operation: 'version', boardId: LG1, projectId: LP, versionId: namedRevision })
  L.assert(S, 'named version notes migrated', versionNotes.notes?.['slide-1'] === 'milestone note', versionNotes.notes)
  L.assert(S, 'legacy documents left untouched', (await adminGet(`boardScenes/${LG1}`))?.headRevisionId === 'rev_5')
  await L.check(S, 'viewer', 'reads migrated head through the rules', 'allow', () => readHeadAs(A.viewer, LG1))

  // owner migrates the small chunked board; viewer migrates the embedded one
  t = Date.now()
  const small = await owner.call('migrateBoardToV2', { boardId: LG2, projectId: LP })
  L.assert(S, 'owner migrates a chunked board (source chunked, 1 version)', small.migrated && small.source === 'chunked' && small.versionsMigrated === 1, { ms: Date.now() - t, source: small.source, versions: small.versionsMigrated })
  t = Date.now()
  const embedded = await A.viewer.call('migrateBoardToV2', { boardId: EMB, projectId: LP })
  L.assert(S, 'viewer migrates an embedded (never-chunked) board', embedded.migrated && embedded.source === 'embedded', { ms: Date.now() - t, source: embedded.source, files: embedded.files })
  const emb = await headObject(EMB)
  L.assert(S, 'embedded: elements equal, data-URL image copied', sameDrawing(emb.scene.elements, embScene.elements) && (await exists(`boards/${EMB}/files/embimg`)))
  await L.check(S, 'editor', 'CAS edit on the migrated embedded board', 'allow', async () => {
    const current = await adminGet(`sceneHeads/${EMB}`)
    const write = await adminObject(EMB, current.revision + 1, [rect('after-migrate')])
    return commitHead(A.editor, EMB, current.revision, write)
  })
}

L.write()
await closeAll()
// Non-zero when any check did not behave as expected, so runners and CI can gate on it.
const { total, passed } = L.summary()
process.exit(passed === total ? 0 : 1)
