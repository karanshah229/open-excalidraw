// Emulator integration: v2 scenes and history with two simulated clients (Firebase JS SDK in Node).
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { after, before, test } from 'node:test'
import { decodeSceneObject, sceneObjectPath } from '../../apps/whiteboard/src/features/board-core/format.ts'
import { ManualConnectivity } from '../../apps/whiteboard/src/features/board-core/runtime.ts'
import { MemoryKeyValueBackend } from '../../apps/whiteboard/src/features/board-core/local-scene-store.ts'
import { decodeDeltas } from '../../apps/whiteboard/src/features/board-core/scene-deltas.ts'
import {
  adminDeleteDocs,
  adminPutDeltas,
  adminSetDoc,
  client,
  closeAdmin,
  compactNow,
  el,
  newBoardId,
  newProjectId,
  scene,
  seedBoard,
  session,
  settled,
  waitFor,
} from './emulator-helpers.mjs'

/** The default sort order (UTF-16 code units), written out. */
const byCodeUnit = (a, b) => Number(a > b) - Number(a < b)

let owner
let guest
const opened = []
const open = (...args) => {
  const s = session(...args)
  opened.push(s.session)
  return s
}

before(async () => {
  owner = await client('owner')
  guest = await client('guest')
  console.log(`[v2-client] rules: ${process.env.V2_CLIENT_RULES ?? 'unknown'}`)
})

after(async () => {
  for (const s of opened) s.dispose()
  await owner?.close()
  await guest?.close()
  await closeAdmin()
})

async function headScene(c, boardId) {
  const head = await c.cloud.readHead(boardId, 'server')
  return { head, object: await decodeSceneObject(await c.cloud.getObject(head.objectPath)) }
}

void test('concurrent saves from two clients converge (CAS conflict → merge → retry; B16)', async () => {
  const boardId = newBoardId()
  const projectId = newProjectId()
  await seedBoard({ ownerId: owner.uid, boardId, projectId, share: 'editor' })
  const a = open(owner, boardId, { projectId, ownerId: owner.uid })
  const b = open(guest, boardId, { projectId, ownerId: owner.uid, role: 'editor' })
  await a.session.load()
  await b.session.load()
  // Both edit at the same moment; "shared" is edited by both at the same version (tie → lower nonce).
  a.session.saveLocal(scene([el('from-a', 1, 1), el('shared', 2, 500)]))
  b.session.saveLocal(scene([el('from-b', 1, 1), el('shared', 2, 100)]))
  await waitFor(() => settled(a.session) && settled(b.session), 15000, 'both synced')
  const { head, object } = await headScene(owner, boardId)
  assert.deepEqual(object.elements.map((e) => e.id).sort(byCodeUnit), ['from-a', 'from-b', 'shared'])
  assert.equal(object.elements.find((e) => e.id === 'shared').versionNonce, 100)
  assert.ok(head.revision >= 2)
  assert.equal(head.ownerId, owner.uid, 'head bound to the real owner (B20)')
  // Both clients' views converge through the head listener.
  await waitFor(
    () => a.remotes.some((u) => u.elements.some((e) => e.id === 'from-b')) || head.updatedBy === owner.uid,
    8000,
    'A sees B',
  )
})

void test('a stranger cannot claim or overwrite a board head (rules sanity, B20)', async () => {
  const boardId = newBoardId()
  const projectId = newProjectId()
  await seedBoard({ ownerId: owner.uid, boardId, projectId }) // private board
  const intruder = await client('intruder')
  try {
    await assert.rejects(
      intruder.cloud.commitHead(boardId, null, {
        objectPath: sceneObjectPath(boardId, 1, 'aaaaaaaa-bbbb'),
        sha256: 'a'.repeat(64),
        sizeBytes: 10,
        elementCount: 0,
        reason: 'edit',
        label: null,
        ownerId: intruder.uid,
        projectId,
      }),
    )
    const a = open(owner, boardId, { projectId, ownerId: owner.uid })
    await a.session.load()
    a.session.saveLocal(scene([el('mine', 1, 1)]))
    await waitFor(() => settled(a.session), 10000, 'owner saved')
    const s = open(intruder, boardId, { projectId, ownerId: owner.uid, role: 'editor' })
    const loaded = await s.session.load()
    assert.equal(loaded.readOnly, 'blocked', 'denied head read → blocked, not an empty editable canvas')
  } finally {
    await intruder.close()
  }
})

