// `--target dev`: the runtime scenarios against the REAL dev Firebase project
// (open-excalidraw-dev-2) instead of the emulators. Same app build approach (production
// bundle, `import.meta.env.DEV` forced on, served by `vite preview`), but built in Vite mode
// `development` so it reads apps/whiteboard/.env.development (the dev web config).
//
// Safety:
// - tests/v2-dev/dev-env.mjs `assertDevProject()` refuses anything but the dev project, and the
//   built bundle is checked to contain the dev project id and not the production one.
// - Users come from `createTestUser` (uid/email start with `coretest-`); boards are created by
//   them through the UI, so everything this target writes belongs to test users.
// - The inventory reads ONLY the measured board's own paths (see dev-inventory below) and the
//   owner's own project list; it never lists collections or buckets globally.
// - Anonymous collaboration guests (s7) are real anonymous Auth users on dev; their uids are
//   collected when their session closes and deleted (after an isAnonymous check) in stop().
// - Credentials and tokens are never printed.
import fs from 'node:fs/promises'
import net from 'node:net'
import { resolve, join } from 'node:path'
import puppeteer from 'puppeteer-core'
import { WORK_DIR, CHROME_PATH } from '../lib/paths.mjs'
import { buildApp, previewApp } from '../lib/vite-build.mjs'

const DEV_ENV_MODULE = new URL('../../../tests/v2-dev/dev-env.mjs', import.meta.url)
const PORTS = [9380, 9381, 9382, 9383, 9384, 9385, 9386, 9387, 9388, 9389]
// Never the shared dev server.
const RESERVED_PORTS = new Set([5173])

const portFree = (port) =>
  new Promise((done) => {
    const server = net.createServer()
    server.once('error', () => done(false))
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => server.close(() => done(true)))
  })

/** Real Firebase endpoints -> the harness's measurement categories (see network-classes.mjs). */
export function createDevClassifier(appUrl) {
  const appOrigin = new URL(appUrl).origin
  return function classify(rawUrl) {
    let url
    try {
      url = new URL(rawUrl)
    } catch {
      return { category: 'other', name: '' }
    }
    const host = url.hostname
    if (url.origin === appOrigin) return { category: 'app', name: url.pathname }
    if (host.endsWith('.cloudfunctions.net'))
      return { category: 'callable', name: url.pathname.split('/').filter(Boolean).pop() || '' }
    if (host.endsWith('.run.app')) return { category: 'callable', name: host.split('-')[0] }
    if (host === 'firestore.googleapis.com') {
      if (url.pathname.includes('/Listen/channel')) return { category: 'firestore.listen', name: 'Listen' }
      if (url.pathname.includes('/Write/channel')) return { category: 'firestore.write', name: 'Write' }
      return { category: 'firestore.rest', name: url.pathname.split(':').pop() }
    }
    if (host.endsWith('.firebaseio.com') || host.endsWith('.firebasedatabase.app'))
      return { category: 'rtdb', name: url.protocol.startsWith('ws') ? 'ws' : 'http' }
    if (host === 'firebasestorage.googleapis.com' || host === 'storage.googleapis.com')
      return { category: 'storage', name: url.pathname.replace(/\/o\/.*/, '/o/*') }
    if (host === 'identitytoolkit.googleapis.com' || host === 'securetoken.googleapis.com')
      return { category: 'auth', name: url.pathname.split('/').pop() }
    return { category: 'other', name: `${host}${url.pathname}`.slice(0, 120) }
  }
}

// ---------------------------------------------------------------------------------------------
// Inventory: the measured board's own Firestore documents, Storage objects and RTDB nodes.

/** Every existing document under `ref` (itself included), recursively through subcollections. */
async function walkDoc(ref, out) {
  const [snap, collections] = await Promise.all([ref.get(), ref.listCollections()])
  if (snap.exists) out.push({ path: ref.path, bytes: Buffer.byteLength(JSON.stringify(snap.data() ?? {})) })
  for (const collection of collections) {
    const docs = await collection.listDocuments()
    await Promise.all(docs.map((d) => walkDoc(d, out)))
  }
}

