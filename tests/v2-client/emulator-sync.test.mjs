// Emulator integration: v2 scenes and history with two simulated clients (Firebase JS SDK in Node).
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { decodeSceneObject, sceneObjectPath } from '../../apps/whiteboard/src/features/board-core/format.ts'
import { ManualConnectivity } from '../../apps/whiteboard/src/features/board-core/runtime.ts'
import { MemoryKeyValueBackend } from '../../apps/whiteboard/src/features/board-core/local-scene-store.ts'
import {
  adminSetDoc,
  client,
  closeAdmin,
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
