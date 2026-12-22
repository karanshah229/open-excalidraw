// Shared helpers for the real-Firebase core suites (tests/v2-dev). They run against the dev
// project ONLY: every entry point calls `assertDevProject()`, which refuses anything else.
//
// Identity: test users are created with the Admin SDK (verified email, display name) and sign
// in with a custom token minted through IAM signBlob (the operator's gcloud ADC needs
// roles/iam.serviceAccountTokenCreator on the firebase-adminsdk service account). Every test
// user's uid and email start with `coretest-`, and every board/project they create belongs to
// them, so `cleanupDevTestData()` can find and delete everything a run made.
//
//   import { devAdmin, createTestUser, cleanupDevTestData } from './dev-env.mjs'
//   const owner = await createTestUser('owner')       // { uid, email, name, token() }
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

export const DEV_PROJECT = 'open-excalidraw-dev-2'
export const PRODUCTION_PROJECT = 'open-excalidraw-b2ab4'
export const DEV_BUCKET = `${DEV_PROJECT}.firebasestorage.app`
export const DEV_RTDB = `https://${DEV_PROJECT}-default-rtdb.firebaseio.com`
export const TEST_PREFIX = 'coretest-'
export const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
export const base = process.env.V2_DEV_BASE ?? 'http://localhost:5173'

const require = createRequire(join(repoRoot, 'functions', 'package.json'))

/** The web config the app itself uses in dev mode (apps/whiteboard/.env.development). */
export function devWebConfig() {
  const env = readFileSync(join(repoRoot, 'apps', 'whiteboard', '.env.development'), 'utf8')
  const value = (name) => env.match(new RegExp(`^${name}=(.*)$`, 'm'))?.[1]?.trim().replace(/^["']|["']$/g, '')
  const config = {
    apiKey: value('VITE_FIREBASE_API_KEY'),
    authDomain: value('VITE_FIREBASE_AUTH_DOMAIN'),
    projectId: value('VITE_FIREBASE_PROJECT_ID'),
    storageBucket: value('VITE_FIREBASE_STORAGE_BUCKET'),
    databaseURL: value('VITE_FIREBASE_DATABASE_URL'),
    appId: value('VITE_FIREBASE_APP_ID'),
  }
  // Not part of the Firebase config: the App Check debug token registered for local tests.
  Object.defineProperty(config, 'appCheckDebugToken', { value: value('VITE_FIREBASE_APPCHECK_DEBUG_TOKEN'), enumerable: false })
  return config
}

export function assertDevProject(projectId = devWebConfig().projectId) {
  if (projectId !== DEV_PROJECT || projectId === PRODUCTION_PROJECT)
    throw new Error(`v2-dev suites run only against ${DEV_PROJECT}; refusing ${projectId}`)
  if (process.env.FIRESTORE_EMULATOR_HOST || process.env.FIREBASE_AUTH_EMULATOR_HOST)
    throw new Error('v2-dev suites target real dev Firebase; unset the *_EMULATOR_HOST variables')
}

let admin
/** Admin SDK app for dev (ADC). Oracle and setup only; tests act through client SDKs. */
export function devAdmin() {
  assertDevProject()
  if (admin) return admin
  const { initializeApp, applicationDefault } = require('firebase-admin/app')
  const app = initializeApp(
    {
      credential: applicationDefault(),
      projectId: DEV_PROJECT,
      storageBucket: DEV_BUCKET,
      databaseURL: DEV_RTDB,
      serviceAccountId: `firebase-adminsdk-fbsvc@${DEV_PROJECT}.iam.gserviceaccount.com`,
    },
    'v2-dev-admin',
  )
  admin = {
    app,
    auth: require('firebase-admin/auth').getAuth(app),
    db: require('firebase-admin/firestore').getFirestore(app),
    bucket: require('firebase-admin/storage').getStorage(app).bucket(DEV_BUCKET),
    rtdb: require('firebase-admin/database').getDatabase(app),
    FieldValue: require('firebase-admin/firestore').FieldValue,
    Timestamp: require('firebase-admin/firestore').Timestamp,
  }
  return admin
}

let appCheckCache = null
/**
 * An App Check token for the dev web app, so Node clients pass callables that enforce App Check:
 * the debug token registered for local tests (VITE_FIREBASE_APPCHECK_DEBUG_TOKEN in
 * apps/whiteboard/.env.development) exchanged as the web SDK's debug provider does. Cached until
 * 5 min before it expires. Only with V2_DEV_APP_CHECK=1.
 */
export const appCheckOn = process.env.V2_DEV_APP_CHECK === '1'

export async function appCheckToken() {
  if (appCheckCache && appCheckCache.expireTimeMillis - Date.now() > 5 * 60_000) return appCheckCache
  const config = devWebConfig()
  if (!config.appCheckDebugToken) throw new Error('no VITE_FIREBASE_APPCHECK_DEBUG_TOKEN in apps/whiteboard/.env.development')
  const [, projectNumber] = config.appId.split(':')
  const response = await fetch(
    `https://firebaseappcheck.googleapis.com/v1/projects/${projectNumber}/apps/${config.appId}:exchangeDebugToken?key=${config.apiKey}`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ debugToken: config.appCheckDebugToken }) },
  )
  if (!response.ok) throw new Error(`App Check debug token exchange failed: ${response.status}`)
  const { token, ttl } = await response.json()
  appCheckCache = { token, expireTimeMillis: Date.now() + Number.parseFloat(ttl) * 1000 }
  return appCheckCache
}