void test('restore merges with a concurrent edit and is saved with reason restore (ADR §2.2)', async () => {
  const boardId = newBoardId()
  const projectId = newProjectId()
  await seedBoard({ ownerId: owner.uid, boardId, projectId, share: 'editor' })
  const a = open(owner, boardId, { projectId, ownerId: owner.uid })
  await a.session.load()
  a.session.saveLocal(scene([el('shape', 1, 1, { x: 1 })]))
  await waitFor(() => settled(a.session) && a.session.status$.get().revision === 1, 10000, 'rev 1')
  const rev1 = (await headScene(owner, boardId)).head
  // The checkpoint trigger is the backend's; simulate the version doc it would write for revision 1.
  await adminSetDoc(`sceneHeads/${boardId}/versions/1`, {
    formatVersion: 2,
    revision: 1,
    objectPath: rev1.objectPath,
    sha256: rev1.sha256,
    sizeBytes: rev1.sizeBytes,
    elementCount: 1,
    fileIds: [],
    createdAt: new Date(),
    createdBy: owner.uid,
    reason: 'edit',
    keptBecause: 'first',
    label: null,
    expiresAt: new Date(Date.now() + 30 * 86400000),
  })
  a.session.saveLocal(scene([el('shape', 2, 1, { x: 2 }), el('later', 1, 1)]))
  await waitFor(() => settled(a.session) && a.session.status$.get().revision === 2, 10000, 'rev 2')

  const b = open(guest, boardId, { projectId, ownerId: owner.uid, role: 'editor' })
  await b.session.load()
  const page = await a.session.history.list({ limit: 5 })
  assert.deepEqual(
    page.items.map((item) => item.revision),
    [1],
  )
  const preview = await a.session.history.load('1')
  assert.equal(preview.elements[0].x, 1)
  assert.equal(a.session.status$.get().revision, 2, 'preview writes nothing (B26)')

  b.session.saveLocal(scene([el('shape', 2, 1, { x: 2 }), el('later', 1, 1), el('by-b', 1, 1)]))
  const result = await a.session.history.restore('1')
  assert.equal(result.clearUndo, true)
  await result.saved
  await waitFor(() => settled(a.session) && settled(b.session), 15000, 'both synced after restore')
  const { object } = await headScene(owner, boardId)
  const byId = new Map(object.elements.map((e) => [e.id, e]))
  assert.equal(byId.get('shape').x, 1, 'restored content')
  assert.equal(byId.get('later').isDeleted, true, 'element absent from the version is tombstoned')
  assert.ok(byId.get('by-b') && !byId.get('by-b').isDeleted, 'concurrent edit merged by LWW, not discarded')
})

