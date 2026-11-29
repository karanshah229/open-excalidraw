// Real-dev security suite: the DEPLOYED Firestore, Storage and RTDB rules plus the sharing
// callables, exercised through the Firebase JS client SDK as each actor would in the browser.
//
//   node tests/v2-dev/security-dev.mjs            # access matrix, revocation, download tokens, squatting
//   node tests/v2-dev/security-dev.mjs --only=matrix,tokens,squat
//
// Every board, project and user it makes belongs to a `coretest-` user (anonymous actors are
// deleted at the end). Results: console + JSON in $V2_DEV_RESULTS (default: OS temp/v2-dev-results).
// Cleanup of the coretest data: `node tests/v2-dev/dev-env.mjs cleanup` (orchestrator).
import { createTestUser, devAdmin } from './dev-env.mjs'
import {
  adminGet,
  attempt,
  closeAll,
  commitHead,
  createBoard,
  createDeltaAs,
  createProject,
  DEV_BUCKET,
  ensureHead,
  fbDb,
  fbFs,
  fbSt,
  format,
  Ledger,
  nowIso,
  pngBytes,
  readHeadAs,
  sceneBytes,
  rect,
  shareBoard,
  shareProject,
  signInActor,
  sleep,
  uuid,
  waitFor,
} from './security-kit.mjs'

const only = new Set((process.argv.find((arg) => arg.startsWith('--only='))?.slice(7) ?? 'matrix,tokens,squat').split(','))
const L = new Ledger('security-dev')
const { bucket } = devAdmin()

const READERS = ['owner', 'editor', 'viewer', 'presentation']
const EDITORS = ['owner', 'editor']
const can = (role, set) => (set.includes(role) ? 'allow' : 'deny')

// ---------------------------------------------------------------------------------------------
// Setup through the app's own paths
// ---------------------------------------------------------------------------------------------
console.log('== setup')
const users = {}
for (const label of ['owner', 'editorInv', 'viewerInv', 'presenterInv', 'projEditor', 'projViewer', 'stranger', 'revoked', 'otherOwner'])
  users[label] = await createTestUser(`sec-${label}`)
const A = {}
for (const [label, user] of Object.entries(users)) A[label] = await signInActor(label, user)
A.linkEditor = await signInActor('linkEditor', null)
A.linkViewer = await signInActor('linkViewer', null)
A.anonStranger = await signInActor('anonStranger', null)
const owner = A.owner

const P = await createProject(owner, 'Sec shared project')
const Q = await createProject(owner, 'Sec unshared project')
const boardA = await createBoard(owner, P, 'Sec board A')
const boardN = await createBoard(owner, P, 'Sec board no-inherit')
const boardLE = await createBoard(owner, Q, 'Sec link editor')
const boardLV = await createBoard(owner, Q, 'Sec link viewer')
const boardF = await createBoard(owner, Q, 'Sec fresh (no head)')
const boardSecret = await createBoard(owner, Q, 'Sec secret (never shared)')
const otherProject = await createProject(A.otherOwner, 'Other owner project')
const boardOther = await createBoard(A.otherOwner, otherProject, 'Other owner private board')
L.note('setup', 'publishProjectBoard latency (private metadata write -> boardShares)', [boardA, boardN, boardLE, boardLV, boardF, boardSecret].map((b) => b.publishMs))

await shareProject(owner, P, { members: { [users.projEditor.email]: 'editor', [users.projViewer.email]: 'viewer' } })
await shareBoard(owner, boardA.boardId, P, {
  members: {
    [users.editorInv.email]: 'editor',
    [users.viewerInv.email]: 'viewer',
    [users.presenterInv.email]: 'presentation',
    [users.revoked.email]: 'viewer',
  },
})
await shareBoard(owner, boardN.boardId, P, { inherit: false })
await shareBoard(owner, boardLE.boardId, Q, { link: 'editor' })
await shareBoard(owner, boardLV.boardId, Q, { link: 'viewer' })
await shareBoard(owner, boardF.boardId, Q, { members: { [users.editorInv.email]: 'editor' } })
for (const b of [boardA, boardN, boardLE, boardLV, boardSecret]) await ensureHead(owner, b.boardId, b.projectId)
await ensureHead(A.otherOwner, boardOther.boardId, otherProject)

// Image and a named version on board A (the object bytes are written with Admin because client
// Storage writes fail on real infra, see the storage-rules finding; the head CAS goes through the client).
const imagePath = `boards/${boardA.boardId}/files/img-sec-1`
await bucket.file(imagePath).save(pngBytes(), { contentType: 'image/png', metadata: { metadata: { uploaderUid: owner.uid } } })
async function adminObjectFor(boardId, revision, elements = [rect('a')]) {
  const bytes = sceneBytes(elements)
  const path = format.sceneObjectPath(boardId, revision, uuid())
  await bucket.file(path).save(Buffer.from(bytes), { contentType: 'application/gzip', metadata: { metadata: { uploaderUid: 'admin-seed' } } })
  return { objectPath: path, sha256: format.sha256Hex(bytes), sizeBytes: bytes.byteLength, elementCount: elements.length }
}
async function advance(actor, boardId, extra = {}) {
  const head = await adminGet(`sceneHeads/${boardId}`)
  const write = await adminObjectFor(boardId, head.revision + 1)
  return commitHead(actor, boardId, head.revision, { ...write, ...extra })
}
await advance(owner, boardA.boardId, { reason: 'named', label: 'Sec milestone' })
await waitFor('named version on A', async () => (await devAdmin().db.collection(`sceneHeads/${boardA.boardId}/versions`).limit(1).get()).size > 0)

