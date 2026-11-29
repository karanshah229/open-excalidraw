/**
 * Project-id claims (functions/src/v2/project-claims.ts) and the Track B security decisions, on
 * the emulators (phase A, functions in-process; triggers invoked with .run() where the real system
 * fires them).
 *
 * (a) First owner wins: the create trigger claims a project id for its owner; manageProject and
 *     createProjectBoard require the claim, so a stranger who learns the id of a project with no
 *     shared or saved boards can neither share nor delete it, and the owner still can.
 * (b) Lazy claims (trigger lag, legacy projects) only for unambiguous ids.
 * (c) Backfill: dry run writes nothing, --apply gives a contested id to the first owner, re-runs
 *     are idempotent; the claim owner then replaces a squatter policy published before claims.
 * (d) Rules: clients cannot read or write projectClaims; F5 (missing projectShares readable only
 *     by its owner); F4 (image uploads limited to Excalidraw's image types, SVG kept).
 * (e) listSharedProjects `directBoards` contract (boards shared directly with the invitee).
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, test } from 'node:test'
import {
  PROJECT,
  clientGet,
  clientList,
  clientUpload,
  clientWrite,
  db,
  functionsModule,
  idToken,
  repoRoot,
  rtdb,
  seedBoard,
  unique,
  v2,
} from './helpers.mjs'

const access = await functionsModule('project-access')
const claims = await v2('project-claims')
const script = join(repoRoot, 'scripts', 'v2', 'backfill-project-claims.mjs')
const { parseArgs, PRODUCTION_PROJECT } = await import(pathToFileURL(script).href)

const NOW = '2026-11-28T00:00:00.000Z'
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
  assert.ok(result.status === 200, `${message}: expected 200, got ${result.status} ${JSON.stringify(result.body ?? '')}`)
const denied = (result, message) =>
  assert.ok([401, 403].includes(result.status), `${message}: expected denial, got ${result.status} ${JSON.stringify(result.body ?? '')}`)
const email = (label) => `${unique(label)}@example.com`.toLowerCase()
const user = (label, mail = email(label)) => {
  const uid = unique(label)
  return { uid, email: mail, token: idToken(uid, { email: mail }) }
}
const claimOf = async (projectId) => (await db.doc(`projectClaims/${projectId}`).get()).data()
const policyOf = async (projectId) => (await db.doc(`projectShares/${projectId}`).get()).data()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** The owner's private project, as the client's workspace sync writes it. Optionally fires the create trigger. */
async function ownerProject(ownerId = unique('owner'), projectId = unique('project'), { trigger = true } = {}) {
  await db.doc(`users/${ownerId}/projects/${projectId}`).set({ id: projectId, ownerId, name: 'Project', createdAt: NOW, updatedAt: NOW })
  if (trigger) await claims.claimProjectOnCreate.run({ params: { ownerId, projectId } })
  return { ownerId, projectId }
}
/** An active board in the owner's project, published by the real board-metadata trigger. */
async function ownerBoard(ownerId, projectId, name = 'Board') {
  const boardId = unique('board')
  await db
    .doc(`users/${ownerId}/projects/${projectId}/boards/${boardId}`)
    .set({ id: boardId, projectId, name, active: true, createdAt: NOW, updatedAt: NOW })
  await access.publishProjectBoard.run({ params: { ownerId, projectId, boardId } })
  return boardId
}
/** The attacker reuses a learned project id in its own namespace (the rules allow any id). */
async function squatProjectDoc(attacker, projectId) {
  ok(
    await clientWrite(
      `users/${attacker.uid}/projects/${projectId}`,
      attacker.token,
      { id: projectId, ownerId: attacker.uid, name: 'Mine', createdAt: NOW },
      { exists: false, serverTime: [] },
    ),
    'attacker creates a private project with the learned id',
  )
}
const linkEditor = { generalAccess: 'anyone_with_link', generalRole: 'editor', collaborators: {} }

