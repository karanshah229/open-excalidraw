// Rules/functions reproductions for the October 2026 audit, re-targeted at the v2 board core
// (Phase 3). Local emulators only (security-audit.firebase.json ports; no functions emulator:
// trigger handlers are called directly from functions/lib). Each line prints FIXED (the current
// rules/functions refuse the attack) or REPRODUCED (still present); the asserts encode the
// current expectation, so any change fails the script. Run: node tests/run-security-probes.mjs
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
const webRequire = createRequire(new URL('../apps/whiteboard/package.json', import.meta.url))
const adminRequire = createRequire(new URL('../functions/package.json', import.meta.url))
const { initializeApp, deleteApp } = webRequire('firebase/app')
const { getAuth, connectAuthEmulator, signInAnonymously, createUserWithEmailAndPassword } = webRequire('firebase/auth')
const { getFirestore, connectFirestoreEmulator, doc, getDoc, getDocs, collection, query, where, setDoc, updateDoc } = webRequire('firebase/firestore')
const { getStorage, connectStorageEmulator, ref: sref, uploadBytes, getDownloadURL } = webRequire('firebase/storage')
const { initializeApp: initAdmin, deleteApp: deleteAdmin } = adminRequire('firebase-admin/app')
const { getFirestore: adminFirestore } = adminRequire('firebase-admin/firestore')
const { getDatabase: adminDatabase } = adminRequire('firebase-admin/database')

