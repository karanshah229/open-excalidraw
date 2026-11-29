// Exploit-verification probes for the October 2026 audit findings, re-targeted at the v2 board
// core (Phase 3: the v1 RTDB scene/presence/lobby paths, legacy Storage paths, client-written
// share policies and legacy callables are gone). Each finding reports
//   REPRODUCED  the vulnerability is present on the current tree,
//   FIXED       the current rules/functions/client refuse it.
// Every finding has an expected verdict; a different outcome is reported as CHANGED and fails
// the run, so a fix (or a regression) is noticed. Errors are INCONCLUSIVE and fail the run.
// Only synthetic data in the hard-coded local demo project. No application fixes.
// Run through tests/run-security-probes.mjs (emulators of security-e2e.firebase.json + Vite 15174).
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import { chromePath } from './helpers/platform.mjs'

const wr = createRequire(new URL('../apps/whiteboard/package.json', import.meta.url))
const ar = createRequire(new URL('../functions/package.json', import.meta.url))
const fa = wr('firebase/app'), au = wr('firebase/auth'), fs = wr('firebase/firestore'), st = wr('firebase/storage')
const aa = ar('firebase-admin/app'), af = ar('firebase-admin/firestore'), ad = ar('firebase-admin/database'), aau = ar('firebase-admin/auth')
const projectId = 'demo-whiteboard-security', base = 'http://127.0.0.1:15174'
const databaseNamespace = projectId
// The CLI loads RTDB rules into its default namespace, while Functions' demo
// database uses projectId. Install and verify the exact rules in that namespace.
const expectedRules = await readFile(new URL('../database.rules.json', import.meta.url), 'utf8')
const rulesUrl = `http://127.0.0.1:19000/.settings/rules.json?ns=${databaseNamespace}`
const installed = await fetch(rulesUrl, { method: 'PUT', headers: { Authorization: 'Bearer owner' }, body: expectedRules })
assert.equal(installed.status, 200, 'Must install repository RTDB rules before any exploit')
const loaded = await (await fetch(rulesUrl, { headers: { Authorization: 'Bearer owner' } })).json()
assert.deepEqual(loaded, JSON.parse(expectedRules), 'Emulator rules must equal repository rules')
Object.assign(process.env, {
  FIRESTORE_EMULATOR_HOST: '127.0.0.1:18080', FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:19099',
  FIREBASE_DATABASE_EMULATOR_HOST: '127.0.0.1:19000', FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:19199',
  GCLOUD_PROJECT: projectId,
  FIREBASE_CONFIG: JSON.stringify({ projectId, databaseURL: `http://127.0.0.1:19000?ns=${databaseNamespace}`, storageBucket: `${projectId}.appspot.com` }),
  FIRESTORE_FUNCTION_REGION: 'us-central1', SYNC_ACCESS_FUNCTION_REGION: 'us-central1', ASSET_ENFORCE_APP_CHECK: 'false',
})
const admin = aa.initializeApp({ projectId, databaseURL: `http://127.0.0.1:19000?ns=${databaseNamespace}` }, 'security-e2e')
const db = af.getFirestore(admin), rtdb = ad.getDatabase(admin), adminAuth = aau.getAuth(admin)
const apps = [], results = [], prefix = `validation-${Date.now()}`
const out = new URL('../.system_generated/security-e2e/', import.meta.url)
await mkdir(out, { recursive: true })
const shot = (name) => fileURLToPath(new URL(name, out))
function client(name) {
  const app = fa.initializeApp({ projectId, apiKey: 'emulator-only', storageBucket: `${projectId}.appspot.com` }, `${prefix}-${name}`)
  apps.push(app)
  const auth = au.getAuth(app); au.connectAuthEmulator(auth, 'http://127.0.0.1:19099', { disableWarnings: true })
  const firestore = fs.getFirestore(app); fs.connectFirestoreEmulator(firestore, '127.0.0.1', 18080)
  const storage = st.getStorage(app); st.connectStorageEmulator(storage, '127.0.0.1', 19199)
  return { auth, db: firestore, storage }
}
const noAuth = client('no-auth'), attacker = client('attacker'), owner = client('owner'), editor = client('editor')
const verifiedEditor = client('verified-editor')
console.log('Security harness: repository RTDB rules verified; creating isolated identities')
/** Fixture users' password, generated per run (emulator only). */
const password = randomBytes(18).toString('base64url')
await au.signInAnonymously(attacker.auth)
await au.createUserWithEmailAndPassword(owner.auth, `${prefix}-owner@example.test`, password)
await au.createUserWithEmailAndPassword(editor.auth, `${prefix}-editor@example.test`, password)
await au.createUserWithEmailAndPassword(verifiedEditor.auth, `${prefix}-verified@example.test`, password)
await adminAuth.updateUser(verifiedEditor.auth.currentUser.uid, { emailVerified: true })
await verifiedEditor.auth.currentUser.reload()
await verifiedEditor.auth.currentUser.getIdToken(true)
const uid = owner.auth.currentUser.uid, attackerUid = attacker.auth.currentUser.uid, email = editor.auth.currentUser.email
const verifiedEmail = verifiedEditor.auth.currentUser.email
const element = (id) => ({ id, type: 'rectangle', x: 200, y: 200, width: 100, height: 80, angle: 0,
  strokeColor: '#000000', backgroundColor: 'transparent', fillStyle: 'solid', strokeWidth: 1, strokeStyle: 'solid',
  roughness: 1, opacity: 100, groupIds: [], frameId: null, roundness: null, seed: 1, version: 1,
  versionNonce: 100, isDeleted: false, boundElements: null, updated: 1, link: null, locked: false })
