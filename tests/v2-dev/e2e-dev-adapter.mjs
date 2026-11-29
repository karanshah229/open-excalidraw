// Dev-Firebase target for the v2 wiring E2E (tests/v2-wire/e2e.mjs with V2_TARGET=dev).
// Loaded only in dev mode (dynamic import), so emulator runs never touch the Admin SDK.
//
// - users: Admin SDK test users (`coretest-` prefix) signed in with a custom token;
// - admin reads: Admin SDK, returned in the Firestore REST shape (`{ name, fields }`) the suite's
//   assertions were written against (`doc.fields.x.stringValue`), so the scenarios stay unchanged;
// - legacy seeding: Admin SDK writes with the REST `updateMask` semantics (top-level fields
//   replaced, the rest kept), refused for any path that is not owned by a `coretest-` user's board.
import { assertDevProject, base, createTestUser, devAdmin, signInPage, TEST_PREFIX } from './dev-env.mjs'

assertDevProject()
export { base }

export const signUpUser = (prefix) => createTestUser(prefix)

export async function signIn(page, user, url = base) {
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  await signInPage(page, user, url)
}

function restValue(value) {
  const { Timestamp } = devAdmin()
  if (value === null || value === undefined) return { nullValue: null }
  if (typeof value === 'boolean') return { booleanValue: value }
  if (typeof value === 'number')
    return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value }
  if (typeof value === 'string') return { stringValue: value }
  if (value instanceof Timestamp) return { timestampValue: value.toDate().toISOString() }
  if (value instanceof Date) return { timestampValue: value.toISOString() }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return { bytesValue: Buffer.from(value).toString('base64') }
  if (Array.isArray(value)) return { arrayValue: { values: value.map(restValue) } }
  if (typeof value.path === 'string' && typeof value.firestore === 'object') return { referenceValue: value.path }
  if (typeof value.latitude === 'number' && typeof value.longitude === 'number')
    return { geoPointValue: { latitude: value.latitude, longitude: value.longitude } }
  return { mapValue: { fields: restFields(value) } }
}
const restFields = (object) => Object.fromEntries(Object.entries(object).map(([key, item]) => [key, restValue(item)]))

/** Admin read of a Firestore document in the emulator REST shape (`null` when missing). */
export async function adminDoc(path) {
  const snapshot = await devAdmin().db.doc(path).get()
  return snapshot.exists ? { name: snapshot.ref.path, fields: restFields(snapshot.data()) } : null
}

/**
 * Only data of boards owned by this run's test users may be written: the owner's private
 * metadata, or a legacy head / chunk tree whose head names a `coretest-` owner.
 */
async function assertTestOwned(path, fields) {
  const parts = path.split('/')
  if (parts[0] === 'users') {
    if (!parts[1]?.startsWith(TEST_PREFIX)) throw new Error(`refusing to write ${path}: not a test user`)
    return
  }
  if (parts[0] === 'boardScenes') {
    if (parts.length === 2 && typeof fields.ownerId === 'string') {
      if (!fields.ownerId.startsWith(TEST_PREFIX)) throw new Error(`refusing to write ${path}: not a test owner`)
      return
    }
    // Children of a legacy head: the board must belong to a test user (its v2 metadata is checked
    // through the board shares / heads it already has, or it is new and unseen elsewhere).
    const boardId = parts[1]
    const { db } = devAdmin()
    for (const owned of [`boardScenes/${boardId}`, `sceneHeads/${boardId}`, `boardShares/${boardId}`]) {
      const snapshot = await db.doc(owned).get()
      const ownerId = snapshot.exists ? snapshot.get('ownerId') : undefined
      if (ownerId !== undefined) {
        if (!String(ownerId).startsWith(TEST_PREFIX)) throw new Error(`refusing to write ${path}: board not owned by a test user`)
        return
      }
    }
    return // a board id no document knows yet: only this run can have generated it
  }
  throw new Error(`refusing to write ${path}: outside the legacy fixture paths`)
}

/** `adminPatch` of tests/v2-wire/legacy-fixture.mjs: replaces the named top-level fields. */
export async function adminPatch(path, fields) {
  await assertTestOwned(path, fields)
  const defined = Object.fromEntries(Object.entries(fields).filter(([, item]) => item !== undefined))
  await devAdmin().db.doc(path).set(defined, { mergeFields: Object.keys(defined) })
  return adminDoc(path)
}

/**
 * Server-written deltas (what another tab or an old delta looks like), on a board whose head names
 * a `coretest-` owner only. Shape as tests/v2-wire/e2e-helpers.mjs `adminPutDeltas` (emulator).
 */
export async function adminPutDeltas(boardId, deltas) {
  const { db, Timestamp } = devAdmin()
  const head = await db.doc(`sceneHeads/${boardId}`).get()
  const ownerId = head.exists ? String(head.get('ownerId')) : ''
  if (!ownerId.startsWith(TEST_PREFIX)) throw new Error(`refusing to write deltas of ${boardId}: board not owned by a test user`)
  const format = await import(new URL('../../functions/lib/v2/format.js', import.meta.url).href)
  const batch = db.batch()
  for (const { id, elements, appState, createdAtMs } of deltas) {
    const bytes = format.encodeDeltaBody({ elements, ...(appState ? { appState } : {}), files: {}, fileIds: [] })
    batch.set(db.doc(format.sceneDeltaPath(boardId, id)), {
      formatVersion: 1,
      baseRevision: head.get('revision') ?? 1,
      body: Buffer.from(bytes),
      sizeBytes: bytes.byteLength,
      elementCount: elements.length,
      createdAt: Timestamp.fromMillis(createdAtMs),
      createdBy: ownerId,
    })
  }
  await batch.commit()
}
