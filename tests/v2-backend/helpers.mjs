/** Shared helpers for the v2 backend tests. Emulators only (demo-v2-backend, ports 9500–9599). */
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { after } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const PROJECT = 'demo-v2-backend'
export const BUCKET = `${PROJECT}.appspot.com`
export const RTDB_NS = `${PROJECT}-default-rtdb`
export const repoRoot = fileURLToPath(new URL('../..', import.meta.url))

export function requireEmulators() {
  if (
    process.env.GCLOUD_PROJECT !== PROJECT ||
    !process.env.FIRESTORE_EMULATOR_HOST ||
    !process.env.FIREBASE_DATABASE_EMULATOR_HOST ||
    !process.env.FIREBASE_STORAGE_EMULATOR_HOST ||
    !process.env.V2_BUILD_DIR
  )
    throw new Error('Run through tests/v2-backend/run.mjs (needs demo-v2-backend emulators and V2_BUILD_DIR).')
}
requireEmulators()

const require = createRequire(join(repoRoot, 'functions', 'package.json'))
export const { initializeApp, getApps, deleteApp } = require('firebase-admin/app')
export const { getFirestore, Timestamp, FieldValue } = require('firebase-admin/firestore')
export const { getStorage } = require('firebase-admin/storage')
export const { getDatabase } = require('firebase-admin/database')

if (!getApps().length)
  initializeApp({
    projectId: PROJECT,
    storageBucket: BUCKET,
    databaseURL: `https://${RTDB_NS}.firebaseio.com`,
  })
// Admin RTDB keeps a socket open; close every app so the test process can exit.
after(() => Promise.all(getApps().map((app) => deleteApp(app))))
export const db = getFirestore()
export const bucket = getStorage().bucket()
export const rtdb = getDatabase()

/** Import a compiled module from the temp build, e.g. v2('format') or functionsModule('slide-notes'). */
export const v2 = (name) => import(pathToFileURL(join(process.env.V2_BUILD_DIR, 'v2', `${name}.js`)).href)
export const functionsModule = (name) => import(pathToFileURL(join(process.env.V2_BUILD_DIR, `${name}.js`)).href)

/** Legacy (v1) content writers (tests/v2-wire/legacy-fixture.mjs) aimed at this suite's emulator. */
const legacyFixture = await import('../v2-wire/legacy-fixture.mjs')
export const seedLegacyChunkedBoard = (options) =>
  legacyFixture.seedLegacyChunkedBoard({ ...options, host: process.env.FIRESTORE_EMULATOR_HOST, project: PROJECT })

export const unique = (label) => `${label}_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`
export const MINUTE = 60_000
export const DAY = 24 * 60 * MINUTE

// ---------------------------------------------------------------------------------------------
// Admin seeding
// ---------------------------------------------------------------------------------------------

/**
 * storage.rules authorize only from storageAccess/{boardId}, which Cloud Functions maintain (the
 * metadata, policy and head triggers and the sharing callables; functions/src/v2/storage-access.ts).
 * Phase A has no functions emulator: after seeding sources with Admin, call the REAL computation
 * here (same Admin app), exactly as the trigger for that write would.
 */
const storageAccessModule = await v2('storage-access')
export const refreshStorageAccess = (boardId, hint) => storageAccessModule.refreshStorageAccess(boardId, hint)
export const refreshProjectStorageAccess = (projectId, ownerIds) =>
  storageAccessModule.refreshProjectStorageAccess(projectId, ownerIds)

/**
 * A board with private metadata and (optionally) a boardShares policy + RTDB access mirror.
 * members: { email: 'editor' | 'viewer' }.
 */
