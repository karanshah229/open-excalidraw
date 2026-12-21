// Shared kit for the real-dev security and server suites (security-dev.mjs, server-dev.mjs).
//
// Every check acts through the Firebase JS client SDK, so it passes the DEPLOYED rules and
// callables exactly like the browser. The Admin SDK is used only as the oracle (reads of test
// documents) and to seed legacy (v1) data that no client can write any more.
//
// Safety: dev project only (assertDevProject), test users only (`coretest-` uids from
// createTestUser; anonymous actors are tracked and deleted by `closeAll()`), and every Admin
// write goes through `assertTestPath`, which refuses paths not owned by a `coretest-` user.
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { appCheckOn, appCheckToken, assertDevProject, devAdmin, devWebConfig, repoRoot, TEST_PREFIX, DEV_PROJECT, DEV_BUCKET } from './dev-env.mjs'

assertDevProject()

const appRequire = createRequire(join(repoRoot, 'apps', 'whiteboard', 'package.json'))
export const fbApp = appRequire('firebase/app')
export const fbAuth = appRequire('firebase/auth')
export const fbFs = appRequire('firebase/firestore')
export const fbSt = appRequire('firebase/storage')
export const fbDb = appRequire('firebase/database')
export const fbFn = appRequire('firebase/functions')
export const fbAc = appRequire('firebase/app-check')
fbFs.setLogLevel('silent')
export const format = await import(new URL('../../functions/lib/v2/format.js', import.meta.url))