function devInventory(admin) {
  const { db, bucket, rtdb } = admin
  return async function takeInventory({ boardId, ownerUid }) {
    if (!boardId || !/^[A-Za-z0-9_-]+$/.test(boardId)) throw new Error(`dev inventory: bad board id "${boardId}"`)
    if (!ownerUid?.startsWith('coretest-')) throw new Error('dev inventory: owner is not a coretest- user')
    const docs = []
    const roots = ['sceneHeads', 'storageAccess', 'boardShares', 'boardShareViews', 'boardScenes', 'slideNotes'].map(
      (c) => db.doc(`${c}/${boardId}`),
    )
    // Board metadata lives under the (test) owner's own projects; listed on every inventory so a
    // project created between two inventories cannot make an existing board look new.
    const projects = (await db.collection(`users/${ownerUid}/projects`).listDocuments()).map((d) => d.id)
    for (const p of projects) roots.push(db.doc(`users/${ownerUid}/projects/${p}/boards/${boardId}`))
    await Promise.all(roots.map((r) => walkDoc(r, docs)))

    const [files] = await bucket.getFiles({ prefix: `boards/${boardId}/` })
    const objects = files.map((f) => ({ path: f.name, bytes: Number(f.metadata.size || 0) }))

    const sizes = await Promise.all(
      [`rooms/${boardId}`, `boardAccess/${boardId}`].map(async (path) => {
        const value = (await rtdb.ref(path).get()).val()
        return value == null ? 0 : Buffer.byteLength(JSON.stringify(value))
      }),
    )
    return { docs, objects, rtdb: sizes[0] + sizes[1], at: Date.now() }
  }
}

// ---------------------------------------------------------------------------------------------
// Sign-in: custom token -> ID token over REST, outside any timed window; the session seeds
// the Firebase SDK's persisted-user record into IndexedDB (same as the emulator path).

async function identity(apiKey, method, body) {
  const response = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:${method}?key=${apiKey}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const json = await response.json()
  if (!response.ok) throw new Error(`identitytoolkit ${method} failed: ${json.error?.message ?? response.status}`)
  return json
}

async function devOwner(devEnv, apiKey) {
  const user = await devEnv.createTestUser('measure-owner')
  const signIn = async () => {
    const token = await user.token()
    const session = await identity(apiKey, 'signInWithCustomToken', { token, returnSecureToken: true })
    const info = (await identity(apiKey, 'lookup', { idToken: session.idToken })).users[0]
    user.persisted = {
      uid: info.localId,
      email: info.email ?? user.email,
      emailVerified: Boolean(info.emailVerified),
      displayName: info.displayName ?? user.name,
      isAnonymous: false,
      photoURL: info.photoUrl ?? null,
      phoneNumber: null,
      tenantId: null,
      providerData: (info.providerUserInfo ?? []).map((p) => ({
        providerId: p.providerId,
        uid: p.rawId ?? p.federatedId ?? info.localId,
        displayName: p.displayName ?? null,
        email: p.email ?? null,
        phoneNumber: null,
        photoURL: p.photoUrl ?? null,
      })),
      stsTokenManager: {
        refreshToken: session.refreshToken,
        accessToken: session.idToken,
        expirationTime: Date.now() + Number(session.expiresIn) * 1000,
      },
      createdAt: String(info.createdAt ?? Date.now()),
      lastLoginAt: String(info.lastLoginAt ?? Date.now()),
      apiKey,
      appName: '[DEFAULT]',
    }
  }
  await signIn()
  // Called by openSession before seeding: re-sign in when the ID token has < 10 min left, so
  // no token refresh lands inside a timed window of a fresh context.
  user.ensureFresh = async () => {
    if (user.persisted.stsTokenManager.expirationTime - Date.now() < 10 * 60_000) await signIn()
  }
  return user
}

/** Reads the anonymous uid (if any) a guest page signed in with. */
const readAnonymousUid = (page) =>
  page
    .evaluate(
      () =>
        new Promise((done) => {
          const open = indexedDB.open('firebaseLocalStorageDb')
          open.onerror = () => done(null)
          open.onsuccess = () => {
            try {
              const req = open.result
                .transaction('firebaseLocalStorage', 'readonly')
                .objectStore('firebaseLocalStorage')
                .getAll()
              req.onsuccess = () => {
                const user = req.result.find((r) => String(r.fbase_key).startsWith('firebase:authUser:'))?.value
                done(user?.isAnonymous ? user.uid : null)
              }
              req.onerror = () => done(null)
            } catch {
              done(null)
            }
          }
        }),
    )
    .catch(() => null)

// ---------------------------------------------------------------------------------------------

