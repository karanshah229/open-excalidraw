// C2-C5 backend fixes against local emulators (auth, firestore, database) only.
// Run:
//   pnpm --filter @agentic-whiteboard/functions build
//   pnpm exec firebase emulators:exec --only auth,firestore,database --project demo-security-fixes \
//     --config security-fixes.firebase.json "node --test tests/security-fixes/backend.test.mjs"
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const projectId = 'demo-security-fixes'
const AUTH = '127.0.0.1:9401',
  FIRESTORE = '127.0.0.1:9402',
  DATABASE = '127.0.0.1:9403'
if (!projectId.startsWith('demo-')) throw new Error('Emulator-only test')
const databaseURL = `http://${DATABASE}?ns=${projectId}`
const env = {
  FIRESTORE_EMULATOR_HOST: FIRESTORE,
  FIREBASE_AUTH_EMULATOR_HOST: AUTH,
  FIREBASE_DATABASE_EMULATOR_HOST: DATABASE,
  GCLOUD_PROJECT: projectId,
  FIREBASE_CONFIG: JSON.stringify({ projectId, databaseURL }),
  RTDB_FUNCTION_REGION: 'us-central1',
  FIRESTORE_FUNCTION_REGION: 'us-central1',
  SYNC_ACCESS_FUNCTION_REGION: 'us-central1',
}
Object.assign(process.env, env)

const webRequire = createRequire(new URL('../../apps/whiteboard/package.json', import.meta.url))
const adminRequire = createRequire(new URL('../../functions/package.json', import.meta.url))
const fa = webRequire('firebase/app'),
  au = webRequire('firebase/auth'),
  fs = webRequire('firebase/firestore')
const aa = adminRequire('firebase-admin/app'),
  af = adminRequire('firebase-admin/firestore'),
  ad = adminRequire('firebase-admin/database'),
  aauth = adminRequire('firebase-admin/auth')

// The CLI installs RTDB rules in its default namespace; install the repository
// rules in the namespace the Admin SDK and these tests use, and verify them.
const rules = await readFile(new URL('../../database.rules.json', import.meta.url), 'utf8')
const rulesUrl = `http://${DATABASE}/.settings/rules.json?ns=${projectId}`
assert.equal(
  (await fetch(rulesUrl, { method: 'PUT', headers: { Authorization: 'Bearer owner' }, body: rules })).status,
  200,
)

const admin = aa.initializeApp({ projectId, databaseURL })
const db = af.getFirestore(admin),
  rtdb = ad.getDatabase(admin),
  adminAuth = aauth.getAuth(admin)
const access = await import('../../functions/lib/project-access.js')
const epoch = await import('../../functions/lib/scene-connection-epoch.js')

const run = `run${Date.now().toString(36)}`
const password = 'Synthetic-fixture-123!'
const apps = []
const users = {}

