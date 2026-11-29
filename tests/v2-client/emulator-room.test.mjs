// Emulator integration: v2 live room (RTDB) with simulated clients.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { mergeElements } from '../../apps/whiteboard/src/features/board-core/merge.ts'
import { serializeElement } from '../../apps/whiteboard/src/features/board-core/room-transport.ts'
import {
  adminGetRtdb,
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
})

after(async () => {
  for (const s of opened) s.dispose()
  await owner?.close()
  await guest?.close()
  await closeAdmin()
})

const record = (element, uid) => ({
  version: element.version,
  versionNonce: element.versionNonce,
  data: serializeElement(element),
  updatedBy: uid,
  updatedAt: Date.now(),
})

void test('lazy collaboration: a solo board opens no element or presence listeners (B56)', async () => {
  const boardId = newBoardId()
  const projectId = newProjectId()
  await seedBoard({ ownerId: owner.uid, boardId, projectId, share: 'editor' })
  const a = open(owner, boardId, { projectId, ownerId: owner.uid, room: true })
  await a.session.load()
  await waitFor(async () => (await adminGetRtdb(`rooms/${boardId}/sessions`)) !== null, 8000, 'session published')
  assert.deepEqual(a.transport.activeListeners(), { sessions: 1, connected: 1, elements: 0, presence: 0 })
  a.session.saveLocal(scene([el('solo', 1, 1)]))
  a.session.room.setCursor({ x: 5, y: 5 })
  await waitFor(() => settled(a.session), 8000, 'solo save')
  assert.equal(await adminGetRtdb(`rooms/${boardId}/elements`), null, 'no element records while solo')
  assert.equal(await adminGetRtdb(`rooms/${boardId}/presence`), null, 'no presence while solo')

  let bScene = []
  const b = open(guest, boardId, {
    projectId,
    ownerId: owner.uid,
    role: 'editor',
    room: true,
    getRenderedElements: () => bScene,
  })
  b.session.remote$.subscribe((update) => {
    if (update) bScene = mergeElements(bScene, [...update.elements])
  })
  bScene = [...(await b.session.load()).scene.elements]
  await waitFor(
    () => a.session.room.mode$.get() === 'collab' && b.session.room.mode$.get() === 'collab',
    8000,
    'collab mode',
  )
  assert.equal(a.transport.activeListeners().elements, 1)
  assert.equal(a.transport.activeListeners().presence, 1)

  // Live edit A → B, applied as a room update; B does not re-save it (B34).
  a.session.saveLocal(scene([el('solo', 2, 1, { x: 77, text: 'ü 😀' })]))
  await waitFor(() => bScene.find((e) => e.id === 'solo')?.x === 77, 8000, 'live edit at B')
  assert.equal(bScene.find((e) => e.id === 'solo').text, 'ü 😀', 'Unicode survives the wire (B33)')
  assert.equal(b.session.saveLocal(scene(bScene)).accepted, false)
  await waitFor(() => settled(a.session), 8000, 'A persisted')
  const head = await owner.cloud.readHead(boardId, 'server')
  assert.equal(head.updatedBy, owner.uid, 'the author persisted, not the receiver')

  // Presence: B sees A's cursor once, never itself (B48).
  a.session.room.setCursor({ x: 9, y: 9 })
  await waitFor(() => b.session.room.peers$.get().some((p) => p.cursor?.x === 9), 8000, 'cursor at B')
  assert.equal(b.session.room.peers$.get().length, 1)
  assert.ok(!a.session.room.peers$.get().some((p) => p.uid === owner.uid && p.name === 'owner'))

  // B leaves → A back to solo, listeners torn down.
  b.session.dispose()
  await waitFor(() => a.session.room.mode$.get() === 'solo', 8000, 'solo again')
  assert.deepEqual(a.transport.activeListeners(), { sessions: 1, connected: 1, elements: 0, presence: 0 })
})