void describe('(a) first owner wins', () => {
  void test('the create trigger claims the id; a later project of the same id by someone else does not take it', async () => {
    const { ownerId, projectId } = await ownerProject()
    const claim = await claimOf(projectId)
    assert.deepEqual([claim.ownerId, claim.projectId, claim.source], [ownerId, projectId, 'trigger'])
    const attacker = user('attacker')
    await squatProjectDoc(attacker, projectId)
    await claims.claimProjectOnCreate.run({ params: { ownerId: attacker.uid, projectId } })
    assert.equal((await claimOf(projectId)).ownerId, ownerId, 'the first owner keeps the claim')
    assert.deepEqual(await claims.claimProject(projectId, ownerId, 'callable'), { ownerId, created: false }, 'idempotent')
    assert.deepEqual(await claims.claimProject(projectId, attacker.uid, 'callable'), { ownerId, created: false })
    // Concurrent triggers for a fresh id agree on one owner.
    const fresh = unique('project')
    const other = unique('owner')
    await ownerProject(ownerId, fresh, { trigger: false })
    await ownerProject(other, fresh, { trigger: false })
    const results = await Promise.all([
      claims.claimProject(fresh, ownerId, 'trigger'),
      claims.claimProject(fresh, other, 'trigger'),
    ])
    assert.equal(results.filter((result) => result.created).length, 1, 'exactly one claim created')
    assert.equal(results[0].ownerId, results[1].ownerId, 'both see the same owner')
  })

  void test('a stranger who learns an unshared, unsaved project id cannot share or delete it; the owner still can', async () => {
    const victim = await ownerProject()
    const { projectId } = victim
    const attacker = user('attacker')
    await squatProjectDoc(attacker, projectId)
    await assert.rejects(
      call(access.manageProject, attacker.uid, { projectId, action: 'share', policy: linkEditor, expectedRevision: 0 }, attacker.email),
      rejectsWith('permission-denied'),
      'attacker share',
    )
    await assert.rejects(
      call(access.manageProject, attacker.uid, { projectId, action: 'delete' }, attacker.email),
      rejectsWith('permission-denied'),
      'attacker delete',
    )
    await assert.rejects(
      call(access.manageProject, attacker.uid, { projectId, action: 'rename', name: 'Mine' }, attacker.email),
      rejectsWith('permission-denied'),
      'attacker rename',
    )
    await assert.rejects(
      call(access.createProjectBoard, attacker.uid, { projectId, boardId: unique('board'), name: 'x' }, attacker.email),
      rejectsWith('permission-denied'),
      'attacker adds a board',
    )
    assert.equal(await policyOf(projectId), undefined, 'no policy was published')

    // The owner shares (after the attacker's attempts) ...
    const editor = user('editor')
    const shared = await call(access.manageProject, victim.ownerId, {
      projectId,
      action: 'share',
      policy: { generalAccess: 'restricted', generalRole: 'viewer', collaborators: { [editor.email]: { role: 'editor' } } },
      expectedRevision: 0,
    })
    assert.equal(shared.policy.ownerId, victim.ownerId)
    // ... the invited editor adds a board (the policy owner holds the claim) ...
    const board = await call(access.createProjectBoard, editor.uid, { projectId, boardId: unique('board'), name: 'By editor' }, editor.email)
    assert.equal((await db.doc(`boardShares/${board.id}`).get()).data().ownerId, victim.ownerId)
    // ... and the owner deletes the project. The claim stays, so the id cannot be re-used.
    await call(access.manageProject, victim.ownerId, { projectId, action: 'delete' })
    assert.ok((await policyOf(projectId)).deletedAt, 'project policy tombstoned by its owner')
    assert.equal((await claimOf(projectId)).ownerId, victim.ownerId, 'claim kept after delete')
    await assert.rejects(
      call(access.manageProject, attacker.uid, { projectId, action: 'share', policy: linkEditor }, attacker.email),
      rejectsWith('permission-denied'),
      'still refused after the delete',
    )
  })
})

void describe('(b) lazy claims', () => {
  void test('without a claim the first manage call claims an unambiguous id, never one other owners use', async () => {
    // Trigger lag: the owner shares before the create trigger ran.
    const fresh = await ownerProject(undefined, undefined, { trigger: false })
    await call(access.manageProject, fresh.ownerId, { projectId: fresh.projectId, action: 'share', policy: linkEditor })
    assert.deepEqual([(await claimOf(fresh.projectId)).ownerId, (await claimOf(fresh.projectId)).source], [fresh.ownerId, 'callable'])

    // Legacy project with a saved board and no claim: a squatter is refused and claims nothing.
    const legacy = await ownerProject(undefined, undefined, { trigger: false })
    await ownerBoard(legacy.ownerId, legacy.projectId)
    const attacker = user('attacker')
    await squatProjectDoc(attacker, legacy.projectId)
    await claims.claimProjectOnCreate.run({ params: { ownerId: attacker.uid, projectId: legacy.projectId } })
    await assert.rejects(
      call(access.manageProject, attacker.uid, { projectId: legacy.projectId, action: 'share', policy: linkEditor }, attacker.email),
      rejectsWith('permission-denied'),
    )
    assert.equal(await claimOf(legacy.projectId), undefined, 'no claim for the squatter')
    await call(access.manageProject, legacy.ownerId, { projectId: legacy.projectId, action: 'rename', name: 'Renamed' })
    assert.equal((await claimOf(legacy.projectId)).ownerId, legacy.ownerId, 'the owner claims it on first use')
  })
})