function client(name) {
  const app = fa.initializeApp({ projectId, apiKey: 'emulator-only' }, `${run}-${name}`)
  apps.push(app)
  const auth = au.getAuth(app)
  au.connectAuthEmulator(auth, `http://${AUTH}`, { disableWarnings: true })
  const firestore = fs.getFirestore(app)
  fs.connectFirestoreEmulator(firestore, ...FIRESTORE.split(':').map((v, i) => (i ? Number(v) : v)))
  return { auth, db: firestore }
}
async function verifiedUser(name) {
  const email = `${run}-${name}@example.test`
  await adminAuth.createUser({ email, password, emailVerified: true, displayName: name })
  const c = client(name)
  await au.signInWithEmailAndPassword(c.auth, email, password)
  const user = c.auth.currentUser
  return {
    ...c,
    uid: user.uid,
    email,
    request: (data) => ({
      auth: { uid: user.uid, token: { email, email_verified: true, name, firebase: { sign_in_provider: 'password' } } },
      data,
    }),
  }
}
async function rest(path, user, method = 'GET', body) {
  const token = user ? await user.auth.currentUser.getIdToken() : undefined
  const response = await fetch(`http://${DATABASE}/${path}.json?ns=${projectId}${token ? `&auth=${token}` : ''}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return response.status
}
const denied = (promise) => assert.rejects(promise, /permission|insufficient/i)
const noEmails = (value) =>
  assert.doesNotMatch(JSON.stringify(value), /@/, `must not contain emails: ${JSON.stringify(value)}`)

const P = `${run}-project`,
  B = `${run}-board`,
  R = `${run}-private-board`,
  L = `${run}-legacy`

before(async () => {
  for (const name of ['owner', 'editor', 'viewer', 'boardViewer', 'outsider', 'linkEditor'])
    users[name] = await verifiedUser(name)
  const anonymous = client('anonymous')
  await au.signInAnonymously(anonymous.auth)
  users.anonymous = anonymous
  const { owner } = users
  const now = new Date().toISOString()
  await db
    .doc(`users/${owner.uid}/projects/${P}`)
    .set({ id: P, name: 'Fixture project', ownerId: owner.uid, members: [], createdAt: now, updatedAt: now })
  for (const id of [B, R])
    await db
      .doc(`users/${owner.uid}/projects/${P}/boards/${id}`)
      .set({ id, projectId: P, name: `Board ${id}`, active: true, createdAt: now, updatedAt: now })
  await access.manageProject.run(
    owner.request({
      projectId: P,
      action: 'share',
      expectedRevision: 0,
      policy: {
        generalAccess: 'anyone_with_link',
        generalRole: 'viewer',
        collaborators: { [users.editor.email]: { role: 'editor' }, [users.viewer.email]: { role: 'viewer' } },
      },
    }),
  )
  await access.manageBoardAccess.run(
    owner.request({
      boardId: B,
      projectId: P,
      action: 'share',
      expectedRevision: 0,
      policy: {
        generalAccess: 'restricted',
        generalRole: 'viewer',
        inheritProjectAccess: true,
        collaborators: { [users.boardViewer.email]: { role: 'viewer' } },
      },
    }),
  )
  await access.manageBoardAccess.run(owner.request({ boardId: R, projectId: P, action: 'private' }))
})

after(async () => {
  await Promise.all(apps.map((app) => fa.deleteApp(app)))
  await aa.deleteApp(admin)
})

describe('C2: share documents no longer leak emails', () => {
  test('authoritative policies are owner-only; views carry no emails', async () => {
    const { owner, editor, anonymous } = users
    const full = (await fs.getDoc(fs.doc(owner.db, 'projectShares', P))).data()
    assert.equal(full.ownerEmail, owner.email)
    assert.ok(full.invitedEmails.includes(editor.email))
    for (const who of [anonymous, editor, users.boardViewer]) {
      await denied(fs.getDoc(fs.doc(who.db, 'projectShares', P)))
      await denied(fs.getDoc(fs.doc(who.db, 'boardShares', B)))
    }
    const view = await fs.getDoc(fs.doc(anonymous.db, 'projectShareViews', P))
    assert.equal(view.exists(), true)
    assert.equal(view.data().generalAccess, 'anyone_with_link')
    assert.equal(view.data().ownerId, owner.uid)
    for (const key of ['collaborators', 'invitedEmails', 'ownerEmail']) assert.equal(key in view.data(), false, key)
    noEmails(view.data())
    noEmails((await fs.getDoc(fs.doc(users.boardViewer.db, 'boardShareViews', B))).data())
  })

  test('invitees read only their own member record', async () => {
    const { editor, viewer, anonymous, boardViewer } = users
    const own = await fs.getDoc(fs.doc(editor.db, 'projectShareViews', P, 'members', editor.email))
    assert.deepEqual({ email: own.data().email, role: own.data().role }, { email: editor.email, role: 'editor' })
    await denied(fs.getDoc(fs.doc(editor.db, 'projectShareViews', P, 'members', viewer.email)))
    await denied(fs.getDocs(fs.collection(editor.db, 'projectShareViews', P, 'members')))
    await denied(fs.getDoc(fs.doc(anonymous.db, 'projectShareViews', P, 'members', editor.email)))
    // Member records are keyed by the normalized (lower-case) email, as the client reads them.
    const key = boardViewer.email.toLowerCase()
    assert.equal((await fs.getDoc(fs.doc(boardViewer.db, 'boardShareViews', B, 'members', key))).data().role, 'viewer')
  })

  test('view reads follow the policy: restricted boards stay closed to outsiders', async () => {
    await denied(fs.getDoc(fs.doc(users.outsider.db, 'boardShareViews', R)))
    await denied(fs.getDoc(fs.doc(users.anonymous.db, 'boardShareViews', R)))
    assert.equal((await fs.getDoc(fs.doc(users.owner.db, 'boardShareViews', R))).exists(), true)
  })

  test('rules still authorize invitees from the authoritative policy', async () => {
    // Legacy (no boardScenes) boards allow editors to rename through boardShares.
    await fs.updateDoc(fs.doc(users.editor.db, 'boardShares', B), {
      boardName: 'Renamed by editor',
      updatedAt: new Date().toISOString(),
    })
    await denied(
      fs.updateDoc(fs.doc(users.viewer.db, 'boardShares', B), {
        boardName: 'viewer',
        updatedAt: new Date().toISOString(),
      }),
    )
  })

  test('RTDB access mirror (readerEmails/editorEmails) is unreadable by clients', async () => {
    assert.match(String((await rtdb.ref(`projectAccess/${P}/readerEmails`).get()).val()), /@/)
    for (const who of [users.owner, users.editor, users.anonymous]) {
      assert.equal(await rest(`boardAccess/${B}`, who), 401)
      assert.equal(await rest(`projectAccess/${P}`, who), 401)
    }
  })

  test('removing an invitee deletes their member record', async () => {
    const { owner, viewer, editor } = users
    const current = (await db.doc(`projectShares/${P}`).get()).data()
    await access.manageProject.run(
      owner.request({
        projectId: P,
        action: 'share',
        expectedRevision: current.accessRevision,
        policy: {
          generalAccess: 'anyone_with_link',
          generalRole: 'viewer',
          collaborators: { [editor.email]: { role: 'editor' } },
        },
      }),
    )
    assert.equal((await fs.getDoc(fs.doc(viewer.db, 'projectShareViews', P, 'members', viewer.email))).exists(), false)
    assert.equal(
      (await fs.getDoc(fs.doc(viewer.db, 'projectShareViews', P))).data().accessRevision,
      current.accessRevision + 1,
    )
  })

  test('listSharedProjects returns invitee emails to the owner only', async () => {
    const listed = await access.listSharedProjects.run(users.editor.request({}))
    const project = listed.projects.find((entry) => entry.id === P)
    assert.equal(project.role, 'editor')
    assert.equal(project.sharePolicy, undefined)
    noEmails(listed)
  })

  test('backfill creates views for legacy policies and is idempotent', async () => {
    const { owner, anonymous } = users
    await db.doc(`boardShares/${L}`).set({
      boardId: L,
      ownerId: owner.uid,
      ownerName: 'Owner',
      ownerEmail: owner.email,
      boardName: 'Legacy',
      generalAccess: 'anyone_with_link',
      generalRole: 'viewer',
      invitedEmails: ['legacy-friend@example.test'],
      collaborators: { 'legacy-friend@example.test': { email: 'legacy-friend@example.test', role: 'editor' } },
      accessRevision: 3,
      pending: false,
    })
    // Before the backfill the link visitor can no longer read the legacy document.
    await denied(fs.getDoc(fs.doc(anonymous.db, 'boardShares', L)))
    const script = fileURLToPath(new URL('../../functions/lib/backfill-board-access.js', import.meta.url))
    const exec = promisify(execFile)
    const first = await exec(process.execPath, [script, '--views-only'], { env: { ...process.env, ...env } })
    assert.match(first.stdout, /Synced share views/)
    const view = await fs.getDoc(fs.doc(anonymous.db, 'boardShareViews', L))
    assert.equal(view.data().boardName, 'Legacy')
    noEmails(view.data())
    assert.equal((await db.doc(`boardShareViews/${L}/members/legacy-friend@example.test`).get()).data().role, 'editor')
    const before = (await db.doc(`boardShareViews/${L}`).get()).updateTime
    await exec(process.execPath, [script, '--views-only'], { env: { ...process.env, ...env } })
    assert.ok(
      (await db.doc(`boardShareViews/${L}`).get()).updateTime.isEqual(before),
      'second run must not rewrite views',
    )
  })
})

describe('C3: only the owner manages a project', () => {
  const expectDenied = (promise) => assert.rejects(promise, (error) => error.code === 'permission-denied')

  test('invited editors cannot rename, re-share or delete', async () => {
    const { editor } = users
    await expectDenied(access.manageProject.run(editor.request({ projectId: P, action: 'rename', name: 'Hijacked' })))
    await expectDenied(
      access.manageProject.run(
        editor.request({
          projectId: P,
          action: 'share',
          policy: { generalAccess: 'anyone_with_link', generalRole: 'editor' },
        }),
      ),
    )
    await expectDenied(access.manageProject.run(editor.request({ projectId: P, action: 'delete' })))
    const project = (await db.doc(`users/${users.owner.uid}/projects/${P}`).get()).data()
    assert.equal(project.name, 'Fixture project')
    assert.equal(project.deletedAt, undefined)
  })

  test('link editors cannot manage the project either', async () => {
    const { owner, linkEditor } = users
    const current = (await db.doc(`projectShares/${P}`).get()).data()
    await access.manageProject.run(
      owner.request({
        projectId: P,
        action: 'share',
        expectedRevision: current.accessRevision,
        policy: { generalAccess: 'anyone_with_link', generalRole: 'editor', collaborators: current.collaborators },
      }),
    )
    await expectDenied(
      access.manageProject.run(linkEditor.request({ projectId: P, action: 'rename', name: 'Link hijack' })),
    )
    await expectDenied(access.manageProject.run(linkEditor.request({ projectId: P, action: 'delete' })))
  })

  test('editors can still create boards; the owner can still rename', async () => {
    const boardId = `${run}-editor-board`
    const created = await access.createProjectBoard.run(
      users.editor.request({ projectId: P, boardId, name: 'Editor board' }),
    )
    assert.equal(created.creatorId, users.editor.uid)
    assert.equal((await db.doc(`boardShareViews/${boardId}`).get()).data().projectId, P)
    await access.manageProject.run(users.owner.request({ projectId: P, action: 'rename', name: 'Owner rename' }))
    assert.equal((await db.doc(`projectShareViews/${P}`).get()).data().name, 'Owner rename')
  })
})

describe('C4: epoch records cannot be rotated by another user', () => {
  test('a second editor cannot hijack a session id', async () => {
    const boardId = `${run}-epoch`
    await rtdb.ref(`boardAccess/${boardId}`).set({
      version: 1,
      ownerId: users.owner.uid,
      projectId: 'none',
      inheritProjectAccess: false,
      blocked: false,
      ownerActive: true,
      publicRead: true,
      publicWrite: true,
      readerEmails: '||',
      editorEmails: '||',
    })
    const identity = (who) => ({ uid: who.uid, email: who.email, emailVerified: true })
    const first = await epoch.mintSceneConnectionEpochForSession(identity(users.editor), boardId, 'victim-tab', 1, rtdb)
    await assert.rejects(
      epoch.mintSceneConnectionEpochForSession(identity(users.linkEditor), boardId, 'victim-tab', 1, rtdb),
      (error) => error.code === 'permission-denied',
    )
    const record = (await rtdb.ref(`system/sceneConnectionEpochs/${boardId}/victim-tab`).get()).val()
    assert.equal(record.userId, users.editor.uid)
    assert.equal(record.token, first.connectionEpoch)
    // After a disconnect only the token is removed; the owner of the session may re-mint, others still may not.
    await rtdb.ref(`system/sceneConnectionEpochs/${boardId}/victim-tab/token`).remove()
    await assert.rejects(
      epoch.mintSceneConnectionEpochForSession(identity(users.linkEditor), boardId, 'victim-tab', 1, rtdb),
    )
    const again = await epoch.mintSceneConnectionEpochForSession(identity(users.editor), boardId, 'victim-tab', 1, rtdb)
    assert.equal(again.generation, 2)
  })
})

describe('C5: lobby (activeSessions) records', () => {
  const PUBLIC = `${run}-lobby-public`,
    PRIVATE = `${run}-lobby-private`
  const record = (who, sessionId, extra = {}) => ({
    userId: who.auth.currentUser.uid,
    sessionId,
    sceneGeneration: 1,
    joinedAt: Date.now(),
    lastSeen: { '.sv': 'timestamp' },
    ...extra,
  })
  before(async () => {
    const base = {
      version: 1,
      ownerId: users.owner.uid,
      projectId: 'none',
      inheritProjectAccess: false,
      blocked: false,
      ownerActive: true,
      publicWrite: false,
      readerEmails: '||',
      editorEmails: '||',
    }
    await rtdb.ref(`boardAccess/${PUBLIC}`).set({ ...base, publicRead: true })
    await rtdb.ref(`boardAccess/${PRIVATE}`).set({ ...base, publicRead: false })
  })

  test('a reader may write a well-formed, fresh record for themselves', async () => {
    const { anonymous } = users
    assert.equal(await rest(`activeSessions/${PUBLIC}/s-ok`, anonymous, 'PUT', record(anonymous, 's-ok')), 200)
    assert.equal(
      await rest(
        `activeSessions/${PUBLIC}/s-ok2`,
        anonymous,
        'PUT',
        record(anonymous, 's-ok2', { lastSeen: Date.now() }),
      ),
      200,
    )
  })

  test('forged, stale or malformed records are rejected', async () => {
    const { anonymous, outsider, editor } = users
    const put = (sessionId, body, who = anonymous, board = PUBLIC) =>
      rest(`activeSessions/${board}/${sessionId}`, who, 'PUT', body)
    assert.equal(await put('s-old', record(anonymous, 's-old', { lastSeen: 1 })), 401, 'stale lastSeen')
    assert.equal(
      await put('s-future', record(anonymous, 's-future', { lastSeen: Date.now() + 3_600_000 })),
      401,
      'future lastSeen',
    )
    assert.equal(
      await put('s-join', record(anonymous, 's-join', { joinedAt: Date.now() + 3_600_000 })),
      401,
      'future joinedAt',
    )
    assert.equal(
      await put('s-extra', record(anonymous, 's-extra', { displayName: 'x'.repeat(1000) })),
      401,
      'extra field',
    )
    assert.equal(await put('s-other', record(editor, 's-other')), 401, 'another uid')
    assert.equal(await put('s-mismatch', record(anonymous, 'different')), 401, 'session id mismatch')
    assert.equal(await put('s-type', record(anonymous, 's-type', { lastSeen: 'now' })), 401, 'non-numeric lastSeen')
    assert.equal(await put('s-private', record(outsider, 's-private'), outsider, PRIVATE), 401, 'no read access')
    assert.equal(await put('s-noauth', { ...record(anonymous, 's-noauth'), userId: 'x' }, null), 401, 'unauthenticated')
    assert.equal(await rest(`activeSessions/${PUBLIC}/s-ok`, editor, 'DELETE'), 401, "deleting another user's record")
  })

  test('the server sweep removes stale records and keeps fresh ones', async () => {
    await rtdb
      .ref(`activeSessions/${PUBLIC}/s-stale`)
      .set({
        userId: 'ghost',
        sessionId: 's-stale',
        sceneGeneration: 1,
        joinedAt: 0,
        lastSeen: Date.now() - epoch.ACTIVE_SESSION_STALE_MS - 60_000,
      })
    await rtdb.ref(`activeSessions/${PUBLIC}/s-legacy`).set({ userId: 'ghost', sessionId: 's-legacy', joinedAt: 0 })
    const result = await epoch.pruneStaleActiveSessions(rtdb, Date.now())
    assert.ok(result.removed >= 2)
    const sessions = (await rtdb.ref(`activeSessions/${PUBLIC}`).get()).val()
    assert.equal(sessions['s-stale'], undefined)
    assert.equal(sessions['s-legacy'], undefined)
    assert.ok(sessions['s-ok'], 'fresh record kept')
    assert.ok(
      epoch.ACTIVE_SESSION_HEARTBEAT_MS * 3 < epoch.ACTIVE_SESSION_STALE_MS,
      'several heartbeats fit in the stale window',
    )
  })
})