export async function seedBoard({ shared = true, members = {}, generalAccess = 'restricted', generalRole = 'viewer' } = {}) {
  const ownerId = unique('owner')
  const projectId = unique('project')
  const boardId = unique('board')
  await db.doc(`users/${ownerId}/projects/${projectId}`).set({ ownerId, name: 'Project', active: true })
  await db.doc(`users/${ownerId}/projects/${projectId}/boards/${boardId}`).set({ name: 'Board', projectId, active: true })
  if (shared) {
    const emails = Object.keys(members)
    await db.doc(`boardShares/${boardId}`).set({
      ownerId,
      projectId,
      boardName: 'Board',
      generalAccess,
      generalRole,
      inheritProjectAccess: false,
      pending: false,
      invitedEmails: emails,
      collaborators: Object.fromEntries(emails.map((email) => [email, { role: members[email] }])),
    })
    const pipe = (role) => {
      const list = emails.filter((email) => role === 'viewer' || members[email] === 'editor')
      return list.length ? `|${list.join('|')}|` : null
    }
    await rtdb.ref(`boardAccess/${boardId}`).set({
      ownerId,
      projectId,
      ownerActive: true,
      blocked: false,
      publicRead: generalAccess === 'anyone_with_link',
      publicWrite: generalAccess === 'anyone_with_link' && generalRole === 'editor',
      inheritProjectAccess: false,
      readerEmails: pipe('viewer'),
      editorEmails: pipe('editor'),
    })
  }
  // What publishProjectBoard / mirrorBoardAccessToRtdb do for these writes.
  await refreshStorageAccess(boardId, { ownerId, projectId })
  return { ownerId, projectId, boardId }
}

/** Upload an encoded scene object via Admin and return its path, digest and size. */
export async function putSceneObject(boardId, revision, sceneInput, { raw } = {}) {
  const format = await v2('format')
  const path = format.sceneObjectPath(boardId, revision, randomUUID())
  const bytes = raw ?? format.encodeSceneObject(format.createSceneObject(sceneInput))
  await bucket.file(path).save(Buffer.from(bytes), { resumable: false, contentType: 'application/gzip' })
  return { path, sha256: format.sha256Hex(bytes), sizeBytes: bytes.byteLength }
}

export function headDoc({ ownerId, projectId, revision, object, updatedAtMs, reason = 'edit', label = null, elementCount = 1 }) {
  return {
    formatVersion: 2,
    ownerId,
    projectId,
    revision,
    objectPath: object.path,
    sha256: object.sha256,
    sizeBytes: object.sizeBytes,
    elementCount,
    updatedAt: Timestamp.fromMillis(updatedAtMs),
    updatedBy: ownerId,
    reason,
    label,
  }
}

/**
 * A delta document (delta saves) written with Admin, as an editor's save would create it.
 * body: { elements, appState?, files?, fileIds? }; raw: bytes used as the body instead.
 */
export async function putDelta(boardId, deltaId, body, { createdAtMs = Date.now(), createdBy = 'u_delta', baseRevision = 1, raw } = {}) {
  const format = await v2('format')
  const bytes = raw ?? format.encodeDeltaBody({ files: {}, fileIds: [], ...body })
  await db.doc(format.sceneDeltaPath(boardId, deltaId)).set({
    formatVersion: 1,
    baseRevision,
    body: Buffer.from(bytes),
    sizeBytes: bytes.byteLength,
    elementCount: body?.elements?.length ?? 0,
    createdAt: Timestamp.fromMillis(createdAtMs),
    createdBy,
  })
}

export const element = (id, extra = {}) => ({
  id,
  type: 'rectangle',
  x: 0,
  y: 0,
  width: 10,
  height: 10,
  version: 1,
  versionNonce: 1,
  isDeleted: false,
  ...extra,
})
export const imageElement = (id, fileId, extra = {}) => element(id, { type: 'image', fileId, status: 'saved', ...extra })

export async function objectExists(path) {
  const [exists] = await bucket.file(path).exists()
  return exists
}
export async function putFile(boardId, fileId, contentType = 'image/png') {
  const path = `boards/${boardId}/files/${fileId}`
  await bucket.file(path).save(Buffer.from([137, 80, 78, 71, 1, 2, 3]), { resumable: false, contentType })
  return path
}

// ---------------------------------------------------------------------------------------------
// Untrusted client requests (REST + unsigned emulator ID tokens)
// ---------------------------------------------------------------------------------------------

const b64url = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
/** Unsigned ID token; the emulators accept alg "none". */
export function idToken(uid, { email, emailVerified = true } = {}) {
  const now = Math.floor(Date.now() / 1000)
  return `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url({
    iss: `https://securetoken.google.com/${PROJECT}`,
    aud: PROJECT,
    iat: now,
    exp: now + 3600,
    auth_time: now,
    sub: uid,
    user_id: uid,
    ...(email ? { email, email_verified: emailVerified } : {}),
    firebase: { sign_in_provider: 'password', identities: {} },
  })}.`
}

const firestoreBase = () =>
  `http://${process.env.FIRESTORE_EMULATOR_HOST}/v1/projects/${PROJECT}/databases/(default)/documents`