void test('offline edit survives a reload and syncs on reconnect; images upload once and hydrate (B10, B82, B83)', async () => {
  const boardId = newBoardId()
  const projectId = newProjectId()
  await seedBoard({ ownerId: owner.uid, boardId, projectId, share: 'editor' })
  const local = new MemoryKeyValueBackend()
  const a = open(owner, boardId, { projectId, ownerId: owner.uid, local })
  await a.session.load()
  const dataURL =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  const file = { id: 'img1', mimeType: 'image/png', dataURL, created: 1 }
  a.session.saveLocal(scene([el('image', 1, 1, { type: 'image', fileId: 'img1' })], { files: { img1: file } }))
  await waitFor(() => settled(a.session), 10000, 'image saved')
  a.session.dispose()

  // Offline: network down for Firestore + RTDB and the connectivity signal off.
  await owner.setNetwork(false)
  const connectivity = new ManualConnectivity(false)
  const offline = open(owner, boardId, { projectId, ownerId: owner.uid, local, connectivity })
  const loaded = await offline.session.load()
  assert.equal(loaded.readOnly, null, 'downloaded board stays editable offline')
  assert.equal(loaded.scene.files.img1.dataURL, dataURL)
  assert.equal(offline.session.saveLocal(scene([...loaded.scene.elements, el('offline-edit', 1, 1)])).accepted, true)
  await waitFor(
    () => offline.session.status$.get().pending && offline.session.status$.get().kind === 'offline',
    5000,
    'offline pending',
  )
  await offline.session.flush()
  offline.session.dispose() // reload
  await owner.setNetwork(true)

  const reopened = open(owner, boardId, { projectId, ownerId: owner.uid, local })
  await reopened.session.load()
  await waitFor(
    () => settled(reopened.session) && reopened.session.status$.get().revision >= 2,
    15000,
    'offline edit synced',
  )
  const { object } = await headScene(owner, boardId)
  assert.deepEqual(object.elements.map((e) => e.id).sort(byCodeUnit), ['image', 'offline-edit'])
  assert.deepEqual(object.fileIds, ['img1'])

  // Another device hydrates image bytes from boards/{id}/files/{fileId}.
  const b = open(guest, boardId, { projectId, ownerId: owner.uid, role: 'editor' })
  const bLoaded = await b.session.load()
  assert.equal(bLoaded.scene.files.img1.dataURL, dataURL)

  // A device that never downloaded the board cannot edit it offline.
  const fresh = await client('fresh')
  try {
    await fresh.setNetwork(false)
    const f = open(fresh, boardId, {
      projectId,
      ownerId: owner.uid,
      role: 'editor',
      connectivity: new ManualConnectivity(false),
    })
    const fLoaded = await Promise.race([
      f.session.load(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('load hung')), 15000)),
    ])
    assert.equal(fLoaded.readOnly, 'not-downloaded')
    assert.equal(f.session.saveLocal(scene([el('x', 1, 1)])).accepted, false)
    f.session.dispose()
  } finally {
    await fresh.close()
  }
})

void test('viewers can read but never write (B28, B59)', async () => {
  const boardId = newBoardId()
  const projectId = newProjectId()
  await seedBoard({ ownerId: owner.uid, boardId, projectId, share: 'viewer' })
  const a = open(owner, boardId, { projectId, ownerId: owner.uid })
  await a.session.load()
  a.session.saveLocal(scene([el('a', 1, 1)]))
  await waitFor(() => settled(a.session), 10000, 'owner saved')
  const v = open(guest, boardId, { projectId, ownerId: owner.uid, role: 'viewer' })
  const loaded = await v.session.load()
  assert.equal(loaded.scene.elements.length, 1)
  assert.equal(loaded.readOnly, 'viewer')
  assert.equal(v.session.saveLocal(scene([el('a', 5, 5)])).accepted, false)
  // Even a direct commit attempt is rejected by the rules.
  const head = (await headScene(guest, boardId)).head
  const outcome = guest.cloud.commitHead(boardId, head.revision, {
    objectPath: head.objectPath,
    sha256: head.sha256,
    sizeBytes: head.sizeBytes,
    elementCount: 1,
    reason: 'edit',
    label: null,
    ownerId: owner.uid,
    projectId,
  })
  await assert.rejects(outcome)
})

/** A session's view of the editor's scene (what it merged remote updates into). */
const viewOf = (s) => s.view.scene.elements
const shown = (s, id) => viewOf(s).find((element) => element.id === id)