function runScript(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { cwd: repoRoot, env: process.env })
    let output = ''
    child.stdout.on('data', (chunk) => (output += chunk))
    child.stderr.on('data', (chunk) => (output += chunk))
    child.on('exit', (code) => resolve({ code, output }))
  })
}

void describe('(c) backfill', () => {
  void test('script arguments: explicit project, production guard, dry run by default', () => {
    assert.throws(() => parseArgs([]), /--project <id> is required/)
    assert.throws(() => parseArgs(['--project', PRODUCTION_PROJECT]), /refusing to run against production/)
    assert.equal(parseArgs(['--project', PRODUCTION_PROJECT, '--i-understand-production']).apply, false, 'still a dry run')
    assert.equal(parseArgs(['--project', 'demo-x']).apply, false)
    assert.equal(parseArgs(['--project', 'demo-x', '--apply']).apply, true)
    assert.deepEqual(parseArgs(['--project', 'demo-x', '--project-id', 'a', '--project-id', 'b']).projectIds, ['a', 'b'])
    assert.throws(() => parseArgs(['--project', 'demo-x', '--project-id', 'a/b']), /invalid project id/)
    assert.throws(() => parseArgs(['--project', 'demo-x', '--bogus']), /unknown argument/)
  })

  void test('dry run writes nothing; apply gives a contested id to the first owner; re-runs are idempotent; the owner then replaces the squatter policy', async () => {
    // A pre-claims squatter state: the victim's project (first), then the attacker's project with
    // the same id and a project policy it published before claims existed.
    const victim = await ownerProject(undefined, undefined, { trigger: false })
    const { projectId } = victim
    const boardId = await ownerBoard(victim.ownerId, projectId)
    await sleep(30)
    const attacker = user('attacker')
    await squatProjectDoc(attacker, projectId)
    await db.doc(`projectShares/${projectId}`).set({
      projectId,
      ownerId: attacker.uid,
      name: 'Mine',
      generalAccess: 'anyone_with_link',
      generalRole: 'editor',
      invitedEmails: [attacker.email],
      collaborators: { [attacker.email]: { email: attacker.email, role: 'editor' } },
      accessRevision: 5,
      pending: false,
    })
    await access.mirrorProjectAccess.run({ params: { projectId } })
    await access.syncProjectShareView.run({ params: { projectId } })
    const single = await ownerProject(undefined, undefined, { trigger: false })
    const ids = [projectId, single.projectId]

    // Before the backfill the owner is refused (a foreign policy makes the id ambiguous).
    await assert.rejects(
      call(access.manageProject, victim.ownerId, { projectId, action: 'share', policy: linkEditor }),
      rejectsWith('permission-denied'),
    )

    const dry = await claims.backfillProjectClaims({ projectIds: ids })
    assert.deepEqual([dry.wouldClaim, dry.claimed, dry.contested], [2, 0, 1])
    const contested = dry.entries.find((entry) => entry.projectId === projectId)
    assert.deepEqual([contested.status, contested.ownerId, contested.owners], ['would-claim', victim.ownerId, [victim.ownerId, attacker.uid]])
    assert.equal(await claimOf(projectId), undefined, 'dry run wrote nothing')
    assert.equal(await claimOf(single.projectId), undefined, 'dry run wrote nothing')

    const scriptDry = await runScript(['--project', PROJECT, '--project-id', projectId, '--project-id', single.projectId])
    assert.equal(scriptDry.code, 0, scriptDry.output)
    assert.match(scriptDry.output, /mode=dry-run/)
    assert.match(scriptDry.output, new RegExp(`would-claim\\s+${projectId} owner=${victim.ownerId} CONTESTED`))
    assert.equal(await claimOf(projectId), undefined, 'script dry run wrote nothing')

    const applied = await runScript(['--project', PROJECT, '--apply', '--project-id', projectId, '--project-id', single.projectId])
    assert.equal(applied.code, 0, applied.output)
    assert.match(applied.output, new RegExp(`claimed\\s+${projectId} owner=${victim.ownerId} CONTESTED`))
    assert.match(applied.output, new RegExp(`claimed\\s+${single.projectId} owner=${single.ownerId}`))
    assert.deepEqual([(await claimOf(projectId)).ownerId, (await claimOf(projectId)).source], [victim.ownerId, 'backfill'])
    assert.equal((await claimOf(single.projectId)).ownerId, single.ownerId)

    const again = await claims.backfillProjectClaims({ apply: true, projectIds: ids })
    assert.deepEqual([again.claimed, again.alreadyClaimed, again.failed], [0, 2, 0], 'idempotent')
    assert.equal((await claimOf(projectId)).ownerId, victim.ownerId, 'unchanged')

    // The claim owner shares: the squatter policy is replaced by the owner's (revision keeps rising).
    const editor = user('editor')
    const shared = await call(access.manageProject, victim.ownerId, {
      projectId,
      action: 'share',
      policy: { generalAccess: 'restricted', generalRole: 'viewer', collaborators: { [editor.email]: { role: 'viewer' } } },
      expectedRevision: 0,
    })
    const policy = await policyOf(projectId)
    assert.equal(policy.ownerId, victim.ownerId)
    assert.equal(policy.generalAccess, 'restricted', 'nothing of the squatter policy is kept')
    assert.deepEqual(policy.invitedEmails, [editor.email])
    assert.ok(policy.accessRevision > 5, 'access revision keeps increasing')
    assert.equal(shared.policy.ownerId, victim.ownerId)
    const mirror = (await rtdb.ref(`projectAccess/${projectId}`).get()).val()
    assert.deepEqual([mirror.ownerId, mirror.publicRead, mirror.readerEmails], [victim.ownerId, false, `|${editor.email}|`])
    assert.equal((await db.doc(`projectShareViews/${projectId}`).get()).data().ownerId, victim.ownerId)
    const stored = (await db.doc(`storageAccess/${boardId}`).get()).data()
    assert.deepEqual(stored.readerEmails, [editor.email], 'the owner board now inherits the owner policy')

    await assert.rejects(
      call(access.manageProject, attacker.uid, { projectId, action: 'share', policy: linkEditor }, attacker.email),
      rejectsWith('permission-denied'),
    )
    await assert.rejects(call(access.manageProject, attacker.uid, { projectId, action: 'delete' }, attacker.email), rejectsWith('permission-denied'))
    await call(access.manageProject, victim.ownerId, { projectId, action: 'delete' })
    assert.ok((await policyOf(projectId)).deletedAt)
  })
})