void test('room LWW: out-of-order and concurrent writes leave the winner; cold null is not an abort (B22, B42)', async () => {
  const boardId = newBoardId()
  const projectId = newProjectId()
  await seedBoard({ ownerId: owner.uid, boardId, projectId, share: 'editor' })
  const ta = owner.createRoom(boardId)
  const tb = guest.createRoom(boardId)
  const v3 = el('e', 3, 50, { x: 3 })
  const v2 = el('e', 2, 1, { x: 2 })
  // Out of order: newer first, older second → older rejected.
  assert.equal(await ta.writeElement('e', record(v3, owner.uid)), true)
  assert.equal(await tb.writeElement('e', record(v2, guest.uid)), false)
  // Tie on version: lower nonce wins regardless of arrival order.
  assert.equal(await tb.writeElement('e', record(el('e', 3, 10, { x: 31 }), guest.uid)), true)
  assert.equal(await ta.writeElement('e', record(el('e', 3, 40, { x: 34 }), owner.uid)), false)
  // A brand-new client (cold cache: first transaction read is null) must still compare with the server.
  const cold = await client('cold')
  try {
    const tc = cold.createRoom(boardId)
    assert.equal(
      await tc.writeElement('e', record(el('e', 1, 1), cold.uid)),
      false,
      'cold null did not overwrite a newer record',
    )
    assert.equal(await tc.writeElement('e', record(el('e', 9, 1, { x: 9 }), cold.uid)), true)
  } finally {
    await cold.close()
  }
  // Concurrent random writes converge to the max (version, lowest nonce).
  const writes = []
  for (let i = 0; i < 20; i++) {
    const element = el('c', 10 + (i % 5), 100 - i)
    writes.push((i % 2 ? ta : tb).writeElement('c', record(element, i % 2 ? owner.uid : guest.uid)))
  }
  await Promise.all(writes)
  const stored = await adminGetRtdb(`rooms/${boardId}/elements`)
  assert.equal(stored.e.version, 9)
  assert.equal(stored.c.version, 14)
  assert.equal(
    stored.c.versionNonce,
    Math.min(
      ...Array.from({ length: 20 }, (_, i) => i)
        .filter((i) => 10 + (i % 5) === 14)
        .map((i) => 100 - i),
    ),
  )
  // Version-checked cleanup never removes a record newer than the head (B21).
  assert.equal(await ta.removeElementIfPersisted('e', { version: 5, versionNonce: 1 }), false)
  assert.ok((await adminGetRtdb(`rooms/${boardId}/elements/e`)) !== null)
  assert.equal(await ta.removeElementIfPersisted('e', { version: 9, versionNonce: 1 }), true)
  assert.equal(await adminGetRtdb(`rooms/${boardId}/elements/e`), null)
})

void test('a peer persists live edits when the author vanished; deletions are bumped and persisted (B21, B36, B37)', async () => {
  const boardId = newBoardId()
  const projectId = newProjectId()
  await seedBoard({ ownerId: owner.uid, boardId, projectId, share: 'editor' })
  const a = open(owner, boardId, { projectId, ownerId: owner.uid, room: true })
  await a.session.load()
  // The "author" writes a live record and leaves without saving.
  const author = guest.createRoom(boardId)
  await author.joinSession({ uid: guest.uid, joinedAt: Date.now() })
  await waitFor(() => a.session.room.mode$.get() === 'collab', 8000, 'collab with author')
  assert.equal(await author.writeElement('ghost', record(el('ghost', 1, 1), guest.uid)), true)
  await waitFor(
    () => a.remotes.some((u) => u.source === 'room' && u.elements.some((e) => e.id === 'ghost')),
    8000,
    'A received ghost',
  )
  await author.leaveSession()
  await waitFor(
    async () => {
      const head = await owner.cloud.readHead(boardId, 'server')
      return head && head.updatedBy === owner.uid
    },
    10000,
    'peer fallback save',
  )
  await waitFor(
    async () => (await adminGetRtdb(`rooms/${boardId}/elements/ghost`)) === null,
    8000,
    'room record cleaned after persist',
  )

  // A deletion that kept its version (undo-style) is bumped so it wins everywhere.
  const res = a.session.saveLocal(scene([el('ghost', 1, 1, { isDeleted: true })]))
  assert.equal(res.bumped.length, 1)
  assert.equal(res.bumped[0].version, 2)
  await waitFor(() => settled(a.session), 8000, 'deletion persisted')
  const headAfter = await owner.cloud.readHead(boardId, 'server')
  assert.ok(headAfter.revision >= 2)
})