/** Callable region, read from the app's dev env file (the value is printed nowhere). */
export function callableRegion() {
  const env = readFileSync(join(repoRoot, 'apps', 'whiteboard', '.env.development'), 'utf8')
  return env.match(/^VITE_FIREBASE_SYNC_ACCESS_FUNCTION_REGION=(.*)$/m)?.[1]?.trim().replace(/^["']|["']$/g, '') || 'us-central1'
}
export const REGION = callableRegion()
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
export const nowIso = () => new Date().toISOString()
export const uuid = () => randomUUID()

// ---------------------------------------------------------------------------------------------
// Actors
// ---------------------------------------------------------------------------------------------
const apps = []
const anonymousUids = []

/** Signs in a client app as `user` (createTestUser result) or anonymously when `user` is null. */
export async function signInActor(label, user) {
  const app = fbApp.initializeApp(devWebConfig(), `${label}-${uuid().slice(0, 8)}`)
  apps.push(app)
  // Every client sends an App Check token, as the real app does (callables may enforce App Check).
  if (appCheckOn)
    fbAc.initializeAppCheck(app, {
      provider: new fbAc.CustomProvider({ getToken: () => appCheckToken() }),
      isTokenAutoRefreshEnabled: false,
    })
  const auth = fbAuth.initializeAuth(app, { persistence: fbAuth.inMemoryPersistence })
  const credential = user
    ? await fbAuth.signInWithCustomToken(auth, await user.token())
    : await fbAuth.signInAnonymously(auth)
  if (!user) anonymousUids.push(credential.user.uid)
  const fs = fbFs.initializeFirestore(app, {})
  const st = fbSt.getStorage(app)
  const db = fbDb.getDatabase(app)
  const fn = fbFn.getFunctions(app, REGION)
  return {
    label,
    uid: credential.user.uid,
    email: user?.email ?? null,
    anonymous: !user,
    app,
    auth,
    fs,
    st,
    db,
    fn,
    idToken: () => credential.user.getIdToken(),
    call: async (name, data) => (await fbFn.httpsCallable(fn, name, { timeout: 540_000 })(data)).data,
  }
}

/** Ends all client apps and removes the anonymous auth users this run created. */
export async function closeAll() {
  for (const app of apps) {
    try {
      fbDb.goOffline(fbDb.getDatabase(app))
    } catch {
      // Already offline or never connected: nothing to end.
    }
    try {
      await fbFs.terminate(fbFs.getFirestore(app))
    } catch {
      // Already terminated: nothing to end.
    }
    await fbApp.deleteApp(app).catch(() => {})
  }
  if (anonymousUids.length) await devAdmin().auth.deleteUsers(anonymousUids).catch(() => {})
}

// ---------------------------------------------------------------------------------------------
// Outcomes and the result ledger
// ---------------------------------------------------------------------------------------------
export function classify(error) {
  const text = `${error?.code ?? ''} ${error?.message ?? ''}`
  if (/permission[-_ ]denied|unauthorized|unauthenticated|PERMISSION_DENIED/i.test(text)) return 'deny'
  if (/object-not-found|not-found|NOT_FOUND/i.test(text)) return 'notfound'
  if (/invalid-argument/i.test(text)) return 'invalid'
  if (/failed-precondition/i.test(text)) return 'precondition'
  return 'error'
}

/** Runs `fn`; returns { result: allow|deny|notfound|invalid|precondition|error, value?, code?, message? }. */
export async function attempt(fn) {
  const started = Date.now()
  try {
    const value = await fn()
    return { result: 'allow', value, ms: Date.now() - started }
  } catch (error) {
    return {
      result: classify(error),
      code: error?.code,
      message: String(error?.message ?? error).slice(0, 300),
      details: error?.details,
      ms: Date.now() - started,
    }
  }
}

export class Ledger {
  constructor(name) {
    this.name = name
    this.rows = []
    this.notes = []
  }
  /** `expected`: allow | deny | notfound | invalid | ... or an array of acceptable results. */
  record(section, actor, op, expected, outcome, extra = {}) {
    const acceptable = Array.isArray(expected) ? expected : [expected]
    const pass = acceptable.includes(outcome.result)
    const row = {
      section,
      actor,
      op,
      expected: acceptable.join('|'),
      actual: outcome.result,
      pass,
      kind: pass ? 'ok' : outcome.result === 'allow' ? 'UNEXPECTED-ALLOW' : acceptable.includes('allow') ? 'UNEXPECTED-DENY' : 'MISMATCH',
      code: outcome.code,
      message: pass ? undefined : outcome.message,
      ms: outcome.ms,
      ...extra,
    }
    this.rows.push(row)
    const mark = pass ? 'ok  ' : row.kind
    console.log(`${mark.padEnd(16)} [${section}] ${actor.padEnd(14)} ${op} -> ${outcome.result}${pass ? '' : ` (expected ${row.expected}) ${outcome.code ?? ''} ${outcome.message ?? ''}`}`)
    return row
  }
  async check(section, actor, op, expected, fn, extra) {
    return this.record(section, actor, op, expected, await attempt(fn), extra)
  }
  /** Plain assertion (oracle) rows. */
  assert(section, op, condition, detail) {
    const row = { section, actor: 'oracle', op, expected: 'true', actual: String(Boolean(condition)), pass: Boolean(condition), kind: condition ? 'ok' : 'ASSERT-FAIL', detail }
    this.rows.push(row)
    console.log(`${(condition ? 'ok' : 'ASSERT-FAIL').padEnd(16)} [${section}] ${op}${detail !== undefined ? ` :: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`)
    return row
  }
  note(section, text, data) {
    this.notes.push({ section, text, data })
    console.log(`note             [${section}] ${text}${data !== undefined ? ` :: ${JSON.stringify(data)}` : ''}`)
  }
  summary() {
    const failed = this.rows.filter((row) => !row.pass)
    return {
      suite: this.name,
      at: nowIso(),
      total: this.rows.length,
      passed: this.rows.length - failed.length,
      unexpectedAllow: failed.filter((row) => row.kind === 'UNEXPECTED-ALLOW'),
      unexpectedDeny: failed.filter((row) => row.kind === 'UNEXPECTED-DENY'),
      otherFailures: failed.filter((row) => row.kind !== 'UNEXPECTED-ALLOW' && row.kind !== 'UNEXPECTED-DENY'),
      notes: this.notes,
    }
  }
  write() {
    const dir = process.env.V2_DEV_RESULTS ?? join(tmpdir(), 'v2-dev-results')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `${this.name}-${Date.now()}.json`)
    writeFileSync(file, JSON.stringify({ summary: this.summary(), rows: this.rows }, null, 2))
    const s = this.summary()
    console.log(`\n== ${this.name}: ${s.passed}/${s.total} as expected; unexpected allows ${s.unexpectedAllow.length}, unexpected denies ${s.unexpectedDeny.length}, other ${s.otherFailures.length}`)
    for (const row of [...s.unexpectedAllow, ...s.unexpectedDeny, ...s.otherFailures])
      console.log(`   ${row.kind} [${row.section}] ${row.actor} ${row.op} -> ${row.actual} (expected ${row.expected}) ${row.code ?? ''} ${row.message ?? row.detail ?? ''}`)
    console.log(`results: ${file}`)
    return file
  }
}

// ---------------------------------------------------------------------------------------------
// Admin oracle and guarded admin writes
// ---------------------------------------------------------------------------------------------
export async function adminGet(path) {
  const snapshot = await devAdmin().db.doc(path).get()
  return snapshot.exists ? snapshot.data() : null
}

export async function waitFor(label, probe, { timeout = 60_000, interval = 400 } = {}) {
  const started = Date.now()
  for (;;) {
    const value = await probe()
    if (value) return { value, ms: Date.now() - started }
    if (Date.now() - started > timeout) throw new Error(`timed out after ${timeout} ms waiting for ${label}`)
    await sleep(interval)
  }
}

/** Refuses any Admin write outside data owned by a `coretest-` user (checked against Firestore). */
export async function assertTestPath(path, ownerHint) {
  const parts = path.split('/')
  if (parts[0] === 'users') {
    if (!parts[1]?.startsWith(TEST_PREFIX)) throw new Error(`refusing admin write ${path}`)
    return
  }
  if (['boardScenes', 'boardShares', 'sceneHeads', 'slideNotes', 'boards'].includes(parts[0])) {
    const boardId = parts[1]
    for (const owned of [`boardShares/${boardId}`, `sceneHeads/${boardId}`, `boardScenes/${boardId}`]) {
      const ownerId = (await adminGet(owned))?.ownerId
      if (ownerId !== undefined) {
        if (!String(ownerId).startsWith(TEST_PREFIX)) throw new Error(`refusing admin write ${path}: owner ${ownerId}`)
        return
      }
    }
    if (ownerHint?.startsWith(TEST_PREFIX)) return
    throw new Error(`refusing admin write ${path}: unknown owner`)
  }
  throw new Error(`refusing admin write ${path}: outside test paths`)
}

export async function adminSet(path, data, ownerHint) {
  await assertTestPath(path, ownerHint)
  await devAdmin().db.doc(path).set(data, { merge: true })
}

// ---------------------------------------------------------------------------------------------
// App flows (the same writes and callables the app makes)
// ---------------------------------------------------------------------------------------------
/** workspace-api performWorkspaceSync: the owner writes the private project document. */
export async function createProject(owner, name = 'Core project') {
  const id = uuid()
  const now = nowIso()
  await fbFs.setDoc(fbFs.doc(owner.fs, 'users', owner.uid, 'projects', id), {
    id,
    name,
    ownerId: owner.uid,
    members: [{ principalId: owner.uid, role: 'owner' }],
    createdAt: now,
    updatedAt: now,
  })
  return id
}

/**
 * workspace-api: the owner writes the private board metadata (no scene); publishProjectBoard
 * then creates boardShares/{id}. Returns { boardId, publishMs }.
 */
export async function createBoard(owner, projectId, name = 'Core board', { waitShare = true } = {}) {
  const id = uuid()
  const now = nowIso()
  await fbFs.setDoc(fbFs.doc(owner.fs, 'users', owner.uid, 'projects', projectId, 'boards', id), {
    id,
    projectId,
    name,
    active: true,
    createdAt: now,
    updatedAt: now,
    revision: 0,
    baseRevision: 0,
    syncStatus: 'synced',
    syncAttempts: 0,
    nextSyncAt: null,
    lastSyncError: null,
    formatVersion: 1,
  })
  let publishMs = null
  if (waitShare) publishMs = (await waitFor(`boardShares/${id}`, () => adminGet(`boardShares/${id}`))).ms
  return { boardId: id, projectId, publishMs }
}

/** The app's first open (scene-reader-v2 ensureV2Head). */
export const ensureHead = (actor, boardId, projectId) =>
  actor.call('migrateBoardToV2', { boardId, ...(projectId ? { projectId } : {}) })

const member = (email, role) => [email.toLowerCase(), { email: email.toLowerCase(), role, addedAt: nowIso() }]

/** project-service boardAccess(..., 'share', policy) as the share dialog sends it. */
export async function shareBoard(owner, boardId, projectId, { link = null, members = {}, inherit = true } = {}) {
  const current = await adminGet(`boardShares/${boardId}`)
  const collaborators = Object.fromEntries(Object.entries(members).map(([email, role]) => member(email, role)))
  return owner.call('manageBoardAccess', {
    boardId,
    projectId,
    action: 'share',
    policy: {
      generalAccess: link ? 'anyone_with_link' : 'restricted',
      generalRole: link ?? 'viewer',
      collaborators,
      invitedEmails: Object.keys(collaborators),
      inheritProjectAccess: inherit,
      accessRevision: current?.accessRevision ?? 0,
    },
    expectedRevision: current?.accessRevision ?? 0,
  })
}

/** project-service manage(projectId, 'share', { policy }). */
export async function shareProject(owner, projectId, { link = null, members = {} } = {}) {
  const current = await adminGet(`projectShares/${projectId}`)
  const collaborators = Object.fromEntries(Object.entries(members).map(([email, role]) => member(email, role)))
  return owner.call('manageProject', {
    projectId,
    action: 'share',
    policy: {
      generalAccess: link ? 'anyone_with_link' : 'restricted',
      generalRole: link ?? 'viewer',
      collaborators,
      invitedEmails: Object.keys(collaborators),
    },
    expectedRevision: current?.accessRevision ?? 0,
  })
}

// ---------------------------------------------------------------------------------------------
// Scene content (as firebase-cloud-backend.ts writes it)
// ---------------------------------------------------------------------------------------------
export function rect(id, x = 0, y = 0, version = 1) {
  return {
    id,
    type: 'rectangle',
    x,
    y,
    width: 100,
    height: 60,
    angle: 0,
    strokeColor: '#1e1e1e',
    backgroundColor: 'transparent',
    fillStyle: 'solid',
    strokeWidth: 2,
    strokeStyle: 'solid',
    roughness: 1,
    opacity: 100,
    groupIds: [],
    frameId: null,
    index: 'a0',
    roundness: null,
    seed: 1,
    version,
    versionNonce: 1000 + version,
    isDeleted: false,
    boundElements: null,
    updated: Date.now(),
    link: null,
    locked: false,
  }
}

export const sceneBytes = (elements, files = {}) =>
  format.encodeSceneObject(format.createSceneObject({ elements, appState: { viewBackgroundColor: '#ffffff' }, files }))

export const objectName = (revision) => `${revision}-${uuid()}.json.gz`

export async function readHeadAs(actor, boardId) {
  const snapshot = await fbFs.getDocFromServer(fbFs.doc(actor.fs, 'sceneHeads', boardId))
  return snapshot.exists() ? snapshot.data() : null
}

/** Uploads a scene object for `revision` with the client's custom metadata. Returns the path. */
export async function uploadScene(actor, boardId, revision, bytes, binding, contentType = 'application/gzip') {
  const path = format.sceneObjectPath(boardId, revision, uuid())
  await fbSt.uploadBytes(fbSt.ref(actor.st, path), bytes, {
    contentType,
    customMetadata: { uploaderUid: actor.uid, ownerId: binding.ownerId, projectId: binding.projectId ?? '' },
  })
  return path
}

/** The client's CAS commit (transaction.update with the client-owned fields; head format 3, as the app). */
export async function commitHead(actor, boardId, baseRevision, write, { revision = baseRevision + 1, extra = {} } = {}) {
  const reference = fbFs.doc(actor.fs, 'sceneHeads', boardId)
  return fbFs.runTransaction(actor.fs, async (tx) => {
    await tx.get(reference)
    const fields = {
      formatVersion: 3,
      revision,
      objectPath: write.objectPath,
      sha256: write.sha256,
      sizeBytes: write.sizeBytes,
      elementCount: write.elementCount,
      updatedAt: fbFs.serverTimestamp(),
      updatedBy: actor.uid,
      reason: write.reason ?? 'edit',
      label: write.label ?? null,
      ...extra,
    }
    tx.update(reference, fields)
    return fields
  })
}

/**
 * A delta document as the app writes it (delta saves): a set in a transaction without reads, so the
 * rules evaluate a create (an existing id is an update, which they deny). `fields` overrides keys.
 */
export async function createDeltaAs(actor, boardId, { id = `sec-${uuid()}`, baseRevision = 1, elements = [rect('d')], fields = {} } = {}) {
  const body = format.encodeDeltaBody({ elements, files: {}, fileIds: [] })
  const reference = fbFs.doc(actor.fs, 'sceneHeads', boardId, 'deltas', id)
  await fbFs.runTransaction(actor.fs, async (tx) => {
    tx.set(reference, {
      formatVersion: 1,
      baseRevision,
      body: fbFs.Bytes.fromUint8Array(body),
      sizeBytes: body.byteLength,
      elementCount: elements.length,
      createdAt: fbFs.serverTimestamp(),
      createdBy: actor.uid,
      ...fields,
    })
  })
  return id
}

/** Full client save: read head, upload object, CAS head. Returns { revision, objectPath }. */
export async function saveScene(actor, boardId, elements, { reason = 'edit', label = null, files = {} } = {}) {
  const head = await readHeadAs(actor, boardId)
  const revision = head.revision + 1
  const bytes = sceneBytes(elements, files)
  const objectPath = await uploadScene(actor, boardId, revision, bytes, { ownerId: head.ownerId, projectId: head.projectId })
  await commitHead(actor, boardId, head.revision, {
    objectPath,
    sha256: format.sha256Hex(bytes),
    sizeBytes: bytes.byteLength,
    elementCount: elements.length,
    reason,
    label,
  })
  return { revision, objectPath }
}

export const pngBytes = () =>
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  )

export { DEV_PROJECT, DEV_BUCKET, devAdmin }