void describe('(d) rules', () => {
  void test('no client can read, list or write projectClaims', async () => {
    const { ownerId, projectId } = await ownerProject()
    const owner = { uid: ownerId, token: idToken(ownerId) }
    const stranger = user('stranger')
    for (const [who, label] of [
      [owner, 'owner'],
      [stranger, 'stranger'],
    ]) {
      denied(await clientGet(`projectClaims/${projectId}`, who.token), `${label} get`)
      denied(await clientList('projectClaims', who.token), `${label} list`)
      denied(await clientWrite(`projectClaims/${projectId}`, who.token, { ownerId: who.uid, projectId }, { serverTime: [] }), `${label} overwrite`)
      denied(
        await clientWrite(`projectClaims/${unique('project')}`, who.token, { ownerId: who.uid }, { exists: false, serverTime: [] }),
        `${label} create`,
      )
    }
    denied(await clientGet(`projectClaims/${projectId}`, undefined), 'unauthenticated get')
    assert.equal((await claimOf(projectId)).ownerId, ownerId, 'unchanged')
  })

  void test('F5 (accepted): a missing projectShares document stays readable; an existing one is owner-only', async () => {
    // The stricter rule froze every listener of non-owner pages on real Firebase (see firestore.rules).
    const { ownerId, projectId } = await ownerProject()
    const owner = idToken(ownerId)
    const stranger = user('stranger').token
    assert.equal((await clientGet(`projectShares/${projectId}`, owner)).status, 404, 'owner: allowed, not found')
    assert.equal((await clientGet(`projectShares/${projectId}`, stranger)).status, 404, 'stranger, missing policy')
    assert.equal((await clientGet(`projectShares/${unique('project')}`, stranger)).status, 404, 'stranger, unknown id')
    await call(access.manageProject, ownerId, { projectId, action: 'share', policy: { generalAccess: 'restricted', collaborators: {} } })
    ok(await clientGet(`projectShares/${projectId}`, owner), 'owner, existing policy')
    denied(await clientGet(`projectShares/${projectId}`, stranger), 'stranger, existing policy')
    // Accepted residual (documented in dev-security-2026-11-27.md): the PII-free view still tells
    // "no policy" (not found) from "policy you cannot read" (denied); board readers need it.
    const other = await ownerProject()
    assert.equal((await clientGet(`projectShareViews/${other.projectId}`, stranger)).status, 404)
    denied(await clientGet(`projectShareViews/${projectId}`, stranger), 'restricted policy view')
  })

  void test('F4: image uploads accept Excalidraw image types (SVG included) and nothing else', async () => {
    const editorMail = email('editor')
    const board = await seedBoard({ members: { [editorMail]: 'editor' } })
    const editor = idToken(unique('editor'), { email: editorMail })
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>')
    const path = () => `boards/${board.boardId}/files/${unique('f')}`
    for (const type of ['image/svg+xml', 'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/x-icon', 'image/avif', 'image/jfif'])
      ok(await clientUpload(path(), editor, type === 'image/svg+xml' ? svg : [1, 2, 3], type), `upload ${type}`)
    for (const type of ['image/x-made-up', 'image/svg', 'image/html', 'text/html', 'application/octet-stream'])
      denied(await clientUpload(path(), editor, [1, 2, 3], type), `upload ${type}`)
  })
})