const scene = (id) => ({ elements: [element(id)], appState: {} })
const projectOf = (id) => `${id}-project`
const config = (id, access = 'restricted', role = 'viewer', extra = {}) => ({
  boardId: id, projectId: projectOf(id), boardName: `Fixture ${id}`, ownerId: uid, ownerName: 'Fixture Owner',
  ownerEmail: owner.auth.currentUser.email, generalAccess: access, generalRole: role, invitedEmails: [], collaborators: {},
  inheritProjectAccess: false, accessRevision: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...extra,
})
async function until(check, label, timeout = 20000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) { if (await check()) return; await new Promise(r => setTimeout(r, 100)) }
  throw new Error(`Timed out: ${label}`)
}
/** Owner metadata + a v2 head for a board created outside the app (Admin SDK). */
async function seedBoard(id) {
  const project = projectOf(id), now = new Date().toISOString()
  // Complete workspace documents: the owner's app workspace lists them.
  await db.doc(`users/${uid}/projects/${project}`).set({ id: project, ownerId: uid, name: `Project ${id}`, createdAt: now, updatedAt: now, revision: 1 })
  await db.doc(`users/${uid}/projects/${project}/boards/${id}`).set({ id, active: true, projectId: project, name: `Fixture ${id}`, createdAt: now, updatedAt: now, revision: 1 })
  await db.doc(`sceneHeads/${id}`).set({
    formatVersion: 2, ownerId: uid, projectId: project, revision: 1,
    objectPath: `boards/${id}/scenes/1-fixture00.json.gz`, sha256: 'a'.repeat(64), sizeBytes: 20,
    elementCount: 1, updatedAt: new Date(), updatedBy: uid, reason: 'edit',
  })
}
/** Writes a share policy as the functions do and waits for the real mirrorBoardAccessToRtdb trigger. */
async function putShare(cfg) {
  await db.doc(`boardShares/${cfg.boardId}`).set(cfg)
  await until(async () => (await rtdb.ref(`boardAccess/${cfg.boardId}/ownerId`).get()).val() === cfg.ownerId, 'real trigger mirror')
  // The same trigger then re-derives storageAccess/{boardId}, the only document storage.rules read.
  await until(() => storageAccessFollows(cfg), 'real trigger storageAccess')
}
/** storageAccess reflects the policy link setting (a board without live metadata is closed anyway). */
async function storageAccessFollows(cfg) {
  const access = (await db.doc(`storageAccess/${cfg.boardId}`).get()).data()
  return Boolean(access) && (!access.live || access.publicRead === (cfg.generalAccess === 'anyone_with_link'))
}
async function rest(path, method = 'GET', body, user = attacker.auth.currentUser) {
  const token = user ? await user.getIdToken() : null
  const response = await fetch(`http://127.0.0.1:19000/${path}.json?ns=${databaseNamespace}${token ? `&auth=${encodeURIComponent(token)}` : ''}`, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return { status: response.status, body: await response.json().catch(() => null) }
}
/** Firestore REST GET with the caller's ID token (rules apply); returns the HTTP status. */
async function firestoreGet(path, user) {
  const token = user ? await user.getIdToken() : null
  const response = await fetch(`http://127.0.0.1:18080/v1/projects/${projectId}/databases/(default)/documents/${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  })
  return response.status
}
const record = (id, by = attackerUid, extra = {}) => ({
  version: 1, versionNonce: 1, data: JSON.stringify(element(id)), updatedBy: by, updatedAt: Date.now(), ...extra,
})
const browser = await puppeteer.launch({ executablePath: chromePath(), headless: true })
async function page() {
  const context = await browser.createBrowserContext(), p = await context.newPage()
  await p.setViewport({ width: 1440, height: 1000 })
  p.securityErrors = []
  p.on('pageerror', e => p.securityErrors.push(e.message))
  p.on('dialog', (dialog) => dialog.accept())
  await p.setRequestInterception(true)
  p.on('request', req => {
    if (/googleapis.com|firebaseio.com|cloudfunctions.net/.test(new URL(req.url()).hostname)) {
      void req.abort('blockedbyclient')
    } else void req.continue()
  })
  await p.goto(base, { waitUntil: 'domcontentloaded' })
  await p.waitForFunction(() => Boolean(window.__security), { timeout: 60000 })
  return p
}
async function login(p, user = owner.auth.currentUser) {
  await p.evaluate(async ({ email, password }) => {
    const s = window.__security
    await s.auth.signInWithEmailAndPassword(s.firebase.getFirebaseAuth(), email, password)
    await s.workspace.workspaceApi.activateCloudWorkspace(s.firebase.getFirebaseAuth().currentUser.uid)
  }, { email: user.email, password })
}
async function openBoard(p, id) {
  await p.goto(`${base}/boards/${id}`, { waitUntil: 'domcontentloaded' })
  await p.waitForFunction(() => Boolean(window.__excalidrawAPI) || Boolean(document.querySelector('.access-denied-card')), { timeout: 60000 })
}
/** A real cloud board created in the app: workspace metadata, first v2 head, secret scene. */
async function cloudBoard(p, name) {
  return p.evaluate(async ({ name, secret }) => {
    const s = window.__security, api = s.workspace.workspaceApi
    const project = await api.createProject(`${name} project`)
    const board = await api.createBoard(project.id, name)
    await api.flushCloud()
    if (!(await api.ensureBoardInCloud(board.id))) throw new Error('board metadata did not reach the cloud')
    const outcome = await s.scenes.ensureV2Head(board.id, project.id)
    if (outcome.status === 'skipped') throw new Error(`head not created: ${outcome.reason}`)
    await s.scenes.commitV2Scene(board.id, secret, { ownerId: s.firebase.getFirebaseAuth().currentUser.uid, projectId: project.id })
    return { board, project }
  }, { name, secret: scene(`${name}-private-secret`) })
}
const canvasHas = (p, id) => p.evaluate((id) => Boolean(window.__excalidrawAPI?.getSceneElements().some(e => e.id === id)), id)

/**
 * body() returns evidence with `reproduced: boolean`. The verdict is compared with `expected`.
 */
async function run(id, name, expected, body) {
  if (process.env.SECURITY_FINDINGS && !process.env.SECURITY_FINDINGS.split(',').includes(String(id))) return
  console.log(`RUNNING #${id}: ${name}`)
  const start = Date.now()
  try {
    const evidence = await body()
    const verdict = evidence.reproduced ? 'REPRODUCED' : 'FIXED'
    const changed = verdict !== expected
    results.push({ id, name, verdict, expected, changed, durationMs: Date.now() - start, evidence })
    console.log(`${changed ? `CHANGED (expected ${expected}) ` : ''}${verdict} #${id}: ${name}\n  ${JSON.stringify(evidence)}`)
  } catch (error) {
    results.push({ id, name, verdict: 'INCONCLUSIVE', expected, durationMs: Date.now() - start, error: error.stack })
    console.error(`INCONCLUSIVE #${id}: ${error.stack}`)
  }
  await writeFile(new URL('results.json', out), JSON.stringify({ projectId, started: prefix, results }, null, 2))
}

try {
  await run(1, 'Link boards cannot be enumerated and leak no owner or invitee emails (C2)', 'FIXED', async () => {
    const view = `${prefix}-1-view`, priv = `${prefix}-1-private`
    await putShare(config(view, 'anyone_with_link', 'viewer', { invitedEmails: [email], collaborators: { [email]: { email, role: 'viewer' } } }))
    await putShare(config(priv))
    await assert.rejects(fs.getDocs(fs.query(fs.collection(noAuth.db, 'boardShares'), fs.where('generalAccess', '==', 'anyone_with_link'))), /permission/i)
    await assert.rejects(fs.getDoc(fs.doc(noAuth.db, 'boardShares', view)), /permission/i)
    await assert.rejects(fs.getDoc(fs.doc(noAuth.db, 'boardShares', priv)), /permission/i)
    // The syncBoardShareView trigger publishes the PII-free view link visitors read instead.
    await until(async () => (await db.doc(`boardShareViews/${view}`).get()).exists, 'share view trigger')
    const visible = (await fs.getDoc(fs.doc(noAuth.db, 'boardShareViews', view))).data()
    await assert.rejects(fs.getDoc(fs.doc(noAuth.db, 'boardShareViews', priv)), /permission/i)
    await assert.rejects(fs.updateDoc(fs.doc(noAuth.db, 'boardShares', view), { boardName: 'denied' }), /permission/i)
    return { reproduced: /@/.test(JSON.stringify(visible)), viewFields: Object.keys(visible), enumeration: 'denied', policyRead: 'denied', restrictedView: 'denied' }
  })

  await run(2, 'Removing an invited editor through the real share UI revokes their access', 'FIXED', async () => {
    const p = await page(); await login(p)
    const remaining = 'remaining@example.test'
    const { board } = await cloudBoard(p, `${prefix}-2`)
    await p.evaluate(async ({ id, editorEmail, remaining }) => {
      const sharing = window.__security.sharing.sharingService
      const current = await sharing.getShareConfig(id)
      const addedAt = new Date().toISOString()
      await sharing.saveShareConfig({ ...current, generalAccess: 'restricted', invitedEmails: [editorEmail, remaining],
        collaborators: { [editorEmail]: { email: editorEmail, role: 'editor', addedAt }, [remaining]: { email: remaining, role: 'viewer', addedAt } } })
    }, { id: board.id, editorEmail: verifiedEmail, remaining })
    await until(async () => (await firestoreGet(`sceneHeads/${board.id}`, verifiedEditor.auth.currentUser)) === 200, 'invited editor can read the head')
    await openBoard(p, board.id)
    await p.waitForSelector('button[title="Share board"]', { timeout: 60000 })
    await p.click('button[title="Share board"]')
    // Collaborator rows render once the policy has loaded.
    await p.waitForFunction((email) => [...document.querySelectorAll('.google-share-user-row')].some((row) => row.textContent.includes(email)),
      { timeout: 30000 }, verifiedEmail)
    // Locate the collaborator's role menu by visible email, then perform the real removal handler.
    let roleButton
    for (const row of await p.$$('.google-share-user-row')) {
      if (await row.evaluate((el, email) => el.textContent.includes(email), verifiedEmail)) {
        roleButton = await row.$('.google-share-role-trigger')
        break
      }
    }
    assert.ok(roleButton, 'Invited editor must appear in the share UI')
    await roleButton.click()
    await p.waitForSelector('.google-share-dropdown-danger'); await p.click('.google-share-dropdown-danger')
    await until(async () => !(await db.doc(`boardShares/${board.id}`).get()).data().invitedEmails.includes(verifiedEmail), 'UI removal committed')
    const persisted = (await db.doc(`boardShares/${board.id}`).get()).data()
    const headRead = await firestoreGet(`sceneHeads/${board.id}`, verifiedEditor.auth.currentUser)
    let policyWrite = 'denied'
    await fs.updateDoc(fs.doc(verifiedEditor.db, 'boardShares', board.id), { boardName: 'Removed editor overwrite' }).then(() => { policyWrite = 'accepted' }, () => {})
    await p.screenshot({ path: shot('02-removal.png') }); await p.browserContext().close()
    return { reproduced: Boolean(persisted.collaborators?.[verifiedEmail]) || headRead === 200 || policyWrite === 'accepted',
      staleRole: persisted.collaborators?.[verifiedEmail]?.role ?? null, removedHeadRead: headRead, removedPolicyWrite: policyWrite }
  })

  await run(3, 'A share change leaves no stale public RTDB room access (mirror follows the policy)', 'FIXED', async () => {
    const id = `${prefix}-3`; await seedBoard(id); await putShare(config(id, 'anyone_with_link', 'editor'))
    const p = await page(); await login(p)
    const error = await p.evaluate(async (cfg) => {
      try { await window.__security.sharing.sharingService.saveShareConfig(cfg); return null }
      catch (e) { return e.message }
    }, config(id, 'restricted', 'viewer', { invitedEmails: ['friend@example.test'] }))
    const policy = (await db.doc(`boardShares/${id}`).get()).data()
    const expectPublicWrite = policy.generalAccess === 'anyone_with_link' && policy.generalRole === 'editor'
    let stale = false
    await until(async () => (await rtdb.ref(`boardAccess/${id}/publicWrite`).get()).val() === expectPublicWrite, 'mirror follows the policy', 10000)
      .catch(() => { stale = true })
    const outsiderWrite = (await rest(`rooms/${id}/elements/outsider-element`, 'PUT', record('outsider-element'))).status
    await p.browserContext().close()
    return { reproduced: stale || (!expectPublicWrite && outsiderWrite === 200), callableError: error, firestore: policy.generalAccess,
      rtdbPublicWrite: (await rtdb.ref(`boardAccess/${id}/publicWrite`).get()).val(), outsiderRoomWrite: outsiderWrite }
  })

  await run(4, 'A delayed historical trigger event cannot restore a revoked ACL, even after deletion', 'FIXED', async () => {
    const id = `${prefix}-4`, current = config(id); await seedBoard(id); await putShare(current)
    const handlers = await import('../functions/lib/index.js')
    const event = value => ({ params: { boardId: id }, data: { after: { exists: Boolean(value), data: () => value } } })
    // The handler re-reads the current policy instead of trusting the event payload.
    await handlers.mirrorBoardAccessToRtdb.run(event(config(id, 'anyone_with_link', 'editor')))
    const afterReplay = (await rtdb.ref(`boardAccess/${id}/publicWrite`).get()).val()
    const outsiderWrite = (await rest(`rooms/${id}/elements/e`, 'PUT', record('e'))).status
    // No application path deletes a policy (deletion is a deletedAt tombstone); the trigger leaves
    // the last mirror in place, and a stale public event replayed afterwards must not change it.
    await db.doc(`boardShares/${id}`).delete()
    await new Promise((r) => setTimeout(r, 2000))
    const beforeReplay = (await rtdb.ref(`boardAccess/${id}`).get()).val()
    await handlers.mirrorBoardAccessToRtdb.run(event(config(id, 'anyone_with_link', 'editor')))
    const afterDeletionReplay = (await rtdb.ref(`boardAccess/${id}`).get()).val()
    const resurrected = afterDeletionReplay?.publicWrite === true || afterDeletionReplay?.publicRead === true
    return { reproduced: afterReplay === true || outsiderWrite === 200 || resurrected,
      publicWriteAfterReplay: afterReplay, outsiderRoomWrite: outsiderWrite, publicAfterDeletionReplay: resurrected,
      mirrorKeptAfterPolicyDeletion: Boolean(beforeReplay),
      limitation: 'Event ordering injected; real Eventarc reordering not induced' }
  })

  await run(5, 'Logout/account switch exposes a cached private scene or copies a pending board into account B', 'FIXED', async () => {
    const p = await page(); await login(p)
    const fixture = await cloudBoard(p, `${prefix}-5-A`)
    await openBoard(p, fixture.board.id)
    await p.waitForFunction((id) => window.__excalidrawAPI?.getSceneElements().some(e => e.id === id), { timeout: 30000 }, `${prefix}-5-A-private-secret`)
    const pending = await p.evaluate(async (projectId) => {
      const store = window.__security.workspace.workspaceStore
      const b = await store.createBoard(projectId, 'A unsynced private board')
      return { id: b.id }
    }, fixture.project.id)
    await p.goto(base, { waitUntil: 'domcontentloaded' })
    await p.waitForFunction(() => Boolean(window.__security), { timeout: 60000 })
    await p.evaluate(async () => { const s = window.__security; s.workspace.workspaceApi.deactivateCloudWorkspace(); await s.auth.signOut(s.firebase.getFirebaseAuth()) })
    await openBoard(p, fixture.board.id)
    await new Promise(r => setTimeout(r, 2000))
    const loggedOutCanvasShowsASecret = await canvasHas(p, `${prefix}-5-A-private-secret`)
    await p.screenshot({ path: shot('05-logged-out.png') })
    const b = client('account-B'); await au.createUserWithEmailAndPassword(b.auth, `${prefix}-B@example.test`, password)
    await p.goto(base, { waitUntil: 'domcontentloaded' })
    await p.waitForFunction(() => Boolean(window.__security), { timeout: 60000 })
    await login(p, b.auth.currentUser)
    const accountBListsABoard = await p.evaluate(async (id) => (await window.__security.workspace.workspaceApi.listWorkspace()).boards.some(b => b.id === id), fixture.board.id)
    const copyPath = `users/${b.auth.currentUser.uid}/projects/${fixture.project.id}/boards/${pending.id}`
    let pendingBoardCopiedIntoB = false
    await until(async () => (await db.doc(copyPath).get()).exists, 'B cloud copy', 8000).then(() => { pendingBoardCopiedIntoB = true }, () => {})
    await p.browserContext().close()
    return { reproduced: loggedOutCanvasShowsASecret || accountBListsABoard || pendingBoardCopiedIntoB,
      loggedOutCanvasShowsASecret, accountBListsABoard, pendingBoardCopiedIntoB,
      note: 'v2 scenes live in sceneHeads and in the per-identity local record; the workspace store is scoped by identity (see tests/security-local-repro.mjs)' }
  })

  await run(6, 'Known-ID hijack: an outsider cannot claim a share policy or head for another owner\'s board', 'FIXED', async () => {
    const id = `${prefix}-6`; await seedBoard(id)
    let policyClaim = 'denied'
    await fs.setDoc(fs.doc(attacker.db, 'boardShares', id), config(id, 'anyone_with_link', 'editor', { ownerId: attackerUid })).then(() => { policyClaim = 'accepted' }, () => {})
    const headRead = await firestoreGet(`sceneHeads/${id}`, attacker.auth.currentUser)
    let headClaim = 'denied'
    await fs.setDoc(fs.doc(attacker.db, 'sceneHeads', `${id}-unclaimed`), {
      formatVersion: 2, ownerId: attackerUid, projectId: null, revision: 1, objectPath: `boards/${id}-unclaimed/scenes/1-attacker00.json.gz`,
      sha256: 'b'.repeat(64), sizeBytes: 20, elementCount: 0, updatedAt: fs.serverTimestamp(), updatedBy: attackerUid, reason: 'edit',
    }).then(() => { headClaim = 'accepted' }, () => {})
    const privateRead = await firestoreGet(`users/${uid}/projects/${projectOf(id)}/boards/${id}`, attacker.auth.currentUser)
    return { reproduced: policyClaim === 'accepted' || headRead === 200 || headClaim === 'accepted',
      policyClaim, ownerHeadRead: headRead, unboundHeadClaim: headClaim, privateMetadataRead: privateRead }
  })

  await run(7, 'Deleting a shared board from the workspace leaves its scene readable by link visitors', 'FIXED', async () => {
    const p = await page(); await login(p)
    const fixture = await cloudBoard(p, `${prefix}-7-deleted`)
    const id = fixture.board.id
    await p.evaluate(async (id) => {
      const sharing = window.__security.sharing.sharingService
      const current = await sharing.getShareConfig(id)
      await sharing.saveShareConfig({ ...current, generalAccess: 'anyone_with_link', generalRole: 'viewer' })
    }, id)
    const guest = client('guest-7'); await au.signInAnonymously(guest.auth)
    await until(async () => (await firestoreGet(`sceneHeads/${id}`, guest.auth.currentUser)) === 200, 'link visitor can read before deletion')
    await p.evaluate(async (id) => window.__security.workspace.workspaceApi.deleteBoard(id), id)
    await until(async () => (await db.doc(`users/${uid}/projects/${fixture.project.id}/boards/${id}`).get()).data()?.active === false, 'private deletion sync')
    const headRead = await firestoreGet(`sceneHeads/${id}`, guest.auth.currentUser)
    const guestPage = await page(); await openBoard(guestPage, id)
    await new Promise(r => setTimeout(r, 2000))
    const freshBrowserRendersDeletedScene = await canvasHas(guestPage, `${prefix}-7-deleted-private-secret`)
    await guestPage.screenshot({ path: shot('07-deleted-link.png') })
    const mirrorStillPublic = (await rtdb.ref(`boardAccess/${id}/publicRead`).get()).val() === true
    await p.browserContext().close(); await guestPage.browserContext().close()
    return { reproduced: headRead === 200 || freshBrowserRendersDeletedScene, headReadAfterDeletion: headRead,
      freshBrowserRendersDeletedScene, mirrorStillPublic,
      note: mirrorStillPublic ? 'RTDB boardAccess stays public (live room channels of a deleted board), but no scene is readable' : undefined }
  })

  await run(8, 'An unverified invited email obtains restricted read/write access', 'FIXED', async () => {
    const id = `${prefix}-8`; await seedBoard(id); assert.equal(editor.auth.currentUser.emailVerified, false)
    const claims = (await editor.auth.currentUser.getIdTokenResult()).claims; assert.equal(claims.email_verified, false)
    await putShare(config(id, 'restricted', 'viewer', { invitedEmails: [email], collaborators: { [email]: { email, role: 'editor' } } }))
    const headRead = await firestoreGet(`sceneHeads/${id}`, editor.auth.currentUser)
    const viewRead = await firestoreGet(`boardShareViews/${id}`, editor.auth.currentUser)
    const roomWrite = (await rest(`rooms/${id}/elements/unverified`, 'PUT', record('unverified', editor.auth.currentUser.uid), editor.auth.currentUser)).status
    let policyWrite = 'denied'
    await fs.updateDoc(fs.doc(editor.db, 'boardShares', id), { boardName: 'Unverified overwrite' }).then(() => { policyWrite = 'accepted' }, () => {})
    return { reproduced: headRead === 200 || viewRead === 200 || roomWrite === 200 || policyWrite === 'accepted',
      emailVerified: claims.email_verified, headRead, viewRead, roomWrite, policyWrite }
  })

  await run(9, 'A viewer cannot forge presence for others or publish malformed presence (C5, v2 rooms)', 'FIXED', async () => {
    const id = `${prefix}-9`; await seedBoard(id); await putShare(config(id, 'anyone_with_link', 'viewer'))
    await assert.rejects(fs.updateDoc(fs.doc(attacker.db, 'boardShares', id), { boardName: 'viewer denied' }), /permission/i)
    const now = { '.sv': 'timestamp' }
    // A well-formed own session + presence is the legitimate join.
    const ownSession = (await rest(`rooms/${id}/sessions/real`, 'PUT', { uid: attackerUid, joinedAt: now })).status
    const presence = (extra = {}) => ({ uid: attackerUid, name: 'Viewer', color: '#000', role: 'viewer', lastSeen: now, ...extra })
    const ownPresence = (await rest(`rooms/${id}/presence/real`, 'PUT', presence())).status
    const otherUidSession = (await rest(`rooms/${id}/sessions/other`, 'PUT', { uid: 'someone-else', joinedAt: now })).status
    const presenceWithoutSession = (await rest(`rooms/${id}/presence/no-session`, 'PUT', presence())).status
    const otherUidPresence = (await rest(`rooms/${id}/presence/real`, 'PUT', presence({ uid: 'someone-else' }))).status
    const nonStringName = (await rest(`rooms/${id}/presence/real`, 'PUT', presence({ name: { invalid: true } }))).status
    const extraField = (await rest(`rooms/${id}/presence/real`, 'PUT', presence({ displayName: 'x' }))).status
    const viewerElementWrite = (await rest(`rooms/${id}/elements/viewer-write`, 'PUT', record('viewer-write'))).status
    const forged = [otherUidSession, presenceWithoutSession, otherUidPresence, nonStringName, extraField, viewerElementWrite]
    return { reproduced: forged.some((status) => status === 200), ownSession, ownPresence, otherUidSession,
      presenceWithoutSession, otherUidPresence, nonStringName, extraField, viewerElementWrite }
  })

  await run(10, 'Anonymous uploads and malformed room records bypass size and shape limits', 'FIXED', async () => {
    const id = `${prefix}-10`; await seedBoard(id); await putShare(config(id, 'anyone_with_link', 'editor'))
    const outcome = (promise) => promise.then(() => 'accepted', (error) => error.code ?? String(error))
    const anonymousFile = await outcome(st.uploadBytes(st.ref(noAuth.storage, `boards/${id}/files/anon`), new Uint8Array(16), { contentType: 'image/png' }))
    const anonymousScene = await outcome(st.uploadBytes(st.ref(noAuth.storage, `boards/${id}/scenes/2-anonymous00.json.gz`), new Uint8Array(16), { contentType: 'application/gzip' }))
    const legacySnapshot = await outcome(st.uploadBytes(st.ref(attacker.storage, `boards/${id}/snapshots/arbitrary.bin`), new Uint8Array(16), { contentType: 'application/octet-stream' }))
    const oversizedImage = await outcome(st.uploadBytes(st.ref(attacker.storage, `boards/${id}/files/too-large`), new Uint8Array(11 * 1024 * 1024), { contentType: 'image/png' }))
    const nonImage = await outcome(st.uploadBytes(st.ref(attacker.storage, `boards/${id}/files/not-image`), new Uint8Array(16), { contentType: 'text/plain' }))
    const invalidVersion = (await rest(`rooms/${id}/elements/outer`, 'PUT', record('outer', attackerUid, { version: 'not-a-number' }))).status
    const extraField = (await rest(`rooms/${id}/elements/outer`, 'PUT', record('outer', attackerUid, { extra: 'x'.repeat(300000) }))).status
    const oversizedData = (await rest(`rooms/${id}/elements/outer`, 'PUT', record('outer', attackerUid, { data: 'x'.repeat(262145) }))).status
    const forgedAuthor = (await rest(`rooms/${id}/elements/outer`, 'PUT', record('outer', 'someone-else'))).status
    // Rules do not parse `data`; the client drops a record whose inner id differs from its key
    // (room-transport.ts parseElementRecord), so this is accepted but never rendered.
    const mismatchedInnerId = (await rest(`rooms/${id}/elements/outer2`, 'PUT', { ...record('outer2'), data: '{"id":"different","type":"invalid","version":1,"versionNonce":1}' })).status
    const bypasses = [anonymousFile, anonymousScene, legacySnapshot, oversizedImage, nonImage].filter((value) => value === 'accepted').length
      + [invalidVersion, extraField, oversizedData, forgedAuthor].filter((status) => status === 200).length
    return { reproduced: bypasses > 0, anonymousFile, anonymousScene, legacySnapshot, oversizedImage, nonImage, invalidVersion,
      extraField, oversizedData, forgedAuthor, mismatchedInnerIdAcceptedByRules: mismatchedInnerId === 200,
      limitation: 'Bounded samples; no flood, quota exhaustion, or billing incident simulated' }
  })

  await run(11, 'A reader-minted download token for a v2 image file stops working after board revocation', 'FIXED', async () => {
    const id = `${prefix}-11`; await seedBoard(id); await putShare(config(id, 'anyone_with_link', 'editor'))
    const object = st.ref(attacker.storage, `boards/${id}/files/fixture11`), secret = `synthetic-secret-${prefix}`
    await st.uploadBytes(object, new TextEncoder().encode(secret), { contentType: 'image/png' })
    const url = await st.getDownloadURL(object)
    // Revocation as manageBoardAccess performs it (policy written by the functions).
    await db.doc(`boardShares/${id}`).update({ generalAccess: 'restricted', accessRevision: 2 })
    await until(() => storageAccessFollows({ boardId: id, generalAccess: 'restricted' }), 'storageAccess follows the revocation')
    let metadataAfterRevocation = 'accepted'
    await st.getMetadata(object).catch((error) => { metadataAfterRevocation = error.code })
    // Token URLs bypass the rules; the revokeBoardTokensOnAccessChange trigger strips the tokens
    // shortly after the revocation, so wait for it (bounded) before judging.
    let response, body, waitedMs
    for (const started = Date.now(); ; ) {
      response = await fetch(url)
      body = await response.text()
      waitedMs = Date.now() - started
      if (response.status !== 200 || waitedMs > 30000) break
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    return { reproduced: response.status === 200 && body === secret, retainedUrlAnonymousHTTP: response.status,
      downloadedExactFixture: body === secret, postRevocationRuleCheckedMetadata: metadataAfterRevocation, waitedMs,
      prerequisite: 'Any reader of the board (getDownloadURL needs only read access) before revocation' }
  })

  await run(12, 'Foreign MCP adapters are refused; no canvas poisoning or forged acknowledgement (C1)', 'FIXED', async () => {
    const { stdout } = await promisify(execFile)(process.execPath, ['tests/security-mcp-repro.mjs'], { timeout: 60000, maxBuffer: 1024 * 1024 })
    const fixed = stdout.includes('FIXED: unrelated and missing Origins are refused') && stdout.includes('FIXED: the cached canvas is cleared')
    return { reproduced: !fixed, protocolOutput: stdout.trim().split('\n'), limitation: 'Loopback bind is asserted in tests/security-fixes/mcp-bridge.test.ts' }
  })

  await run(13, 'A link viewer cannot register early-ranked room sessions (joinedAt must be server time)', 'FIXED', async () => {
    const id = `${prefix}-13`; await seedBoard(id); await putShare(config(id, 'anyone_with_link', 'viewer'))
    // live-room.ts ranks sessions by joinedAt; the first MAX_LIVE_EDITORS (10) edit, later ones
    // only watch. Ten client-chosen joinedAt=0 sessions would rank before every real editor; the
    // rules now require joinedAt to be the server time on create (finding #13).
    const statuses = []
    for (let i = 0; i < 10; i++) statuses.push((await rest(`rooms/${id}/sessions/early-${i}`, 'PUT', { uid: attackerUid, joinedAt: 0 })).status)
    const accepted = statuses.filter((status) => status === 200).length
    return { reproduced: accepted > 0, earlySessionsAccepted: accepted, joinedAt: 0,
      effect: 'every later session (owner and editors) is ranked beyond the live-editor cap and becomes a spectator' }
  })
} finally {
  await browser.close()
  await Promise.all(apps.map((app) => fa.deleteApp(app)))
  await aa.deleteApp(admin)
  if (aa.getApps().some(a => a.name === '[DEFAULT]')) await aa.deleteApp(aa.getApp())
}
const reproduced = results.filter(r => r.verdict === 'REPRODUCED').length, fixed = results.filter(r => r.verdict === 'FIXED').length
const changed = results.filter(r => r.changed), inconclusive = results.filter(r => r.verdict === 'INCONCLUSIVE')
console.log(`\n${reproduced}/${results.length} findings reproduced (exploit present); ${fixed} confirmed fixed; ${changed.length} changed; ${inconclusive.length} inconclusive.`)
if (changed.length || inconclusive.length) process.exitCode = 1