/** A fresh test user with a verified email; `token()` mints a custom sign-in token. */
export async function createTestUser(label) {
  const { auth } = devAdmin()
  const slug = `${label}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 24)
  const uid = `${TEST_PREFIX}${slug}-${Date.now().toString(36)}${crypto.randomUUID().slice(0, 4)}`
  const email = `${uid}@example.test`
  const name = `Core ${label}`
  await auth.createUser({ uid, email, emailVerified: true, displayName: name })
  return { uid, email, name, token: () => auth.createCustomToken(uid) }
}

/** Signs a browser page (Vite dev server against dev) in as `user`. */
export async function signInPage(page, user, url = base) {
  if (!page.url().startsWith(url)) await page.goto(url, { waitUntil: 'domcontentloaded' })
  const token = await user.token()
  await page.evaluate(async (customToken) => {
    const firebase = await import('/src/lib/firebase.ts')
    const source = await (await fetch('/src/lib/firebase.ts')).text()
    const authUrl = source.match(/"(\/node_modules\/\.vite[^/]*\/deps\/firebase_auth\.js\?v=\w+)"/)[1]
    const { signInWithCustomToken } = await import(authUrl)
    await signInWithCustomToken(firebase.getFirebaseAuth(), customToken)
  }, token)
  await page.waitForFunction(async () => {
    const firebase = await import('/src/lib/firebase.ts')
    return Boolean(firebase.getFirebaseAuth()?.currentUser)
  })
}

/** Admin read of a Firestore document (test oracle). */
export async function adminDoc(path) {
  const snapshot = await devAdmin().db.doc(path).get()
  return snapshot.exists ? snapshot.data() : null
}

export async function waitForAdminDoc(path, predicate = Boolean, timeout = 30_000) {
  const started = Date.now()
  for (;;) {
    const value = await adminDoc(path)
    if (predicate(value)) return value
    if (Date.now() - started > timeout) throw new Error(`timed out waiting for ${path}`)
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
}

/**
 * Deletes everything test users made: their projects and boards (metadata, share policies,
 * sceneHeads, versions, Storage objects, RTDB rooms and access mirrors, notes) and the users.
 * Only touches data whose owner uid starts with `coretest-`.
 */
export async function cleanupDevTestData({ log = console.log, olderThanMs = 0 } = {}) {
  const { auth, db, bucket, rtdb } = devAdmin()
  const users = []
  let pageToken
  do {
    const page = await auth.listUsers(1000, pageToken)
    users.push(...page.users.filter((u) => u.uid.startsWith(TEST_PREFIX)))
    pageToken = page.pageToken
  } while (pageToken)
  const cutoff = Date.now() - olderThanMs
  const targets = users.filter((u) => new Date(u.metadata.creationTime).getTime() <= cutoff)
  const uids = new Set(targets.map((u) => u.uid))
  const boardIds = new Set()
  const projectIds = new Set()
  for (const uid of uids) {
    for (const project of (await db.collection(`users/${uid}/projects`).get()).docs) {
      projectIds.add(project.id)
      for (const board of (await project.ref.collection('boards').get()).docs) boardIds.add(board.id)
    }
  }
  for (const field of ['ownerId']) {
    for (const collection of ['sceneHeads', 'boardShares']) {
      for (const uidChunk of chunk([...uids], 30)) {
        if (!uidChunk.length) continue
        const snap = await db.collection(collection).where(field, 'in', uidChunk).get()
        for (const entry of snap.docs) boardIds.add(entry.id)
      }
    }
    for (const uidChunk of chunk([...uids], 30)) {
      if (!uidChunk.length) continue
      const snap = await db.collection('projectShares').where(field, 'in', uidChunk).get()
      for (const entry of snap.docs) projectIds.add(entry.id)
    }
  }
  const removeBoard = async (boardId) => {
    for (const path of [`sceneHeads/${boardId}`, `boardShares/${boardId}`, `boardShareViews/${boardId}`, `boardScenes/${boardId}`, `slideNotes/${boardId}`, `storageAccess/${boardId}`])
      await db.recursiveDelete(db.doc(path)).catch(() => {})
    await bucket.deleteFiles({ prefix: `boards/${boardId}/` }).catch(() => {})
    await rtdb.ref(`rooms/${boardId}`).remove().catch(() => {})
    await rtdb.ref(`boardAccess/${boardId}`).remove().catch(() => {})
  }
  // Ten boards at a time: one by one took ~35 min for a day's worth of test data.
  const ids = [...boardIds]
  for (let index = 0; index < ids.length; index += 10) await Promise.all(ids.slice(index, index + 10).map(removeBoard))
  const projects = [...projectIds]
  for (let index = 0; index < projects.length; index += 10)
    await Promise.all(
      projects.slice(index, index + 10).map(async (projectId) => {
        await db.recursiveDelete(db.doc(`projectShares/${projectId}`)).catch(() => {})
        await db.recursiveDelete(db.doc(`projectShareViews/${projectId}`)).catch(() => {})
        await db.doc(`projectClaims/${projectId}`).delete().catch(() => {})
        await rtdb.ref(`projectAccess/${projectId}`).remove().catch(() => {})
      }),
    )
  const uidList = [...uids]
  for (let index = 0; index < uidList.length; index += 10)
    await Promise.all(uidList.slice(index, index + 10).map((uid) => db.recursiveDelete(db.doc(`users/${uid}`)).catch(() => {})))
  for (const uidChunk of chunk([...uids], 1000)) if (uidChunk.length) await auth.deleteUsers(uidChunk)
  log(`[v2-dev cleanup] users=${uids.size} boards=${boardIds.size} projects=${projectIds.size}`)
  return { users: uids.size, boards: boardIds.size, projects: projectIds.size }
}

function chunk(list, size) {
  const out = []
  for (let index = 0; index < list.length; index += size) out.push(list.slice(index, index + size))
  return out.length ? out : [[]]
}

/** `node tests/v2-dev/dev-env.mjs cleanup` removes all test data; `probe` checks sign-in works. */
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const command = process.argv[2]
  if (command === 'cleanup') await cleanupDevTestData()
  else if (command === 'probe') {
    const user = await createTestUser('probe')
    const token = await user.token()
    const { apiKey } = devWebConfig()
    const response = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${apiKey}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, returnSecureToken: true }),
    })
    const body = await response.json()
    const claims = body.idToken ? JSON.parse(Buffer.from(body.idToken.split('.')[1], 'base64url')) : null
    console.log(
      claims
        ? `probe OK: provider=${claims.firebase.sign_in_provider} email_verified=${claims.email_verified}`
        : `probe FAILED: ${JSON.stringify(body.error)}`,
    )
    await devAdmin().auth.deleteUser(user.uid)
  } else console.log('usage: node tests/v2-dev/dev-env.mjs cleanup|probe')
  process.exit(0)
}