void describe('(e) listSharedProjects directBoards', () => {
  void test('lists boards shared directly with the invitee, without the parent project name', async () => {
    const owner = await ownerProject()
    const ownerUid = owner.ownerId
    const invitee = user('invitee')
    const direct = await ownerBoard(ownerUid, owner.projectId, 'Direct board')
    const linkOnly = await ownerBoard(ownerUid, owner.projectId, 'Link only')
    const removed = await ownerBoard(ownerUid, owner.projectId, 'Deleted later')
    const share = (boardId, policy) =>
      call(access.manageBoardAccess, ownerUid, { boardId, projectId: owner.projectId, action: 'share', policy })
    await share(direct, { collaborators: { [invitee.email]: { role: 'editor' } } })
    await share(linkOnly, { generalAccess: 'anyone_with_link', generalRole: 'viewer', collaborators: {} })
    await share(removed, { collaborators: { [invitee.email]: { role: 'viewer' } } })
    await call(access.manageBoardAccess, ownerUid, { boardId: removed, projectId: owner.projectId, action: 'delete' })
    // A board reached through a shared project is listed under `boards`, not `directBoards`.
    const shared = await ownerProject()
    const viaProject = await ownerBoard(shared.ownerId, shared.projectId, 'Via project')
    await call(access.manageProject, shared.ownerId, {
      projectId: shared.projectId,
      action: 'share',
      policy: { collaborators: { [invitee.email]: { role: 'viewer' } } },
    })
    await call(access.manageBoardAccess, shared.ownerId, {
      boardId: viaProject,
      projectId: shared.projectId,
      action: 'share',
      policy: { collaborators: { [invitee.email]: { role: 'editor' } } },
    })

    const result = await call(access.listSharedProjects, invitee.uid, { includeDirectBoards: true }, invitee.email)
    assert.deepEqual(result.directBoards.map((board) => board.id), [direct])
    const [entry] = result.directBoards
    assert.equal(entry.name, 'Direct board')
    assert.equal(entry.role, 'editor')
    assert.equal(entry.projectId, owner.projectId)
    assert.equal(entry.active, true)
    assert.equal(entry.ownerId, ownerUid)
    assert.equal(entry.ownerName, 'Test User')
    assert.equal(entry.inheritProjectAccess, true)
    assert.deepEqual(
      [entry.project.id, entry.project.name, entry.project.ownerId, entry.project.isShared],
      [owner.projectId, 'Shared boards', ownerUid, true],
    )
    assert.ok(!JSON.stringify(result.directBoards).includes('"Project"'), 'the private project name is not disclosed')
    assert.deepEqual(result.boards.map((board) => board.id), [viaProject])
    assert.equal(result.boards[0].role, 'editor', 'direct role on a project board is merged there')

    const unverified = await call(access.listSharedProjects, unique('anon'), { includeDirectBoards: true })
    assert.deepEqual(unverified.directBoards, [], 'present but empty without a verified email')
    const scoped = await call(access.listSharedProjects, invitee.uid, { includeDirectBoards: true, projectId: shared.projectId }, invitee.email)
    assert.equal('directBoards' in scoped, false, 'not with a projectId')
    const plain = await call(access.listSharedProjects, invitee.uid, {}, invitee.email)
    assert.equal('directBoards' in plain, false, 'only on request')
  })
})