const docName = (path) => `projects/${PROJECT}/databases/(default)/documents/${path}`

function toValue(value) {
  if (value === null || value === undefined) return { nullValue: null }
  if (typeof value === 'string') return { stringValue: value }
  if (typeof value === 'boolean') return { booleanValue: value }
  if (typeof value === 'number') return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value }
  if (value instanceof Date) return { timestampValue: value.toISOString() }
  if (value instanceof Uint8Array) return { bytesValue: Buffer.from(value).toString('base64') }
  if (Array.isArray(value)) return { arrayValue: { values: value.map(toValue) } }
  return { mapValue: { fields: toFields(value) } }
}
export const toFields = (object) => Object.fromEntries(Object.entries(object).map(([key, value]) => [key, toValue(value)]))

async function json(response) {
  const text = await response.text()
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

/** GET a document as a client. Returns { status }. */
export async function clientGet(path, token) {
  const response = await fetch(`${firestoreBase()}/${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  })
  return { status: response.status, body: await json(response) }
}

/** LIST a collection as a client. */
export async function clientList(path, token) {
  const response = await fetch(`${firestoreBase()}/${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  })
  return { status: response.status, body: await json(response) }
}

/**
 * Write one document as a client through :commit. `serverTime` lists fields set to request.time.
 * exists: true (update), false (create), undefined (either). merge: only the given fields change (an
 * update mask, like the web SDK's update()); otherwise the document is replaced.
 */
export async function clientWrite(path, token, data, { exists, serverTime = ['updatedAt'], merge = false } = {}) {
  const fields = toFields(Object.fromEntries(Object.entries(data).filter(([key]) => !serverTime.includes(key))))
  const write = {
    update: { name: docName(path), fields },
    ...(merge ? { updateMask: { fieldPaths: Object.keys(fields) } } : {}),
    ...(serverTime.length
      ? { updateTransforms: serverTime.map((fieldPath) => ({ fieldPath, setToServerValue: 'REQUEST_TIME' })) }
      : {}),
    ...(exists === undefined ? {} : { currentDocument: { exists } }),
  }
  const response = await fetch(`${firestoreBase()}:commit`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ writes: [write] }),
  })
  return { status: response.status, body: await json(response) }
}

const storageBase = () => `http://${process.env.FIREBASE_STORAGE_EMULATOR_HOST}/v0/b/${BUCKET}/o`

/** Upload as a client (multipart, like the web SDK). */
export async function clientUpload(path, token, bytes, contentType, customMetadata = {}) {
  const boundary = `v2-${randomUUID()}`
  const metadata = JSON.stringify({ name: path, contentType, metadata: customMetadata })
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=utf-8\r\n\r\n${metadata}\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n`),
    Buffer.from(bytes),
    Buffer.from(`\r\n--${boundary}--`),
  ])
  const response = await fetch(`${storageBase()}?name=${encodeURIComponent(path)}`, {
    method: 'POST',
    headers: {
      ...(token ? { Authorization: `Firebase ${token}` } : {}),
      'X-Goog-Upload-Protocol': 'multipart',
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body,
  })
  return { status: response.status, body: await json(response) }
}
export async function clientDownload(path, token) {
  const response = await fetch(`${storageBase()}/${encodeURIComponent(path)}?alt=media`, {
    headers: token ? { Authorization: `Firebase ${token}` } : {},
  })
  return { status: response.status, bytes: new Uint8Array(await response.arrayBuffer()) }
}
export async function clientDelete(path, token) {
  const response = await fetch(`${storageBase()}/${encodeURIComponent(path)}`, {
    method: 'DELETE',
    headers: token ? { Authorization: `Firebase ${token}` } : {},
  })
  return { status: response.status }
}

const rtdbUrl = (path, token) =>
  `http://${process.env.FIREBASE_DATABASE_EMULATOR_HOST}/${path}.json?ns=${RTDB_NS}${token ? `&auth=${token}` : ''}`
export async function rtdbPut(path, token, value) {
  const response = await fetch(rtdbUrl(path, token), { method: 'PUT', body: JSON.stringify(value) })
  return { status: response.status, body: await json(response) }
}
export async function rtdbGet(path, token) {
  const response = await fetch(rtdbUrl(path, token))
  return { status: response.status, body: await json(response) }
}
export async function rtdbDelete(path, token) {
  const response = await fetch(rtdbUrl(path, token), { method: 'DELETE' })
  return { status: response.status }
}