export async function startDevEnvironment({ log = console.log, skipBuild = false } = {}) {
  for (const k of Object.keys(process.env))
    if (/_EMULATOR_HOST$/.test(k)) throw new Error(`--target dev: unset ${k} first`)
  const devEnv = await import(DEV_ENV_MODULE.href)
  devEnv.assertDevProject()
  const { apiKey, projectId } = devEnv.devWebConfig()
  const admin = devEnv.devAdmin()

  const outDir = resolve(WORK_DIR, 'app-measure-dev')
  if (!skipBuild) {
    log('[env] building app against dev Firebase (mode development, test hooks on)')
    // Inline VITE_* variables win over .env files: keep the MCP bridge away from a developer's
    // real bridge, and make sure nothing switches the build to the emulators.
    const saved = { bridge: process.env.VITE_MCP_BRIDGE_URL, emu: process.env.VITE_USE_FIREBASE_EMULATOR }
    process.env.VITE_MCP_BRIDGE_URL = 'ws://127.0.0.1:9399'
    process.env.VITE_USE_FIREBASE_EMULATOR = 'false'
    try {
      await buildApp({ outDir, testHooks: true, mode: 'development' })
    } finally {
      for (const [k, v] of [
        ['VITE_MCP_BRIDGE_URL', saved.bridge],
        ['VITE_USE_FIREBASE_EMULATOR', saved.emu],
      ])
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
    }
  }
  // The bundle must target dev, never production.
  const assets = join(outDir, 'assets')
  let sawDev = false
  for (const f of await fs.readdir(assets)) {
    if (!f.endsWith('.js')) continue
    const text = await fs.readFile(join(assets, f), 'utf8')
    if (text.includes(devEnv.PRODUCTION_PROJECT)) throw new Error(`dev build references the production project (${f})`)
    if (text.includes(projectId)) sawDev = true
  }
  if (!sawDev) throw new Error('dev build does not reference the dev project id')

  // The app reads scene objects with getBytes(), a cross-origin GET that the bucket's CORS policy
  // must allow. Dev allows only a few local origins, so serve the preview on a free allowlisted
  // 127.0.0.1 port (never 5173, the shared dev server); fall back to 9380-9389 only when the bucket
  // allows those. Bucket metadata is read, never changed.
  const [bucketMeta] = await admin.bucket.getMetadata()
  const allowed = new Set(
    (bucketMeta.cors ?? []).filter((rule) => (rule.method ?? []).includes('GET')).flatMap((rule) => rule.origin ?? []),
  )
  const candidates = [
    ...PORTS.filter((p) => allowed.has(`http://127.0.0.1:${p}`)),
    ...[...allowed]
      .map((o) => /^http:\/\/127\.0\.0\.1:(\d+)$/.exec(o)?.[1])
      .filter(Boolean)
      .map(Number)
      .filter((p) => !RESERVED_PORTS.has(p) && !PORTS.includes(p)),
  ]
  let port
  for (const p of candidates)
    if (await portFree(p)) {
      port = p
      break
    }
  if (!port)
    throw new Error(`no free 127.0.0.1 port allowed by the dev bucket's CORS policy (candidates: ${candidates})`)

  const anonymousUids = new Set()
  let app
  let browser
  try {
    app = await previewApp({ outDir, port, mode: 'development' })
    browser = await puppeteer.launch({
      executablePath: CHROME_PATH,
      headless: true,
      protocolTimeout: 600_000,
      args: [
        '--no-first-run',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
      ],
    })
  } catch (error) {
    await app?.close()
    throw error
  }
  log(`[env] app at ${app.url} -> dev project ${projectId}`)
  return {
    target: 'dev',
    projectId,
    appUrl: app.url,
    browser,
    classify: createDevClassifier(app.url),
    takeInventory: devInventory(admin),
    // Give the checkpoint trigger (real Cloud Function, may cold-start) time to run, then take a
    // second inventory: "after trigger" growth per save.
    lateInventoryMs: 12_000,
    createOwner: () => devOwner(devEnv, apiKey),
    async onSessionClose(session) {
      const uid = await readAnonymousUid(session.page)
      if (uid) anonymousUids.add(uid)
    },
    anonymousUids,
    async stop() {
      await browser?.close().catch(() => {})
      await app?.close().catch(() => {})
      // Remove the anonymous guests this run created (only if Auth confirms they are anonymous).
      let removed = 0
      for (const uid of anonymousUids) {
        try {
          const record = await admin.auth.getUser(uid)
          if (record.providerData.length === 0 && !record.email) {
            await admin.auth.deleteUser(uid)
            removed++
          }
        } catch {
          /* already gone */
        }
      }
      if (anonymousUids.size) log(`[env] removed ${removed}/${anonymousUids.size} anonymous guest users`)
    },
  }
}
