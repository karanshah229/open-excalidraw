// Shared helpers for the v2 client emulator suites (run under tsx inside `firebase emulators:exec`).
import { connectEmulatorServices } from '../../apps/whiteboard/src/features/board-core/services.ts'
import { createV2BoardSession } from '../../apps/whiteboard/src/features/board-core/v2-board-session.ts'
import { ManualConnectivity } from '../../apps/whiteboard/src/features/board-core/runtime.ts'
import { MemoryKeyValueBackend } from '../../apps/whiteboard/src/features/board-core/local-scene-store.ts'
import { encodeDeltaBody, sceneDeltaPath } from '../../apps/whiteboard/src/features/board-core/format.ts'

export const PROJECT_ID = 'demo-v2-client'
export const PORTS = { auth: 9610, firestore: 9620, database: 9630, storage: 9640 }
const HOST = '127.0.0.1'
const ADMIN = { Authorization: 'Bearer owner', 'Content-Type': 'application/json' }

let appCounter = 0

/** A signed-in (anonymous) client with its own Firebase app instance. */
export async function client(label = 'client') {
  const services = connectEmulatorServices({
    projectId: PROJECT_ID,
    host: HOST,
    ports: PORTS,
    appName: `${label}-${++appCounter}`,
  })
  const uid = await services.signIn()
  return { ...services, uid, label }
}

export const newBoardId = () => `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
export const newProjectId = () => `p${Math.random().toString(36).slice(2, 10)}`

function toFirestoreValue(value) {
  if (value === null || value === undefined) return { nullValue: null }
  if (typeof value === 'boolean') return { booleanValue: value }
  if (typeof value === 'number')
    return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value }
  if (typeof value === 'string') return { stringValue: value }
  if (value instanceof Date) return { timestampValue: value.toISOString() }
  if (Array.isArray(value)) return { arrayValue: { values: value.map(toFirestoreValue) } }
  return { mapValue: { fields: Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toFirestoreValue(v)])) } }
}

/** Writes a Firestore document bypassing rules (emulator admin token). */
export async function adminSetDoc(path, data) {
  const url = `http://${HOST}:${PORTS.firestore}/v1/projects/${PROJECT_ID}/databases/(default)/documents/${path}`
  const response = await fetch(url, {
    method: 'PATCH',
    headers: ADMIN,
    body: JSON.stringify({
      fields: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, toFirestoreValue(v)])),
    }),
  })
  if (!response.ok) throw new Error(`adminSetDoc ${path}: ${response.status} ${await response.text()}`)
}

/** Writes an RTDB value bypassing rules. */
export async function adminSetRtdb(path, value) {
  const url = `http://${HOST}:${PORTS.database}/${path}.json?ns=${PROJECT_ID}-default-rtdb`
  const response = await fetch(url, { method: 'PUT', headers: ADMIN, body: JSON.stringify(value) })
  if (!response.ok) throw new Error(`adminSetRtdb ${path}: ${response.status} ${await response.text()}`)
}

export async function adminGetRtdb(path) {
  const url = `http://${HOST}:${PORTS.database}/${path}.json?ns=${PROJECT_ID}-default-rtdb`
  const response = await fetch(url, { headers: ADMIN })
  return response.json()
}

/**
 * storage.rules authorize from the server-maintained storageAccess/{boardId} (Cloud Functions keep
 * it current; see functions/src/v2/storage-access.ts). These suites run without the functions
 * emulator, so seeding calls the REAL refreshStorageAccess (functions/lib, built) through an Admin
 * app aimed at this suite's Firestore emulator, exactly what the metadata/policy triggers do.
 */
let storageAccessModule
let adminReady = false
/** The default Admin app, aimed at this suite's emulators (functions/lib modules use it). */
async function adminApp() {
  if (adminReady) return
  process.env.FIRESTORE_EMULATOR_HOST ??= `${HOST}:${PORTS.firestore}`
  process.env.FIREBASE_STORAGE_EMULATOR_HOST ??= `${HOST}:${PORTS.storage}`
  const { createRequire } = await import('node:module')
  const adminRequire = createRequire(new URL('../../functions/package.json', import.meta.url))
  const { getApps, initializeApp } = adminRequire('firebase-admin/app')
  if (!getApps().length) initializeApp({ projectId: PROJECT_ID, storageBucket: `${PROJECT_ID}.appspot.com` })
  adminReady = true
}

export async function refreshStorageAccess(boardId, hint) {
  if (!storageAccessModule) {
    await adminApp()
    storageAccessModule = await import(new URL('../../functions/lib/v2/storage-access.js', import.meta.url).href)
  }
  return storageAccessModule.refreshStorageAccess(boardId, hint)
}

/**
 * The real compaction (functions/lib/v2/compact.js, forced as the daily backstop does) until no
 * delta is pending; one run folds at most 500. Returns the outcomes.
 */
export async function compactNow(boardId) {
  await adminApp()
  const { compactBoard } = await import(new URL('../../functions/lib/v2/compact.js', import.meta.url).href)
  const outcomes = []
  for (;;) {
    const outcome = await compactBoard(boardId, { force: true })
    outcomes.push(outcome)
    if (outcome.state !== 'committed') return outcomes
  }
}

const documentName = (path) => `projects/${PROJECT_ID}/databases/(default)/documents/${path}`