void test('delta saves: Admin-written deltas reach real clients (load over several pages, live); deletions and a real compaction keep the content; a later save resets the fold fields', async () => {
  const boardId = newBoardId()
  const projectId = newProjectId()
  await seedBoard({ ownerId: owner.uid, boardId, projectId, share: 'editor' })
  const a = open(owner, boardId, { projectId, ownerId: owner.uid })
  await a.session.load()
  a.session.saveLocal(scene([el('base', 1, 1)]))
  await waitFor(() => settled(a.session) && a.session.status$.get().revision === 1, 10000, 'rev 1')

  // More than two query pages (500 each) of pending deltas: e{k} gets ever higher versions.
  const t0 = Date.now() - 60_000
  await adminPutDeltas(
    boardId,
    Array.from({ length: 1050 }, (_, i) => ({
      id: `admin-${i}`,
      body: { elements: [el(`e${i % 50}`, 1 + Math.floor(i / 50), 1, { x: i })] },
      createdAtMs: t0 + i,
    })),
  )
  const b = open(guest, boardId, { projectId, ownerId: owner.uid, role: 'editor' })
  const loaded = await b.session.load()
  const byId = new Map(loaded.scene.elements.map((element) => [element.id, element]))
  assert.equal(loaded.scene.elements.length, 51, 'base + 50 delta elements')
  assert.equal(byId.get('e0').x, 1000, 'the newest copy of e0 (delta 1000, third page)')
  assert.equal(byId.get('e49').x, 1049)
  assert.equal(loaded.pending, false)
  // `a` was open before the deltas were written: its listener applied them.
  await waitFor(() => shown(a.session, 'e49')?.x === 1049, 15000, 'a applied the deltas live')

  // A live delta (with appState) after both opened.
  await adminPutDeltas(boardId, [
    { id: 'admin-live', body: { elements: [el('live', 1, 1)], appState: { viewBackgroundColor: '#123456' } }, createdAtMs: Date.now() },
  ])
  await waitFor(() => shown(a.session, 'live') && shown(b.session, 'live'), 10000, 'live delta on both')
  assert.equal(b.session.status$.get().pending, false)

  // Deleting deltas (as compaction does after its commit) removes nothing; nobody saves.
  await adminDeleteDocs(Array.from({ length: 10 }, (_, i) => `sceneHeads/${boardId}/deltas/admin-${i}`))
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.ok(shown(a.session, 'e0') && shown(b.session, 'e9'))
  assert.ok(settled(a.session) && settled(b.session), 'still synced: nothing to save')

  // A real compaction (forced, 500 deltas per run): the head moves with reason compact.
  const outcomes = await compactNow(boardId)
  assert.ok(outcomes.filter((outcome) => outcome.state === 'committed').length >= 3, JSON.stringify(outcomes))
  const compacted = await headScene(owner, boardId)
  assert.equal(compacted.head.reason, 'compact')
  assert.ok(compacted.head.foldedCount > 0)
  assert.equal(compacted.object.appState.viewBackgroundColor, '#123456')
  await waitFor(
    () => [a, b].every((s) => s.session.status$.get().revision === compacted.head.revision),
    15000,
    'both adopted the compacted head',
  )
  for (const s of [a, b]) {
    assert.equal(shown(s.session, 'e0').x, 1000)
    assert.ok(shown(s.session, 'live') && shown(s.session, 'base'))
  }
  await waitFor(() => settled(a.session) && settled(b.session), 5000, 'synced after the compaction')
  assert.equal((await headScene(owner, boardId)).head.reason, 'compact', 'no client rewrote the compacted content')

  // A reader opened now loads the compacted base (no deltas left) with the same content.
  const c = open(owner, boardId, { projectId, ownerId: owner.uid })
  const reloaded = await c.session.load()
  assert.equal(reloaded.scene.elements.length, 52)

  // A client save after a compaction is accepted: it resets foldedCount/foldedThrough.
  b.session.saveLocal(scene([...viewOf(b.session), el('after', 1, 1)]))
  await waitFor(() => settled(b.session), 10000, 'saved after the compaction')
  const { head, object } = await headScene(owner, boardId)
  assert.equal(head.reason, 'edit')
  assert.equal(head.foldedCount, 0)
  assert.equal(head.foldedThrough, null)
  assert.ok(object.elements.some((element) => element.id === 'after'))
  assert.ok(object.elements.some((element) => element.id === 'live'))
})