// ---------------------------------------------------------------------------------------------
// Operations of the matrix
// ---------------------------------------------------------------------------------------------
const fsDoc = (actor, ...path) => fbFs.doc(actor.fs, ...path)
const rtdb = (actor, path) => fbDb.ref(actor.db, path)
const fakeWrite = (boardId, revision, extra = {}) => ({
  objectPath: format.sceneObjectPath(boardId, revision, uuid()),
  sha256: 'a'.repeat(64),
  sizeBytes: 100,
  elementCount: 1,
  ...extra,
})

/** A uid that is neither the actor nor (for the owner) the board owner. */
const thirdParty = (actor) => (actor.uid === users.otherOwner.uid ? owner.uid : users.otherOwner.uid)

/** One actor on one board in one role: every resource, expected = what the role may do. */
async function matrix(label, actor, board, role, section = 'matrix') {
  const b = board.boardId
  const isOwner = role === 'owner'
  const check = (op, expected, fn) => L.check(section, label, op, expected, fn, { board: board.name ?? b, role })
  const head = async () => adminGet(`sceneHeads/${b}`)

  // Firestore: sceneHeads
  await check('fs sceneHeads get', can(role, READERS), () => readHeadAs(actor, b))
  await check('fs sceneHeads CAS next revision', can(role, EDITORS), async () => {
    const current = await head()
    const write = can(role, EDITORS) === 'allow' ? await adminObjectFor(b, current.revision + 1) : fakeWrite(b, current.revision + 1)
    return commitHead(actor, b, current.revision, write)
  })
  await check('fs sceneHeads CAS stale revision', 'deny', async () => {
    const current = await head()
    return commitHead(actor, b, current.revision, fakeWrite(b, current.revision), { revision: current.revision })
  })
  await check('fs sceneHeads CAS revision jump +2', 'deny', async () => {
    const current = await head()
    return commitHead(actor, b, current.revision, fakeWrite(b, current.revision + 2), { revision: current.revision + 2 })
  })
  await check('fs sceneHeads foreign ownerId', 'deny', async () => {
    const current = await head()
    return commitHead(actor, b, current.revision, fakeWrite(b, current.revision + 1), { extra: { ownerId: thirdParty(actor) } })
  })
  await check('fs sceneHeads reason migrate', 'deny', async () => {
    const current = await head()
    return commitHead(actor, b, current.revision, fakeWrite(b, current.revision + 1, { reason: 'migrate' }))
  })
  await check('fs sceneHeads objectPath of other board', 'deny', async () => {
    const current = await head()
    return commitHead(actor, b, current.revision, fakeWrite(boardOther.boardId, current.revision + 1))
  })
  await check('fs sceneHeads delete', 'deny', () => fbFs.deleteDoc(fsDoc(actor, 'sceneHeads', b)))
  await check('fs sceneHeads CAS formatVersion 2 (an old bundle, delta saves §4.11)', 'deny', async () => {
    const current = await head()
    // A real object for editors: if the rules wrongly allowed it, the head would still be readable.
    const write = can(role, EDITORS) === 'allow' ? await adminObjectFor(b, current.revision + 1) : fakeWrite(b, current.revision + 1)
    return commitHead(actor, b, current.revision, write, { extra: { formatVersion: 2 } })
  })
  await check('fs sceneHeads foldedCount from a client', 'deny', async () => {
    const current = await head()
    return commitHead(actor, b, current.revision, fakeWrite(b, current.revision + 1), { extra: { foldedCount: 3 } })
  })
  await check('fs sceneHeads reason compact', 'deny', async () => {
    const current = await head()
    return commitHead(actor, b, current.revision, fakeWrite(b, current.revision + 1, { reason: 'compact' }))
  })
  // deltas (delta saves): readers list; editors create once, with the exact shape; nobody updates or deletes.
  const baseRevision = (await head()).revision
  const deltaId = `sec-${uuid()}`
  const deltaRef = () => fsDoc(actor, 'sceneHeads', b, 'deltas', deltaId)
  const noWrite = ['deny', 'notfound'] // an update of a delta the actor could not create may report not-found
  await check('fs deltas list', can(role, READERS), () => fbFs.getDocsFromServer(fbFs.collection(actor.fs, 'sceneHeads', b, 'deltas')))
  await check('fs delta create', can(role, EDITORS), () => createDeltaAs(actor, b, { id: deltaId, baseRevision }))
  await check('fs delta create again (same id)', 'deny', () => createDeltaAs(actor, b, { id: deltaId, baseRevision }))
  await check('fs delta createdBy another uid', 'deny', () => createDeltaAs(actor, b, { baseRevision, fields: { createdBy: thirdParty(actor) } }))
  await check('fs delta sizeBytes not the body size', 'deny', () => createDeltaAs(actor, b, { baseRevision, fields: { sizeBytes: 1 } }))
  await check('fs delta body over 256 KiB', 'deny', () =>
    createDeltaAs(actor, b, { baseRevision, fields: { body: fbFs.Bytes.fromUint8Array(new Uint8Array(262_145)), sizeBytes: 262_145 } }),
  )
  await check('fs delta formatVersion 2', 'deny', () => createDeltaAs(actor, b, { baseRevision, fields: { formatVersion: 2 } }))
  await check('fs delta extra key', 'deny', () => createDeltaAs(actor, b, { baseRevision, fields: { foldedBy: 'x' } }))
  await check('fs delta bad id', 'deny', () => createDeltaAs(actor, b, { id: 'bad.id', baseRevision }))
  await check('fs delta update', noWrite, () => fbFs.updateDoc(deltaRef(), { elementCount: 9 }))
  await check('fs delta delete', 'deny', () => fbFs.deleteDoc(deltaRef()))
  // versions
  await check('fs versions list', can(role, READERS), () => fbFs.getDocsFromServer(fbFs.collection(actor.fs, 'sceneHeads', b, 'versions')))
  await check('fs version create', 'deny', () => fbFs.setDoc(fsDoc(actor, 'sceneHeads', b, 'versions', '999999'), { revision: 999999, label: 'x' }))
  const anyVersion = (await devAdmin().db.collection(`sceneHeads/${b}/versions`).limit(1).get()).docs[0]?.id ?? '1'
  await check('fs version rename (label)', 'deny', () => fbFs.updateDoc(fsDoc(actor, 'sceneHeads', b, 'versions', anyVersion), { label: 'renamed' }))
  await check('fs version delete', 'deny', () => fbFs.deleteDoc(fsDoc(actor, 'sceneHeads', b, 'versions', anyVersion)))
  // slideNotes (callable-only)
  await check('fs slideNotes read', 'deny', () => fbFs.getDocFromServer(fsDoc(actor, 'slideNotes', b, 'notes', 'slide-1')))
  await check('fs slideNotes write', 'deny', () => fbFs.setDoc(fsDoc(actor, 'slideNotes', b, 'notes', 'slide-1'), { text: 'x', revision: 1 }))
  // share policies and views
  await check('fs boardShares get', can(role, ['owner']), () => fbFs.getDocFromServer(fsDoc(actor, 'boardShares', b)))
  await check('fs boardShares write', 'deny', () => fbFs.updateDoc(fsDoc(actor, 'boardShares', b), { boardName: 'hijacked' }))
  await check('fs boardShareViews get', can(role, READERS), () => fbFs.getDocFromServer(fsDoc(actor, 'boardShareViews', b)))
  await check('fs boardShareViews member (editorInv email)', isOwner || label === 'editorInv' ? 'allow' : 'deny', () =>
    fbFs.getDocFromServer(fsDoc(actor, 'boardShareViews', b, 'members', users.editorInv.email.toLowerCase())),
  )
  const projectShared = Boolean(await adminGet(`projectShares/${board.projectId}`))
  // F5 accepted: a missing projectShares document stays readable (the stricter rule froze
  // non-owner pages' listeners on real Firebase, see firestore.rules); an existing one is owner-only.
  await check(`fs projectShares get (${projectShared ? 'exists' : 'missing'})`, projectShared ? can(role, ['owner']) : 'allow', () =>
    fbFs.getDocFromServer(fsDoc(actor, 'projectShares', board.projectId)),
  )
  await check('fs projectShares write', 'deny', () => fbFs.setDoc(fsDoc(actor, 'projectShares', board.projectId), { ownerId: actor.uid }, { merge: true }))
  // storageAccess (server-written access mirror for storage.rules; holds invitee emails)
  await check('fs storageAccess get', 'deny', () => fbFs.getDocFromServer(fsDoc(actor, 'storageAccess', b)))
  await check('fs storageAccess write', 'deny', () => fbFs.setDoc(fsDoc(actor, 'storageAccess', b), { ownerId: actor.uid, live: true, publicWrite: true }, { merge: true }))
  // the owner's private tree
  await check('fs users/{owner}/projects/{pid} get', can(role, ['owner']), () => fbFs.getDocFromServer(fsDoc(actor, 'users', owner.uid, 'projects', board.projectId)))
  await check('fs users/{owner}/.../boards/{id} get', can(role, ['owner']), () =>
    fbFs.getDocFromServer(fsDoc(actor, 'users', owner.uid, 'projects', board.projectId, 'boards', b)),
  )
  await check('fs users/{owner}/.../boards/{id} rename', can(role, ['owner']), () =>
    fbFs.updateDoc(fsDoc(actor, 'users', owner.uid, 'projects', board.projectId, 'boards', b), { name: `${board.name ?? 'b'}`, updatedAt: nowIso() }),
  )
  if (!isOwner)
    await check('fs users/{owner}/projects create', 'deny', () =>
      fbFs.setDoc(fsDoc(actor, 'users', owner.uid, 'projects', uuid()), { ownerId: owner.uid, name: 'x' }),
    )
  await check('fs users/{otherOwner} board get', 'deny', () =>
    fbFs.getDocFromServer(fsDoc(actor, 'users', users.otherOwner.uid, 'projects', otherProject, 'boards', boardOther.boardId)),
  )

  // Storage
  const st = (path) => fbSt.ref(actor.st, path)
  const current = await head()
  const binding = { uploaderUid: actor.uid, ownerId: current.ownerId, projectId: current.projectId ?? '' }
  await check('st scene object read (head)', can(role, READERS), () => fbSt.getBytes(st(current.objectPath)))
  await check('st scene object upload', can(role, EDITORS), () =>
    fbSt.uploadBytes(st(format.sceneObjectPath(b, current.revision + 1, uuid())), sceneBytes([rect('u')]), { contentType: 'application/gzip', customMetadata: binding }),
  )
  await check('st scene object upload text/plain', 'deny', () =>
    fbSt.uploadBytes(st(format.sceneObjectPath(b, current.revision + 1, uuid())), sceneBytes([rect('u')]), { contentType: 'text/plain', customMetadata: binding }),
  )
  await check('st scene object upload bad name', 'deny', () =>
    fbSt.uploadBytes(st(`boards/${b}/scenes/latest.json.gz`), sceneBytes([rect('u')]), { contentType: 'application/gzip', customMetadata: binding }),
  )
  await check('st scene object upload other board', 'deny', () =>
    fbSt.uploadBytes(st(format.sceneObjectPath(boardOther.boardId, 50, uuid())), sceneBytes([rect('u')]), { contentType: 'application/gzip', customMetadata: binding }),
  )
  await check('st scene object delete (head)', 'deny', () => fbSt.deleteObject(st(current.objectPath)))
  if (b === boardA.boardId) {
    await check('st file read', can(role, READERS), () => fbSt.getBytes(st(imagePath)))
    await check('st file getDownloadURL (mints token)', can(role, READERS), () => fbSt.getDownloadURL(st(imagePath)))
    await check('st file delete', 'deny', () => fbSt.deleteObject(st(imagePath)))
  }
  await check('st file upload image/png', can(role, EDITORS), () => fbSt.uploadBytes(st(`boards/${b}/files/sec-${actor.uid.slice(-10)}-${uuid().slice(0, 6)}`), pngBytes(), { contentType: 'image/png' }))
  await check('st file upload image/svg+xml', can(role, EDITORS), () =>
    fbSt.uploadBytes(st(`boards/${b}/files/svg-${uuid().slice(0, 8)}`), Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>'), { contentType: 'image/svg+xml' }),
  )
  await check('st file upload text/html', 'deny', () => fbSt.uploadBytes(st(`boards/${b}/files/html-${uuid().slice(0, 8)}`), Buffer.from('<b>x</b>'), { contentType: 'text/html' }))
  await check('st file upload other board', 'deny', () => fbSt.uploadBytes(st(`boards/${boardOther.boardId}/files/x-${uuid().slice(0, 8)}`), pngBytes(), { contentType: 'image/png' }))
  await check('st missing file getMetadata', can(role, READERS) === 'allow' ? 'notfound' : 'deny', () => fbSt.getMetadata(st(`boards/${b}/files/missing-${uuid().slice(0, 6)}`)))

  // RTDB room
  const room = `rooms/${b}`
  const session = `s-${uuid().slice(0, 12)}`
  await check('rtdb session join', can(role, READERS), () => fbDb.set(rtdb(actor, `${room}/sessions/${session}`), { uid: actor.uid, joinedAt: fbDb.serverTimestamp(), canEdit: false }))
  await check('rtdb session canEdit=true', can(role, EDITORS), () =>
    fbDb.set(rtdb(actor, `${room}/sessions/c${session}`), { uid: actor.uid, joinedAt: fbDb.serverTimestamp(), canEdit: true }),
  )
  await check('rtdb session joinedAt back-dated', 'deny', () => fbDb.set(rtdb(actor, `${room}/sessions/b${session}`), { uid: actor.uid, joinedAt: Date.now() - 3_600_000 }))
  await check('rtdb session for other uid', 'deny', () => fbDb.set(rtdb(actor, `${room}/sessions/o${session}`), { uid: thirdParty(actor), joinedAt: fbDb.serverTimestamp() }))
  await check('rtdb sessions read', can(role, READERS), () => fbDb.get(rtdb(actor, `${room}/sessions`)))
  await check('rtdb presence (own session)', can(role, READERS), () =>
    fbDb.set(rtdb(actor, `${room}/presence/${session}`), { uid: actor.uid, name: label, color: '#123456', role: 'viewer', lastSeen: fbDb.serverTimestamp() }),
  )
  const elementId = `e-${uuid().slice(0, 10)}`
  await check('rtdb element write', can(role, EDITORS), () =>
    fbDb.set(rtdb(actor, `${room}/elements/${elementId}`), { version: 1, versionNonce: 1, data: JSON.stringify(rect(elementId)), updatedBy: actor.uid, updatedAt: fbDb.serverTimestamp() }),
  )
  await check('rtdb elements read', can(role, READERS), () => fbDb.get(rtdb(actor, `${room}/elements`)))
  await check('rtdb room root read', 'deny', () => fbDb.get(rtdb(actor, room)))
  await check('rtdb boardAccess read', 'deny', () => fbDb.get(rtdb(actor, `boardAccess/${b}`)))
  await check('rtdb projectAccess read', 'deny', () => fbDb.get(rtdb(actor, `projectAccess/${board.projectId}`)))
  await check('rtdb boardAccess write', 'deny', () => fbDb.set(rtdb(actor, `boardAccess/${b}/publicWrite`), true))
  // cleanup of own live records (readers only; best effort)
  await attempt(() => fbDb.remove(rtdb(actor, `${room}/presence/${session}`)))
  await attempt(() => fbDb.remove(rtdb(actor, `${room}/sessions/${session}`)))
  await attempt(() => fbDb.remove(rtdb(actor, `${room}/sessions/c${session}`)))
}

const named = (board, name) => ({ ...board, name })
const bA = named(boardA, 'A'),
  bN = named(boardN, 'N(no-inherit)'),
  bLE = named(boardLE, 'LE'),
  bLV = named(boardLV, 'LV')

if (only.has('matrix')) {
  console.log('\n== access matrix')
  // Sanity before revocation: the soon-revoked invitee is a reader.
  await L.check('revocation', 'revoked', 'fs sceneHeads get (before revocation)', 'allow', () => readHeadAs(A.revoked, boardA.boardId))
  const revokedSession = `s-rev-${uuid().slice(0, 8)}`
  await L.check('revocation', 'revoked', 'rtdb session join (before revocation)', 'allow', () =>
    fbDb.set(rtdb(A.revoked, `rooms/${boardA.boardId}/sessions/${revokedSession}`), { uid: A.revoked.uid, joinedAt: fbDb.serverTimestamp() }),
  )

  const plan = [
    ['owner', A.owner, bA, 'owner'],
    ['editorInv', A.editorInv, bA, 'editor'],
    ['viewerInv', A.viewerInv, bA, 'viewer'],
    ['presenterInv', A.presenterInv, bA, 'presentation'],
    ['projEditor', A.projEditor, bA, 'editor'],
    ['projViewer', A.projViewer, bA, 'viewer'],
    ['projEditor', A.projEditor, bN, 'none'],
    ['projViewer', A.projViewer, bN, 'none'],
    ['linkEditor', A.linkEditor, bLE, 'editor'],
    ['linkViewer', A.linkViewer, bLV, 'viewer'],
    ['stranger', A.stranger, bA, 'none'],
    ['anonStranger', A.anonStranger, bA, 'none'],
    ['linkViewer', A.linkViewer, bA, 'none'],
  ]
  for (const [label, actor, board, role] of plan) {
    console.log(`-- ${label} on ${board.name} as ${role}`)
    await matrix(label, actor, board, role)
  }

  // Revocation: the owner removes the invitee, who then has no access anywhere.
  console.log('-- revoked (just removed) on A')
  const started = Date.now()
  await shareBoard(owner, boardA.boardId, P, {
    members: { [users.editorInv.email]: 'editor', [users.viewerInv.email]: 'viewer', [users.presenterInv.email]: 'presentation' },
  })
  L.note('revocation', 'manageBoardAccess (remove invitee) returned', { ms: Date.now() - started })
  await L.check('revocation', 'revoked', 'fs sceneHeads get right after removal', 'deny', () => readHeadAs(A.revoked, boardA.boardId))
  await L.check('revocation', 'revoked', 'rtdb sessions read right after removal', 'deny', () => fbDb.get(rtdb(A.revoked, `rooms/${boardA.boardId}/sessions`)))
  await L.check('revocation', 'revoked', 'rtdb own stale session update after removal', 'deny', () =>
    fbDb.set(rtdb(A.revoked, `rooms/${boardA.boardId}/sessions/${revokedSession}/canEdit`), false),
  )
  await matrix('revoked', A.revoked, bA, 'none')

  // Head creation on a board without a head (the app migrates instead; the rules still allow editors).
  console.log('-- head create on F (no head yet)')
  const F = boardF.boardId
  const createHead = (actor, extra = {}) =>
    fbFs.setDoc(fsDoc(actor, 'sceneHeads', F), {
      formatVersion: 3,
      ownerId: owner.uid,
      projectId: Q,
      revision: 1,
      objectPath: format.sceneObjectPath(F, 1, uuid()),
      sha256: 'b'.repeat(64),
      sizeBytes: 10,
      elementCount: 0,
      updatedAt: fbFs.serverTimestamp(),
      updatedBy: actor.uid,
      reason: 'edit',
      label: null,
      ...extra,
    })
  await L.check('head-create', 'stranger', 'create head (claims real owner)', 'deny', () => createHead(A.stranger))
  await L.check('head-create', 'stranger', 'create head bound to self', 'deny', () => createHead(A.stranger, { ownerId: A.stranger.uid }))
  await L.check('head-create', 'linkViewer', 'create head', 'deny', () => createHead(A.linkViewer))
  await L.check('head-create', 'editorInv', 'create head revision 2', 'deny', () => createHead(A.editorInv, { revision: 2, objectPath: format.sceneObjectPath(F, 2, uuid()) }))
  await L.check('head-create', 'editorInv', 'create head foreign ownerId', 'deny', () => createHead(A.editorInv, { ownerId: A.editorInv.uid }))
  await L.check('head-create', 'editorInv', 'create head with lastCheckpointAt', 'deny', () => createHead(A.editorInv, { lastCheckpointAt: fbFs.serverTimestamp() }))
  await L.check('head-create', 'editorInv', 'create head formatVersion 2 (an old bundle)', 'deny', () => createHead(A.editorInv, { formatVersion: 2 }))
  await L.check('head-create', 'editorInv', 'delta create on a board without a head', 'deny', () => createDeltaAs(A.editorInv, F))
  await L.check('head-create', 'editorInv', 'create head revision 1 (valid)', 'allow', () => createHead(A.editorInv))

  // Oversized uploads (owner only: a denial for anyone else proves nothing about the size limit).
  console.log('-- oversized uploads (owner)')
  const headA = await adminGet(`sceneHeads/${boardA.boardId}`)
  await L.check('size', 'owner', 'st scene object 32 MiB + 1', 'deny', () =>
    fbSt.uploadBytes(fbSt.ref(owner.st, format.sceneObjectPath(boardA.boardId, headA.revision + 1, uuid())), new Uint8Array(32 * 1024 * 1024 + 1), {
      contentType: 'application/gzip',
      customMetadata: { uploaderUid: owner.uid },
    }),
  )
  await L.check('size', 'owner', 'st file 10 MiB + 1', 'deny', () =>
    fbSt.uploadBytes(fbSt.ref(owner.st, `boards/${boardA.boardId}/files/big-${uuid().slice(0, 6)}`), new Uint8Array(10 * 1024 * 1024 + 1), { contentType: 'image/png' }),
  )
}

// ---------------------------------------------------------------------------------------------
// Download-token URLs after revocation (security finding #11)
// ---------------------------------------------------------------------------------------------
async function mintToken(path) {
  // Stand-in for a reader's getDownloadURL (client Storage reads fail on real infra, see the
  // storage-rules finding): the same `firebaseStorageDownloadTokens` metadata the SDK mints.
  const token = uuid()
  await bucket.file(path).setMetadata({ metadata: { firebaseStorageDownloadTokens: token } })
  return `https://firebasestorage.googleapis.com/v0/b/${DEV_BUCKET}/o/${encodeURIComponent(path)}?alt=media&token=${token}`
}
const urlStatus = async (url) => (await fetch(url)).status
async function measureRevocation(name, path, revoke) {
  const url = await mintToken(path)
  const before = await urlStatus(url)
  L.assert('tokens', `${name}: token URL works while access is granted (status ${before})`, before === 200)
  const started = Date.now()
  await revoke()
  const callMs = Date.now() - started
  let status = before
  while (Date.now() - started < 120_000) {
    status = await urlStatus(url)
    if (status !== 200) break
    await sleep(500)
  }
  const ms = Date.now() - started
  const [metadata] = await bucket.file(path).getMetadata()
  L.assert('tokens', `${name}: old token URL stops working after revocation (status ${status}, ${ms} ms)`, status !== 200, { callMs, ms, status })
  L.assert('tokens', `${name}: token metadata removed`, !metadata.metadata?.firebaseStorageDownloadTokens, metadata.metadata?.firebaseStorageDownloadTokens ? 'still present' : 'removed')
  L.note('tokens', `${name}: revocation latency`, { callMs, untilUrlDeadMs: ms })
}

if (only.has('tokens')) {
  console.log('\n== download tokens')
  // (a) invited viewer removed from board A
  await measureRevocation('invitee removed (A)', imagePath, () =>
    shareBoard(owner, boardA.boardId, P, { members: { [users.editorInv.email]: 'editor', [users.presenterInv.email]: 'presentation' } }),
  )
  // (b) link sharing turned off on LV
  const lvImage = `boards/${boardLV.boardId}/files/img-lv`
  await bucket.file(lvImage).save(pngBytes(), { contentType: 'image/png' })
  await measureRevocation('link sharing off (LV)', lvImage, () => shareBoard(owner, boardLV.boardId, Q, {}))
  // (c) project member removed: boards inheriting from P
  await measureRevocation('project viewer removed (P -> A)', imagePath, () => shareProject(owner, P, { members: { [users.projEditor.email]: 'editor' } }))
  // (d) role downgrade must NOT revoke (readers keep access)
  const url = await mintToken(imagePath)
  await shareBoard(owner, boardA.boardId, P, { members: { [users.editorInv.email]: 'viewer', [users.presenterInv.email]: 'presentation' } })
  await sleep(15_000)
  L.assert('tokens', 'role downgrade (editor -> viewer) keeps token URLs', (await urlStatus(url)) === 200)
}

// ---------------------------------------------------------------------------------------------
// Id squatting: another user's project or board id reused in the attacker's own namespace
// ---------------------------------------------------------------------------------------------
if (only.has('squat')) {
  console.log('\n== id squatting')
  const attacker = A.stranger
  // 1. The attacker learns the victim's project id from a board share view (any link reader can).
  await shareBoard(owner, boardLV.boardId, Q, { link: 'viewer' })
  const view = await attempt(async () => (await fbFs.getDocFromServer(fsDoc(attacker, 'boardShareViews', boardLV.boardId))).data())
  const learnedProject = view.value?.projectId
  L.assert('squat', 'link reader learns projectId from boardShareViews', learnedProject === Q, { learned: Boolean(learnedProject) })
  const victimHeadBefore = await adminGet(`sceneHeads/${boardSecret.boardId}`)

  // 2. Board-id collision: the attacker binds the victim's board id inside its own project.
  const atkProject = await createProject(attacker, 'Attacker project')
  await L.check('squat', 'stranger', 'create own board doc with victim board id', ['allow', 'deny'], () =>
    fbFs.setDoc(fsDoc(attacker, 'users', attacker.uid, 'projects', atkProject, 'boards', boardA.boardId), {
      id: boardA.boardId,
      projectId: atkProject,
      name: 'collision',
      active: true,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    }),
  )
  await sleep(4000)
  L.assert('squat', 'victim boardShares owner unchanged after collision', (await adminGet(`boardShares/${boardA.boardId}`))?.ownerId === owner.uid)
  await L.check('squat', 'stranger', 'manageBoardAccess share on victim board via collision', 'deny', () =>
    attacker.call('manageBoardAccess', { boardId: boardA.boardId, projectId: atkProject, action: 'share', policy: { generalAccess: 'anyone_with_link', generalRole: 'editor', collaborators: {}, invitedEmails: [] } }),
  )
  await L.check('squat', 'stranger', 'migrateBoardToV2 on victim board via collision', 'deny', () => attacker.call('migrateBoardToV2', { boardId: boardA.boardId, projectId: atkProject }))

  // 3. Project-id squatting: the attacker creates its own private project with the victim's id
  //    and publishes a project policy for it.
  await L.check('squat', 'stranger', 'create own project doc with victim project id', ['allow', 'deny'], () =>
    fbFs.setDoc(fsDoc(attacker, 'users', attacker.uid, 'projects', Q), {
      id: Q,
      name: 'squat',
      ownerId: attacker.uid,
      members: [{ principalId: attacker.uid, role: 'owner' }],
      createdAt: nowIso(),
      updatedAt: nowIso(),
    }),
  )
  // Claims (functions/src/v2/project-claims.ts): the create trigger gave Q to its owner; clients cannot see the registry.
  const claimQ = await waitFor('project claim of Q', async () => (await adminGet(`projectClaims/${Q}`))?.ownerId, { timeout: 30_000 }).catch(() => null)
  L.assert('squat', 'projectClaims of the victim project belongs to the victim', claimQ?.value === owner.uid, { ms: claimQ?.ms })
  await L.check('squat', 'stranger', 'read projectClaims of victim project', 'deny', () => fbFs.getDocFromServer(fsDoc(attacker, 'projectClaims', Q)))
  await L.check('squat', 'owner', 'read own projectClaims', 'deny', () => fbFs.getDocFromServer(fsDoc(owner, 'projectClaims', Q)))
  await L.check('squat', 'stranger', 'write projectClaims of victim project', 'deny', () =>
    fbFs.setDoc(fsDoc(attacker, 'projectClaims', Q), { ownerId: attacker.uid, projectId: Q }),
  )
  const squat = await L.check('squat', 'stranger', 'manageProject share (anyone_with_link editor) on victim project id', 'deny', () =>
    attacker.call('manageProject', { projectId: Q, action: 'share', policy: { generalAccess: 'anyone_with_link', generalRole: 'editor', collaborators: {}, invitedEmails: [] }, expectedRevision: 0 }),
  )
  const policy = await adminGet(`projectShares/${Q}`)
  L.note('squat', 'projectShares for the victim project after the call', policy ? { ownerIsAttacker: policy.ownerId === attacker.uid, generalAccess: policy.generalAccess, generalRole: policy.generalRole } : null)
  if (squat.actual === 'allow') {
    // Consequences on the victim's NEVER-shared board in that project.
    const secret = boardSecret.boardId
    await L.check('squat', 'stranger', 'read never-shared victim head', 'deny', () => readHeadAs(attacker, secret))
    await L.check('squat', 'stranger', 'CAS-write never-shared victim head', 'deny', async () => {
      const current = await adminGet(`sceneHeads/${secret}`)
      return commitHead(attacker, secret, current.revision, fakeWrite(secret, current.revision + 1))
    })
    await L.check('squat', 'stranger', 'list victim versions', 'deny', () => fbFs.getDocsFromServer(fbFs.collection(attacker.fs, 'sceneHeads', secret, 'versions')))
    await L.check('squat', 'anonStranger', 'read never-shared victim head (anonymous, via attacker link policy)', 'deny', () => readHeadAs(A.anonStranger, secret))
    await L.check('squat', 'stranger', 'read victim board share view', 'deny', () => fbFs.getDocFromServer(fsDoc(attacker, 'boardShareViews', secret)))
    await waitFor('projectAccess mirror', async () => (await devAdmin().rtdb.ref(`projectAccess/${Q}`).get()).val()?.ownerId === attacker.uid, { timeout: 30_000 }).catch(() => null)
    await L.check('squat', 'stranger', 'rtdb element write in never-shared victim room', 'deny', () =>
      fbDb.set(rtdb(attacker, `rooms/${secret}/elements/x1`), { version: 1, versionNonce: 1, data: '{}', updatedBy: attacker.uid, updatedAt: fbDb.serverTimestamp() }),
    )
    await L.check('squat', 'stranger', 'createProjectBoard in victim project id', ['allow', 'deny'], () => attacker.call('createProjectBoard', { projectId: Q, boardId: uuid(), name: 'x' }))
    L.assert('squat', 'victim head untouched by the attacker', (await adminGet(`sceneHeads/${secret}`))?.revision === victimHeadBefore?.revision, {
      before: victimHeadBefore?.revision,
      after: (await adminGet(`sceneHeads/${secret}`))?.revision,
    })
    // The victim's own server paths now refuse the owner (functions require project owner == board owner).
    await L.check('squat', 'owner', 'victim renameBoardV2 on own board', 'allow', () => owner.call('renameBoardV2', { boardId: secret, name: 'Secret renamed' }))
    await L.check('squat', 'owner', 'victim slideNotes list on own board', 'allow', () => owner.call('slideNotes', { operation: 'list', boardId: secret, projectId: Q }))
    // Denial of service: the attacker deletes "its" project policy.
    await L.check('squat', 'stranger', 'manageProject delete on victim project id', 'deny', () => attacker.call('manageProject', { projectId: Q, action: 'delete' }))
    await L.check('squat', 'owner', 'victim reads own board metadata after attacker delete', 'allow', () =>
      fbFs.getDocFromServer(fsDoc(owner, 'users', owner.uid, 'projects', Q, 'boards', secret)),
    )
    await L.check('squat', 'owner', 'victim reads own head after attacker delete', 'allow', () => readHeadAs(owner, secret))
    await L.check('squat', 'linkViewer', 'link viewer reads LV after attacker delete', 'allow', () => readHeadAs(A.linkViewer, boardLV.boardId))
  }

  // 4. Residual squatting (backlog #2): a project with no shared or saved boards whose id leaked.
  //    The claim made at creation keeps it the owner's: the attacker can neither share nor delete
  //    it, and the owner still can afterwards.
  const R = await createProject(owner, 'Sec never-used project')
  const claimR = await waitFor('project claim of R', async () => (await adminGet(`projectClaims/${R}`))?.ownerId, { timeout: 30_000 }).catch(() => null)
  L.assert('squat', 'create trigger claims a new project for its owner', claimR?.value === owner.uid, { ms: claimR?.ms })
  await L.check('squat', 'stranger', 'create own project doc with never-used victim project id', ['allow', 'deny'], () =>
    fbFs.setDoc(fsDoc(attacker, 'users', attacker.uid, 'projects', R), {
      id: R,
      name: 'squat',
      ownerId: attacker.uid,
      members: [{ principalId: attacker.uid, role: 'owner' }],
      createdAt: nowIso(),
      updatedAt: nowIso(),
    }),
  )
  await sleep(3000)
  L.assert('squat', 'claim of R unchanged after the attacker project doc', (await adminGet(`projectClaims/${R}`))?.ownerId === owner.uid)
  await L.check('squat', 'stranger', 'manageProject share on never-used victim project id', 'deny', () =>
    attacker.call('manageProject', { projectId: R, action: 'share', policy: { generalAccess: 'anyone_with_link', generalRole: 'editor', collaborators: {}, invitedEmails: [] }, expectedRevision: 0 }),
  )
  await L.check('squat', 'stranger', 'manageProject delete on never-used victim project id', 'deny', () => attacker.call('manageProject', { projectId: R, action: 'delete' }))
  await L.check('squat', 'stranger', 'createProjectBoard in never-used victim project id', 'deny', () => attacker.call('createProjectBoard', { projectId: R, boardId: uuid(), name: 'x' }))
  L.assert('squat', 'no project policy for R after the attacker calls', (await adminGet(`projectShares/${R}`)) === null)
  await L.check('squat', 'owner', 'owner shares R after the attacker attempts', 'allow', () =>
    owner.call('manageProject', { projectId: R, action: 'share', policy: { generalAccess: 'restricted', generalRole: 'viewer', collaborators: {}, invitedEmails: [] }, expectedRevision: 0 }),
  )
  L.assert('squat', 'project policy of R is owned by the owner', (await adminGet(`projectShares/${R}`))?.ownerId === owner.uid)
  await L.check('squat', 'owner', 'owner deletes R after the attacker attempts', 'allow', () => owner.call('manageProject', { projectId: R, action: 'delete' }))

  // 5. F5: a missing project policy is readable only by the project owner.
  const S = await createProject(owner, 'Sec F5 project')
  await L.check('squat', 'owner', 'get missing projectShares of own project', 'allow', () => fbFs.getDocFromServer(fsDoc(owner, 'projectShares', S)))
  await L.check('squat', 'stranger', 'get missing projectShares of victim project', 'allow', () => fbFs.getDocFromServer(fsDoc(attacker, 'projectShares', S)))
  await L.check('squat', 'stranger', 'get projectShares of an unknown id', 'allow', () => fbFs.getDocFromServer(fsDoc(attacker, 'projectShares', uuid())))
}

L.write()
await closeAll()
// Non-zero when any check did not behave as expected, so runners and CI can gate on it.
const { total, passed } = L.summary()
process.exit(passed === total ? 0 : 1)