const projectId = 'demo-whiteboard-security'
process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:18080'
process.env.FIREBASE_DATABASE_EMULATOR_HOST = '127.0.0.1:19000'
process.env.FIREBASE_STORAGE_EMULATOR_HOST = '127.0.0.1:19199'
process.env.GCLOUD_PROJECT = projectId
process.env.FIREBASE_CONFIG = JSON.stringify({
  projectId,
  databaseURL: `http://127.0.0.1:19000?ns=${projectId}`,
  storageBucket: `${projectId}.appspot.com`,
})
process.env.FIRESTORE_FUNCTION_REGION = 'us-central1'
process.env.SYNC_ACCESS_FUNCTION_REGION = 'us-central1'
process.env.ASSET_ENFORCE_APP_CHECK = 'false'
const admin = initAdmin({ projectId, databaseURL: `http://127.0.0.1:19000?ns=${projectId}` }, 'audit-fixtures')
const handlers = await import('../functions/lib/index.js')
const adb = adminFirestore(admin)
const rtdb = adminDatabase(admin)
const apps = []
const suffix = Date.now().toString(36)
const id = (name) => `${name}-${suffix}`
function client(name) {
  const app = initializeApp({ projectId, apiKey: 'emulator-only', storageBucket: `${projectId}.appspot.com` }, name)
  apps.push(app)
  const auth = getAuth(app)
  connectAuthEmulator(auth, 'http://127.0.0.1:19099', { disableWarnings: true })
  const db = getFirestore(app)
  connectFirestoreEmulator(db, '127.0.0.1', 18080)
  const storage = getStorage(app)
  connectStorageEmulator(storage, '127.0.0.1', 19199)
  return { auth, db, storage }
}
const board = (boardId, access = 'restricted', role = 'viewer', extra = {}) => ({
  boardId, projectId: `${boardId}-project`, ownerId: 'fixture-owner', boardName: 'Fixture secret', ownerEmail: 'owner@example.test',
  generalAccess: access, generalRole: role, invitedEmails: [], collaborators: {}, inheritProjectAccess: false, ...extra,
})
/** Owner metadata + v2 head + policy, as the app and functions write them; then the RTDB mirror. */
async function seed(config) {
  const { boardId, projectId: project } = config
  await adb.doc(`users/fixture-owner/projects/${project}`).set({ ownerId: 'fixture-owner', name: 'Fixture project' })
  await adb.doc(`users/fixture-owner/projects/${project}/boards/${boardId}`).set({ active: true, projectId: project, name: 'Fixture' })
  await adb.doc(`sceneHeads/${boardId}`).set({
    formatVersion: 2, ownerId: 'fixture-owner', projectId: project, revision: 1,
    objectPath: `boards/${boardId}/scenes/1-fixture00.json.gz`, sha256: 'a'.repeat(64), sizeBytes: 20,
    elementCount: 0, updatedAt: new Date(), updatedBy: 'fixture-owner', reason: 'edit',
  })
  await adb.doc(`boardShares/${boardId}`).set(config)
  await handlers.mirrorBoardAccessToRtdb.run({ params: { boardId }, data: { after: { exists: true, data: () => config } } })
}
async function rtdbRequest(path, user, method = 'GET', body) {
  const token = await user.getIdToken()
  return fetch(`http://127.0.0.1:19000/${path}.json?ns=${projectId}&auth=${encodeURIComponent(token)}`, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}
const denied = /permission|insufficient|unauthorized/i
const element = (elementId, uid, extra = {}) => ({
  version: 1, versionNonce: 1, updatedBy: uid, updatedAt: Date.now(),
  data: JSON.stringify({ id: elementId, type: 'rectangle', x: 0, y: 0, width: 1, height: 1, version: 1, versionNonce: 1 }), ...extra,
})
async function run() {
  const anonymous = client('anonymous')
  const outsider = client('outsider')
  const fakeInvitee = client('fake-invitee')
  const guest = (await signInAnonymously(anonymous.auth)).user
  await signInAnonymously(outsider.auth)
  const email = `unverified-${suffix}@example.test`
  const fake = (await createUserWithEmailAndPassword(fakeInvitee.auth, email, 'emulator-fixture-password')).user
  assert.equal(fake.emailVerified, false)
  const linkView = board(id('link-view'), 'anyone_with_link')
  const linkEdit = board(id('link-edit'), 'anyone_with_link', 'editor')
  const restricted = board(id('private'))
  const invited = board(id('invited'), 'restricted', 'viewer', { invitedEmails: [email], collaborators: { [email]: { role: 'editor' } } })
  for (const config of [linkView, linkEdit, restricted, invited]) await seed(config)
  const noAuth = client('no-auth')

  // C2: policies (owner/invitee emails) are owner-only; link visitors read PII-free boardShareViews.
  await assert.rejects(getDocs(query(collection(noAuth.db, 'boardShares'), where('generalAccess', '==', 'anyone_with_link'))), denied)
  await assert.rejects(getDoc(doc(noAuth.db, 'boardShares', linkView.boardId)), denied)
  await handlers.syncBoardShareView.run({ params: { boardId: linkView.boardId } })
  const view = await getDoc(doc(noAuth.db, 'boardShareViews', linkView.boardId))
  assert.equal(view.data().generalAccess, 'anyone_with_link')
  assert.doesNotMatch(JSON.stringify(view.data()), /@/)
  console.log('FIXED: link boards cannot be enumerated and their readable view carries no owner email')

  await assert.rejects(updateDoc(doc(noAuth.db, 'boardShares', linkEdit.boardId), { boardName: 'Unauthenticated overwrite' }), denied)
  await assert.rejects(updateDoc(doc(anonymous.db, 'boardShares', linkEdit.boardId), { ownerId: guest.uid }), denied)
  console.log('FIXED: share policies are written by functions only (no unauthenticated or link-editor policy write)')
  await assert.rejects(getDoc(doc(outsider.db, 'sceneHeads', restricted.boardId)), denied)
  await assert.rejects(getDoc(doc(outsider.db, 'boardShares', restricted.boardId)), denied)
  console.log('CONTROL: restricted heads and policies stay closed to outsiders')

  // Invitee rules require a verified email (C2): an unverified matching identity gets nothing.
  await assert.rejects(getDoc(doc(fakeInvitee.db, 'sceneHeads', invited.boardId)), denied)
  await assert.rejects(updateDoc(doc(fakeInvitee.db, 'boardShares', invited.boardId), { boardName: 'Unverified invitee write' }), denied)
  assert.equal((await rtdbRequest(`rooms/${invited.boardId}/elements/e1`, fake, 'PUT', element('e1', fake.uid))).status, 401)
  console.log('FIXED: an unverified email identity can neither read nor edit a restricted invited board')

  // Removing one of several collaborators: clients cannot merge policy maps any more; the
  // manageBoardAccess callable replaces the maps (B78, covered by tests/projects.e2e.mjs).
  await assert.rejects(setDoc(doc(anonymous.db, 'boardShares', id('removal')), board(id('removal'), 'restricted', 'viewer', { ownerId: guest.uid })), denied)
  console.log('FIXED: no client-side policy merge can retain a removed collaborator')

  // The access mirror stores emails as a delimited string (Firebase keys cannot hold emails).
  const mirrored = (await rtdb.ref(`boardAccess/${invited.boardId}`).get()).val()
  assert.ok(mirrored?.editorEmails?.includes(`|${email}|`), JSON.stringify(mirrored))
  console.log('FIXED: the access mirror publishes invitee emails (no rejected email map keys)')

  // Revocation: the handler mirrors the CURRENT policy, so the public RTDB grant is withdrawn.
  assert.equal((await rtdbRequest(`rooms/${linkEdit.boardId}/elements/e1`, guest, 'PUT', element('e1', guest.uid))).status, 200)
  const revoked = { ...linkEdit, generalAccess: 'restricted', invitedEmails: ['friend@example.test'], collaborators: { 'friend@example.test': { role: 'viewer' } } }
  await adb.doc(`boardShares/${linkEdit.boardId}`).set(revoked)
  await handlers.mirrorBoardAccessToRtdb.run({ params: { boardId: linkEdit.boardId }, data: { after: { exists: true, data: () => revoked } } })
  assert.equal((await rtdb.ref(`boardAccess/${linkEdit.boardId}/publicWrite`).get()).val(), false)
  assert.equal((await rtdbRequest(`rooms/${linkEdit.boardId}/elements/e2`, guest, 'PUT', element('e2', guest.uid))).status, 401)
  assert.equal((await rtdbRequest(`rooms/${linkEdit.boardId}/elements`, guest)).status, 401)
  console.log('FIXED: revocation withdraws public RTDB room read/write')

  // A delayed old trigger event cannot restore the public grant: the handler re-reads Firestore.
  const reordered = board(id('reordered'))
  await seed(reordered)
  await handlers.mirrorBoardAccessToRtdb.run({ params: { boardId: reordered.boardId }, data: { after: { exists: true, data: () => board(reordered.boardId, 'anyone_with_link', 'editor') } } })
  assert.equal((await rtdb.ref(`boardAccess/${reordered.boardId}/publicWrite`).get()).val(), false)
  console.log('FIXED: a delayed old Firestore event does not restore a public RTDB ACL')

  // Room sessions (finding #13): sessions are ranked by joinedAt (live-room.ts), so joinedAt must be
  // the server time on create and can never move earlier; early fake sessions are refused.
  for (let i = 0; i < 11; i++) {
    const sessionId = `fake-${i}`
    assert.equal((await rtdbRequest(`rooms/${linkView.boardId}/sessions/${sessionId}`, guest, 'PUT', { uid: guest.uid, joinedAt: 0 })).status, 401)
  }
  assert.equal((await rtdbRequest(`rooms/${linkView.boardId}/sessions/honest`, guest, 'PUT', { uid: guest.uid, joinedAt: { '.sv': 'timestamp' } })).status, 200)
  assert.equal((await rtdbRequest(`rooms/${linkView.boardId}/sessions/honest/joinedAt`, guest, 'PUT', 0)).status, 401)
  assert.equal((await rtdbRequest(`rooms/${linkView.boardId}/sessions/honest/canEdit`, guest, 'PUT', true)).status, 401)
  assert.equal((await rtdbRequest(`rooms/${linkView.boardId}/presence/honest`, guest, 'PUT', {
    uid: guest.uid, name: 'Viewer', color: '#000', role: 'viewer', lastSeen: 1,
  })).status, 200)
  console.log('FIXED: a viewer cannot create early-ranked room sessions (joinedAt is server time) or claim canEdit')
  assert.equal((await rtdbRequest(`rooms/${linkView.boardId}/presence/honest`, guest, 'PUT', {
    uid: guest.uid, name: { invalid: true }, color: '#000', role: 'viewer', lastSeen: 1,
  })).status, 401)
  console.log('FIXED: viewers cannot publish a non-string display name')

  const writable = board(id('malformed'), 'anyone_with_link', 'editor')
  await seed(writable)
  const put = async (body) => (await rtdbRequest(`rooms/${writable.boardId}/elements/e1`, guest, 'PUT', body)).status
  assert.equal(await put(element('e1', guest.uid, { version: 'invalid' })), 401)
  assert.equal(await put(element('e1', guest.uid, { extra: 'x'.repeat(300000) })), 401)
  assert.equal(await put(element('e1', guest.uid, { data: 'x'.repeat(262145) })), 401)
  console.log('FIXED: RTDB refuses invalid versions, extra fields and oversized element data')
  // Rules do not parse `data`; parseElementRecord drops records whose inner id differs from the key.
  assert.equal(await put(element('e1', guest.uid, { data: '{"id":"other","type":"not-a-real-element"}' })), 200)
  console.log('ACCEPTED BY RULES (client-validated): element data with a different inner id')

  // Known ID of a never-shared private board: no policy claim, no head claim, no head read.
  const knownPrivate = id('unshared')
  await adb.doc(`users/fixture-owner/projects/p1/boards/${knownPrivate}`).set({ active: true, projectId: 'p1' })
  await adb.doc('users/fixture-owner/projects/p1').set({ ownerId: 'fixture-owner' })
  await assert.rejects(setDoc(doc(anonymous.db, 'boardShares', knownPrivate), board(knownPrivate, 'anyone_with_link', 'editor', { ownerId: guest.uid })), denied)
  await assert.rejects(getDoc(doc(anonymous.db, `users/fixture-owner/projects/p1/boards/${knownPrivate}`)), denied)
  console.log('FIXED: an outsider cannot claim the sharing document of a known never-shared board')

  // Storage: legacy snapshot paths are closed; v2 files are images only, <= 10 MiB, signed-in editors.
  const storagePublic = board(id('storage-public'), 'anyone_with_link', 'editor')
  await seed(storagePublic)
  await assert.rejects(uploadBytes(sref(noAuth.storage, `boards/${storagePublic.boardId}/snapshots/arbitrary.bin`), new Uint8Array(16), { contentType: 'application/octet-stream' }), denied)
  await assert.rejects(uploadBytes(sref(noAuth.storage, `boards/${storagePublic.boardId}/files/anon`), new Uint8Array(16), { contentType: 'image/png' }), denied)
  await assert.rejects(uploadBytes(sref(anonymous.storage, `boards/${storagePublic.boardId}/files/big`), new Uint8Array(11 * 1024 * 1024), { contentType: 'image/png' }), denied)
  console.log('FIXED: no unauthenticated or oversized uploads; legacy snapshot path closed')
  const object = sref(anonymous.storage, `boards/${storagePublic.boardId}/files/fixture`)
  await uploadBytes(object, new Uint8Array(64), { contentType: 'image/png' })
  const downloadUrl = await getDownloadURL(object)
  await adb.doc(`boardShares/${storagePublic.boardId}`).update({ generalAccess: 'restricted' })
  // The boardShares write trigger also re-derives storageAccess/{boardId} (what storage.rules read);
  // run it here rather than racing the deployed copy, so the anonymous fetch below is judged by
  // the revoked access document.
  await handlers.mirrorBoardAccessToRtdb.run({ params: { boardId: storagePublic.boardId } })
  // Rules alone cannot stop a token URL; the boardShares write trigger strips the tokens (finding #11).
  assert.equal((await fetch(downloadUrl)).status, 200)
  await handlers.revokeBoardTokensOnAccessChange.run({
    params: { boardId: storagePublic.boardId },
    data: { before: { data: () => storagePublic }, after: { data: () => ({ ...storagePublic, generalAccess: 'restricted' }) } },
  })
  assert.equal((await fetch(downloadUrl)).status, 403)
  console.log('FIXED: a reader-minted download token URL stops working once access is revoked (tokens stripped)')
}
try { await run() } finally {
  await Promise.all(apps.map((app) => deleteApp(app)))
  await deleteAdmin(admin)
  await deleteAdmin(adminRequire('firebase-admin/app').getApp())
}