void test('delta saves (flag on): two clients converge through delta documents under the real rules; a fresh client loads the same scene; a real compaction folds them; a big paste is a full write', async () => {
  const boardId = newBoardId()
  const projectId = newProjectId()
  await seedBoard({ ownerId: owner.uid, boardId, projectId, share: 'editor' })
  const flag = { projectId, ownerId: owner.uid, deltaSaves: true }
  const a = open(owner, boardId, flag)
  await a.session.load()
  // A new board's first save is a full write (no head yet).
  a.session.saveLocal(scene([el('base', 1, 1)]))
  await waitFor(() => settled(a.session) && a.session.status$.get().revision === 1, 10000, 'rev 1')
  assert.equal((await owner.cloud.readHead(boardId, 'server')).formatVersion, 3, 'flag on: head format 3')

  // Concurrent edits from both clients, including the same element (tie at version 2: lower nonce wins).
  const b = open(guest, boardId, { ...flag, role: 'editor' })
  await b.session.load()
  for (let i = 0; i < 4; i++) {
    a.session.saveLocal(scene([...viewOf(a.session), el(`a${i}`, 1, 1)]))
    b.session.saveLocal(scene([...viewOf(b.session), el(`b${i}`, 1, 1)]))
    await new Promise((resolve) => setTimeout(resolve, 60))
  }
  a.session.saveLocal(scene([...viewOf(a.session).filter((e) => e.id !== 'base'), el('base', 2, 500, { x: 1 })]))
  b.session.saveLocal(scene([...viewOf(b.session).filter((e) => e.id !== 'base'), el('base', 2, 100, { x: 2 })]))
  const expected = ['a0', 'a1', 'a2', 'a3', 'b0', 'b1', 'b2', 'b3', 'base']
  const sameView = (s) =>
    viewOf(s)
      .map((e) => `${e.id}:${e.version}:${e.versionNonce}`)
      .sort(byCodeUnit)
      .join()
  await waitFor(
    () =>
      settled(a.session) &&
      settled(b.session) &&
      sameView(a.session) === sameView(b.session) &&
      viewOf(a.session)
        .map((e) => e.id)
        .sort(byCodeUnit)
        .join() === expected.join(),
    20000,
    'both converged',
  )
  assert.equal(shown(a.session, 'base').versionNonce, 100)
  const head = await owner.cloud.readHead(boardId, 'server')
  assert.equal(head.revision, 1, 'edits wrote deltas, not heads')
  const records = await owner.cloud.listDeltas(boardId)
  assert.ok(records.length >= 2, `delta documents: ${records.length}`)
  assert.ok(records.every((record) => [owner.uid, guest.uid].includes(record.createdBy)))
  assert.ok(records.every((record) => record.sizeBytes === record.body.byteLength && record.baseRevision === 1))
  const elementsPerDelta = (await decodeDeltas(records)).map((delta) => delta.body.elements.length)
  assert.ok(Math.max(...elementsPerDelta) <= 3, `each delta holds only its own save's changes: ${elementsPerDelta}`)

  // A fresh client (another device) loads the same scene: base + deltas.
  const c = open(owner, boardId, flag)
  const loaded = await c.session.load()
  assert.equal(
    loaded.scene.elements
      .map((e) => `${e.id}:${e.version}:${e.versionNonce}`)
      .sort(byCodeUnit)
      .join(),
    sameView(a.session),
  )

  // Creating an id that exists is denied by the rules; the document reads back as ours (B17).
  const write = { baseRevision: 1, body: records[0].body, elementCount: 0 }
  await owner.cloud.createDelta(boardId, 'retry-test-1', write)
  await assert.rejects(owner.cloud.createDelta(boardId, 'retry-test-1', write), (error) => error.code === 'permission-denied')
  assert.equal((await owner.cloud.readDelta(boardId, 'retry-test-1')).createdBy, owner.uid)
  assert.equal(await owner.cloud.readDelta(boardId, 'missing-1'), null)

  // The real compaction folds every delta into a new base; the clients adopt it and save nothing.
  const outcomes = await compactNow(boardId)
  assert.ok(outcomes.some((outcome) => outcome.state === 'committed'), JSON.stringify(outcomes))
  const compacted = await headScene(owner, boardId)
  assert.equal(compacted.head.reason, 'compact')
  assert.deepEqual(compacted.object.elements.map((e) => e.id).sort(byCodeUnit), expected)
  assert.equal((await owner.cloud.listDeltas(boardId)).length, 0)
  await waitFor(
    () => [a, b].every((s) => s.session.status$.get().revision === compacted.head.revision && settled(s.session)),
    15000,
    'both adopted the compacted head',
  )
  assert.equal((await owner.cloud.readHead(boardId, 'server')).reason, 'compact', 'no client rewrote it')

  // A big paste (gzip body over 256 KiB) is a full write: a new base and a head move.
  const big = Array.from({ length: 40 }, (_, i) => el(`big-${i}`, 1, 1, { text: randomBytes(12_000).toString('base64') }))
  a.session.saveLocal(scene([...viewOf(a.session), ...big]))
  await waitFor(() => settled(a.session), 20000, 'big paste saved')
  const afterPaste = await headScene(owner, boardId)
  assert.equal(afterPaste.head.revision, compacted.head.revision + 1)
  assert.equal(afterPaste.head.reason, 'edit')
  assert.equal(afterPaste.head.formatVersion, 3)
  assert.equal(afterPaste.object.elements.length, expected.length + 40)
  assert.equal((await owner.cloud.listDeltas(boardId)).length, 0, 'no delta for the paste')
  await waitFor(() => shown(b.session, 'big-39') !== undefined, 15000, 'b adopted the pasted base')
})