/** Commits Firestore writes bypassing rules (emulator admin token), 500 per request. */
async function adminCommit(writes) {
  const url = `http://${HOST}:${PORTS.firestore}/v1/projects/${PROJECT_ID}/databases/(default)/documents:commit`
  for (let start = 0; start < writes.length; start += 500) {
    const response = await fetch(url, {
      method: 'POST',
      headers: ADMIN,
      body: JSON.stringify({ writes: writes.slice(start, start + 500) }),
    })
    if (!response.ok) throw new Error(`adminCommit: ${response.status} ${await response.text()}`)
  }
}

/**
 * Delta documents as the Admin SDK writes them (tests/v2-backend/helpers.mjs `putDelta`).
 * `deltas`: [{ id, body: { elements, appState? }, createdAtMs }].
 */
export async function adminPutDeltas(boardId, deltas) {
  const writes = await Promise.all(
    deltas.map(async ({ id, body, createdAtMs }) => {
      const bytes = await encodeDeltaBody({ files: {}, fileIds: [], ...body })
      return {
        update: {
          name: documentName(sceneDeltaPath(boardId, id)),
          fields: {
            formatVersion: { integerValue: '1' },
            baseRevision: { integerValue: '1' },
            body: { bytesValue: Buffer.from(bytes).toString('base64') },
            sizeBytes: { integerValue: String(bytes.byteLength) },
            elementCount: { integerValue: String(body.elements.length) },
            createdAt: { timestampValue: new Date(createdAtMs).toISOString() },
            createdBy: { stringValue: 'u_delta' },
          },
        },
      }
    }),
  )
  await adminCommit(writes)
}

/** Deletes documents bypassing rules (what compaction does to the deltas it folded). */
export async function adminDeleteDocs(paths) {
  await adminCommit(paths.map((path) => ({ delete: documentName(path) })))
}

/** Closes the Admin app opened by refreshStorageAccess (so the test process can exit). */
export async function closeAdmin() {
  if (!adminReady) return
  const { createRequire } = await import('node:module')
  const adminRequire = createRequire(new URL('../../functions/package.json', import.meta.url))
  const { getApps, deleteApp } = adminRequire('firebase-admin/app')
  await Promise.all(getApps().map((app) => deleteApp(app)))
}

/**
 * Seeds the workspace metadata the v2 rules check: the owner's project and
 * active board docs, and (for shared boards) the share policy plus its RTDB
 * access mirror; then derives storageAccess/{boardId} as the triggers would.
 */
export async function seedBoard({ ownerId, boardId, projectId, share = null }) {
  await adminSetDoc(`users/${ownerId}/projects/${projectId}`, { ownerId, name: 'Project' })
  await adminSetDoc(`users/${ownerId}/projects/${projectId}/boards/${boardId}`, {
    active: true,
    name: 'Board',
    projectId,
  })
  await adminSetRtdb(`boardAccess/${boardId}`, {
    ownerId,
    ownerActive: true,
    projectId,
    blocked: false,
    publicRead: Boolean(share),
    publicWrite: share === 'editor',
    inheritProjectAccess: false,
  })
  if (share)
    await adminSetDoc(`boardShares/${boardId}`, {
      ownerId,
      projectId,
      generalAccess: 'anyone_with_link',
      generalRole: share,
      inheritProjectAccess: false,
    })
  await refreshStorageAccess(boardId, { ownerId, projectId })
}

export function session(
  c,
  boardId,
  { projectId, ownerId, role = 'owner', room = false, local, connectivity, getRenderedElements, deltaSaves = false } = {},
) {
  const remotes = []
  const options = {
    boardId,
    mode: 'cloud',
    role,
    identity: { uid: c.uid, name: c.label, color: '#123456' },
    ownerUid: c.uid,
    boardOwnerId: ownerId,
    projectId,
    local: local ?? new MemoryKeyValueBackend(),
    cloud: c.cloud,
    room: room ? c.createRoom(boardId) : null,
    connectivity: connectivity ?? new ManualConnectivity(true),
    activity: { subscribe: () => () => {} },
    getRenderedElements,
    // Fast save cadence, kept well below the (shortened) peer fallback as in production. Delta saves
    // are chosen per session (not from VITE_DELTA_SAVES), so the full-write suites stay as they are.
    cloudOptions: {
      debounceMs: 30,
      maxWaitMs: 200,
      minIntervalMs: 50,
      conflictBaseMs: 20,
      retryBaseMs: 200,
      retryMaxMs: 1000,
      deltaSaves,
    },
    peerFallbackMs: 400,
    peerJitterMs: 100,
  }
  const s = createV2BoardSession(options)
  s.remote$.subscribe((update) => update && remotes.push(update))
  return { session: s, remotes, transport: options.room, options }
}

export function el(id, version = 1, versionNonce = 1, extra = {}) {
  return {
    id,
    type: 'rectangle',
    x: 0,
    y: 0,
    width: 10,
    height: 10,
    version,
    versionNonce,
    isDeleted: false,
    updated: Date.now(),
    ...extra,
  }
}

export const scene = (elements, extra = {}) => ({ elements, appState: {}, files: {}, ...extra })

export async function waitFor(condition, timeoutMs = 10000, label = 'condition') {
  const start = Date.now()
  for (;;) {
    if (await condition()) return
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out after ${timeoutMs} ms waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

export const settled = (s) => {
  const status = s.status$.get()
  return status.kind === 'synced' && !status.pending
}