void test('delta saves (flag on): the rules refuse a viewer delta; offline edits sync as one delta after a reload', async () => {
  const boardId = newBoardId()
  const projectId = newProjectId()
  await seedBoard({ ownerId: owner.uid, boardId, projectId, share: 'viewer' })
  const flag = { projectId, ownerId: owner.uid, deltaSaves: true }
  const local = new MemoryKeyValueBackend()
  const a = open(owner, boardId, { ...flag, local })
  await a.session.load()
  a.session.saveLocal(scene([el('a', 1, 1), el('b', 1, 1)]))
  await waitFor(() => settled(a.session) && a.session.status$.get().revision === 1, 10000, 'rev 1')
  assert.equal((await guest.cloud.listDeltas(boardId)).length, 0, 'viewers may list deltas')
  await assert.rejects(
    guest.cloud.createDelta(boardId, 'viewer-1', { baseRevision: 1, body: new Uint8Array([31, 139]), elementCount: 0 }),
    (error) => error.code === 'permission-denied',
  )
  a.session.dispose()

  await owner.setNetwork(false)
  const offline = open(owner, boardId, { ...flag, local, connectivity: new ManualConnectivity(false) })
  const loaded = await offline.session.load()
  offline.session.saveLocal(
    scene([...loaded.scene.elements.filter((e) => e.id !== 'b'), el('b', 2, 1, { isDeleted: true }), el('c', 1, 1)]),
  )
  offline.session.saveLocal(scene([...viewOf(offline.session).filter((e) => e.id !== 'c'), el('c', 2, 1, { x: 5 })]))
  await waitFor(() => offline.session.status$.get().kind === 'offline', 5000, 'offline pending')
  await offline.session.flush()
  offline.session.dispose()
  await owner.setNetwork(true)

  const reopened = open(owner, boardId, { ...flag, local })
  await reopened.session.load()
  await waitFor(() => settled(reopened.session), 15000, 'offline edits synced')
  const deltas = await owner.cloud.listDeltas(boardId)
  assert.equal(deltas.length, 1, 'one delta for the whole offline session')
  const [delta] = await decodeDeltas(deltas)
  assert.deepEqual(
    delta.body.elements.map((e) => `${e.id}:${e.version}:${Boolean(e.isDeleted)}`).sort(byCodeUnit),
    ['b:2:true', 'c:2:false'],
  )
  assert.equal((await owner.cloud.readHead(boardId, 'server')).revision, 1)
})
