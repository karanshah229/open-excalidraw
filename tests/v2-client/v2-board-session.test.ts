// Unit tests: v2 BoardSession status machine, guards, history, lazy room (in-memory fakes).
import assert from 'node:assert/strict'
import test from 'node:test'
import type {
  BoardScene,
  BoardSession,
  RemoteSceneUpdate,
  SyncStatus,
} from '../../apps/whiteboard/src/features/board-core/board-session'
import { MemoryKeyValueBackend } from '../../apps/whiteboard/src/features/board-core/local-scene-store'
import { ManualConnectivity } from '../../apps/whiteboard/src/features/board-core/runtime'
import { readHeadScene } from '../../apps/whiteboard/src/features/board-core/scene-reader-core'
import {
  MAX_SEED_ELEMENTS,
  createV2BoardSession,
  type V2BoardSessionOptions,
} from '../../apps/whiteboard/src/features/board-core/v2-board-session'
import type { LocalSceneRecord } from '../../apps/whiteboard/src/features/board-core/local-scene-store'
import { mergeElements } from '../../apps/whiteboard/src/features/board-core/merge'
import {
  FakeRoomServer,
  FakeRoomTransport,
  MemoryCloudBackend,
  el,
  manualActivity,
  sleep,
  waitFor,
  type El,
} from './fakes'

/** The default sort order (UTF-16 code units), written out. */
const byCodeUnit = (a: string, b: string): number => Number(a > b) - Number(a < b)

const fast = { debounceMs: 20, conflictBaseMs: 1, retryBaseMs: 20, retryMaxMs: 60 }
/** Delta writes off: for tests of history versions, which only head moves keep. */
const fullWrites = { ...fast, deltaSaves: false }
let n = 0
const newBoard = () => `sboard-${++n}`

function make(overrides: Partial<V2BoardSessionOptions<El>> & { boardId: string }) {
  const remotes: RemoteSceneUpdate<El>[] = []
  const statuses: SyncStatus['kind'][] = []
  const session = createV2BoardSession<El>({
    mode: 'cloud',
    role: 'owner',
    identity: { uid: 'user-a', name: 'A', color: '#f00' },
    ownerUid: 'user-a',
    local: new MemoryKeyValueBackend(),
    connectivity: new ManualConnectivity(true),
    activity: manualActivity(),
    cloudOptions: fast,
    peerFallbackMs: 60,
    peerJitterMs: 20,
    ...overrides,
  })
  session.remote$.subscribe((update) => update && remotes.push(update))
  session.status$.subscribe((status) => statuses.push(status.kind))
  return { session, remotes, statuses }
}

const scene = (elements: El[], appState: Record<string, unknown> = {}): BoardScene<El> => ({
  elements,
  appState,
  files: {},
})
const idle = (session: BoardSession<El>) =>
  ['synced', 'local-only'].includes(session.status$.get().kind) && !session.status$.get().pending
/** The persisted scene's elements: the head's object merged with the pending deltas. */
async function headElements(backend: MemoryCloudBackend, boardId: string) {
  return (await readHeadScene<El>(backend, boardId))!.scene.elements
}
/** Saves that reached the cloud: head commits and delta documents. */
const cloudSaves = (backend: MemoryCloudBackend) => backend.calls.commit + backend.calls.createDelta

void test('status machine: loading → synced → saved-locally/saving → synced; open writes nothing (B02, B13)', async () => {
  const cloud = new MemoryCloudBackend()
  const boardId = newBoard()
  const { session, statuses } = make({ boardId, cloud })
  assert.equal(session.status$.get().kind, 'loading')
  const loaded = await session.load()
  assert.equal(loaded.source, 'empty')
  assert.equal(session.status$.get().kind, 'synced')
  await sleep(50)
  assert.equal(cloud.calls.commit, 0)
  const result = session.saveLocal(scene([el('a', 1, 1)]))
  assert.equal(result.accepted, true)
  assert.equal(session.status$.get().pending, true)
  await waitFor(() => idle(session) && cloud.heads.has(boardId))
  assert.ok(statuses.includes('saving'))
  assert.equal(statuses.at(-1), 'synced')
  session.dispose()
})

void test('echoed remote applies and metadata-only changes never save (B34, B35); undo to committed clears pending (B66)', async () => {
  const cloud = new MemoryCloudBackend()
  const boardId = newBoard()
  const writer = make({ boardId, cloud })
  const reader = make({ boardId, cloud })
  await writer.session.load()
  await reader.session.load()
  writer.session.saveLocal(scene([el('a', 1, 1)]))
  await waitFor(() => reader.remotes.some((u) => u.source === 'head'), 3000, 'reader got head')
  const update = reader.remotes.at(-1)!
  // Editor applies with captureUpdate NEVER and echoes onChange → saveLocal: ignored.
  const echoed = reader.session.saveLocal(scene(mergeElements([], [...update.elements])))
  assert.equal(echoed.accepted, false)
  await sleep(60)
  assert.equal(cloud.heads.get(boardId)!.revision, 1, 'no re-save by the receiver')

  // Edit then undo back to the committed content: pending cleared without a save.
  const commits = cloud.calls.commit
  writer.session.saveLocal(scene([el('a', 2, 7, { x: 99 })]))
  assert.equal(writer.session.status$.get().pending, true)
  writer.session.saveLocal(scene([el('a', 3, 8)])) // same content as revision 1, newer version
  await sleep(80)
  assert.equal(writer.session.status$.get().pending, false)
  assert.equal(cloud.calls.commit, commits, 'nothing saved')
  writer.session.dispose()
  reader.session.dispose()
})

void test('offline edit survives reload and syncs on reconnect; not-downloaded boards are read-only (B10, B68)', async () => {
  const cloud = new MemoryCloudBackend()
  const boardId = newBoard()
  const local = new MemoryKeyValueBackend()
  const first = make({ boardId, cloud, local })
  await first.session.load()
  first.session.saveLocal(scene([el('a', 1, 1)]))
  await waitFor(() => idle(first.session))
  first.session.dispose()

  // Offline open with a downloaded local copy: editable, pending.
  cloud.offline = true
  const connectivity = new ManualConnectivity(false)
  const offline = make({ boardId, cloud, local, connectivity })
  const loaded = await offline.session.load()
  assert.equal(loaded.readOnly, null)
  assert.equal(loaded.scene.elements.length, 1)
  assert.equal(offline.session.saveLocal(scene([el('a', 1, 1), el('b', 1, 1)])).accepted, true)
  await sleep(40)
  assert.equal(offline.session.status$.get().kind, 'offline')
  assert.equal(offline.session.status$.get().pending, true)
  offline.session.dispose() // "reload"

  // Reload while back online: pending merged and saved.
  cloud.offline = false
  const online = make({ boardId, cloud, local })
  await online.session.load()
  await waitFor(() => idle(online.session), 3000, 'pending synced')
  // The persisted scene (head object plus pending deltas) holds the offline edit.
  assert.deepEqual((await readHeadScene<El>(cloud, boardId))!.scene.elements.map((e) => e.id).sort(byCodeUnit), ['a', 'b'])
  online.session.dispose()

  // A device that never downloaded the scene cannot edit offline.
  cloud.offline = true
  const fresh = make({
    boardId,
    cloud,
    local: new MemoryKeyValueBackend(),
    connectivity: new ManualConnectivity(false),
  })
  const freshLoaded = await fresh.session.load()
  assert.equal(freshLoaded.readOnly, 'not-downloaded')
  assert.equal(fresh.session.saveLocal(scene([])).accepted, false)
  fresh.session.dispose()
})

void test('reconnect re-reads the head before accepting edits and clears undo (B18, B60, B62)', async () => {
  const cloud = new MemoryCloudBackend()
  const boardId = newBoard()
  const connectivity = new ManualConnectivity(true)
  const { session } = make({ boardId, cloud, connectivity })
  await session.load()
  const reads = cloud.calls.readHead
  connectivity.set(false)
  assert.equal(session.undoReset$.get(), 1)
  connectivity.set(true)
  assert.equal(session.status$.get().readOnly, 'reconnecting')
  assert.equal(session.saveLocal(scene([el('x', 1, 1)])).accepted, false, 'no edits until the head is re-read')
  await waitFor(() => session.status$.get().readOnly === null)
  assert.ok(cloud.calls.readHead > reads)
  session.dispose()
})

void test('viewers never write or persist; restore/checkpoint refused (B28, B59)', async () => {
  const cloud = new MemoryCloudBackend()
  const boardId = newBoard()
  // Full writes: restoring revision 1 needs its version, which only a head move keeps.
  const owner = make({ boardId, cloud, cloudOptions: fullWrites })
  await owner.session.load()
  owner.session.saveLocal(scene([el('a', 1, 1)]))
  await waitFor(() => idle(owner.session))
  const viewer = make({ boardId, cloud, role: 'viewer' })
  const loaded = await viewer.session.load()
  assert.equal(loaded.readOnly, 'viewer')
  assert.equal(viewer.session.saveLocal(scene([el('a', 9, 9)])).accepted, false)
  await assert.rejects(viewer.session.history.checkpoint('x'), /Viewers/)
  owner.session.saveLocal(scene([el('a', 2, 1, { x: 3 })]))
  await waitFor(() => cloud.heads.get(boardId)!.revision === 2)
  await assert.rejects(viewer.session.history.restore('1'), /Viewers/)
  assert.equal(cloud.heads.get(boardId)!.revision, 2)
  owner.session.dispose()
  viewer.session.dispose()
})

void test('history: list/preview never write; restore is an LWW edit with reason restore and clearUndo (B26, ADR §2.2)', async () => {
  const cloud = new MemoryCloudBackend()
  const boardId = newBoard()
  const a = make({ boardId, cloud, cloudOptions: fullWrites })
  const b = make({ boardId, cloud, cloudOptions: fullWrites })
  await a.session.load()
  a.session.saveLocal(scene([el('a', 1, 1, { x: 1 })]))
  await waitFor(() => idle(a.session) && cloud.heads.get(boardId)?.revision === 1)
  a.session.saveLocal(scene([el('a', 2, 1, { x: 2 }), el('b', 1, 1)]))
  await waitFor(() => idle(a.session) && cloud.heads.get(boardId)?.revision === 2)
  await b.session.load()

  const page = await a.session.history.list({ limit: 10 })
  assert.deepEqual(
    page.items.map((i) => i.revision),
    [1],
  )
  const preview = await a.session.history.load('1')
  assert.equal(preview.elements[0].x, 1)
  assert.equal(cloud.heads.get(boardId)!.revision, 2, 'list and preview wrote nothing')

  // b edits concurrently (new element) while a restores revision 1.
  b.session.saveLocal(scene([el('a', 2, 1, { x: 2 }), el('b', 1, 1), el('c-by-b', 1, 1)]))
  const result = await a.session.history.restore('1')
  assert.equal(result.clearUndo, true)
  assert.equal(result.scene.elements.find((e) => e.id === 'a')!.x, 1)
  assert.equal(result.scene.elements.find((e) => e.id === 'b')!.isDeleted, true)
  await result.saved
  await waitFor(() => idle(a.session) && idle(b.session), 3000, 'both idle')
  const final = await headElements(cloud, boardId)
  const byId = new Map(final.map((e) => [e.id, e]))
  assert.equal(byId.get('a')!.x, 1)
  assert.equal(byId.get('b')!.isDeleted, true)
  assert.ok(byId.get('c-by-b') && !byId.get('c-by-b')!.isDeleted, 'concurrent edit merged, not discarded')
  assert.ok(['restore', 'edit'].includes(cloud.heads.get(boardId)!.reason))
  assert.ok(
    [...cloud.versions.get(boardId)!].some((v) => v.reason === 'restore'),
    'pre-restore object kept as a version',
  )
  a.session.dispose()
  b.session.dispose()
})

void test('local-only boards: no cloud, local checkpoints, restore', async () => {
  const boardId = newBoard()
  const local = new MemoryKeyValueBackend()
  const { session } = make({ boardId, mode: 'local-only', local, cloud: undefined })
  await session.load()
  assert.equal(session.status$.get().kind, 'local-only')
  session.saveLocal(scene([el('a', 1, 1)]))
  assert.equal(session.status$.get().pending, true, 'a device write in flight is pending (leave guard)')
  await session.flush()
  await waitFor(() => session.status$.get().pending === false, 2000, 'local write settles')
  await session.history.checkpoint('first')
  session.saveLocal(scene([el('a', 2, 1, { x: 5 })]))
  await session.flush()
  const page = await session.history.list()
  assert.equal(page.items[0].label, 'first')
  const restored = await session.history.restore(page.items[0].id)
  await restored.saved
  assert.equal(restored.scene.elements[0].x, 0)
  assert.equal(session.status$.get().pending, false, 'local saves never warn')
  session.dispose()
  const reopened = make({ boardId, mode: 'local-only', local, cloud: undefined })
  const loaded = await reopened.session.load()
  assert.equal(loaded.scene.elements[0].x, 0)
  reopened.session.dispose()
})

void test('lazy room: solo listens to sessions only; collab streams elements, presence and bumps deletions (B36, B41, B48, B56)', async () => {
  const cloud = new MemoryCloudBackend()
  const server = new FakeRoomServer()
  const boardId = newBoard()
  const ta = new FakeRoomTransport(server, 'user-a')
  const a = make({ boardId, cloud, room: ta })
  await a.session.load()
  await sleep(20)
  assert.deepEqual(ta.activeListeners(), { sessions: 1, elements: 0, presence: 0, connected: 1 })
  assert.equal(a.session.room.mode$.get(), 'solo')
  a.session.saveLocal(scene([el('shape', 1, 1)]))
  a.session.room.setCursor({ x: 1, y: 1 })
  await sleep(40)
  assert.equal(ta.writes.length, 0, 'solo boards stream no element records')
  assert.equal(ta.presenceWrites.length, 0, 'solo boards stream no presence')

  const tb = new FakeRoomTransport(server, 'user-b')
  let bScene: El[] = []
  const b = make({
    boardId,
    cloud,
    room: tb,
    identity: { uid: 'user-b', name: 'B', color: '#0f0' },
    ownerUid: 'user-b',
    getRenderedElements: () => bScene,
  })
  b.session.remote$.subscribe((u) => {
    if (u) bScene = mergeElements(bScene, [...u.elements])
  })
  bScene = [...(await b.session.load()).scene.elements]
  await waitFor(() => a.session.room.mode$.get() === 'collab' && b.session.room.mode$.get() === 'collab')
  await waitFor(() => b.session.room.peers$.get().length === 1)
  assert.equal(b.session.room.peers$.get()[0].name, 'A')
  assert.ok(!b.session.room.peers$.get().some((p) => p.sessionId === tb.sessionId), 'own session excluded')

  // Live edit from A reaches B as a room update.
  const savesBefore = cloudSaves(cloud)
  a.session.saveLocal(scene([el('shape', 2, 1, { x: 40 })]))
  await waitFor(() => bScene.find((e) => e.id === 'shape')?.x === 40, 3000, 'live edit at B')
  assert.ok(b.remotes.some((u) => u.source === 'room'))
  assert.equal(b.session.saveLocal(scene(bScene)).accepted, false, 'echo of a remote apply is not an edit')

  // B deletes with a version that does not beat the known copy (undo-style): bumped.
  const res = b.session.saveLocal(scene([el('shape', 2, 1, { x: 40, isDeleted: true })]))
  assert.equal(res.bumped.length, 1)
  assert.equal(res.bumped[0].version, 3)
  await waitFor(() => server.elements.get('shape')?.version === 3, 3000, 'bumped deletion in room')
  await waitFor(() => idle(a.session) && idle(b.session), 4000, 'both persisted')
  assert.ok(cloudSaves(cloud) > savesBefore)
  const persisted = (await headElements(cloud, boardId)).find((e) => e.id === 'shape')!
  assert.equal(persisted.version, 3, 'broadcast version = persisted version (B37)')
  assert.equal(persisted.isDeleted, true)

  // Back to solo: listeners torn down.
  b.session.dispose()
  await waitFor(() => a.session.room.mode$.get() === 'solo')
  assert.deepEqual(
    { elements: ta.activeListeners().elements, presence: ta.activeListeners().presence },
    { elements: 0, presence: 0 },
  )
  a.session.dispose()
})

void test('peer fallback persists live edits when the author vanished; viewers never persist (B21, B59)', async () => {
  const cloud = new MemoryCloudBackend()
  const server = new FakeRoomServer()
  const boardId = newBoard()
  const owner = make({ boardId, cloud, room: new FakeRoomTransport(server, 'user-a') })
  await owner.session.load()
  const viewerTransport = new FakeRoomTransport(server, 'user-v')
  const viewer = make({ boardId, cloud, room: viewerTransport, role: 'viewer', ownerUid: 'user-v' })
  await viewer.session.load()
  const author = new FakeRoomTransport(server, 'user-c')
  await author.joinSession({ uid: 'user-c', joinedAt: 0 })
  await waitFor(() => owner.session.room.mode$.get() === 'collab')
  // The author writes a live record and disappears before saving.
  const element = el('ghost', 1, 1)
  await author.writeElement('ghost', {
    version: 1,
    versionNonce: 1,
    data: JSON.stringify(element),
    updatedBy: 'user-c',
    updatedAt: 0,
  })
  await author.leaveSession()
  await waitFor(() => cloud.heads.has(boardId), 3000, 'peer fallback save')
  assert.ok((await headElements(cloud, boardId)).some((e) => e.id === 'ghost'))
  assert.equal(cloud.heads.get(boardId)!.updatedBy, 'user-a')
  await waitFor(() => !server.elements.has('ghost'), 3000, 'room record cleaned after persist')
  owner.session.dispose()
  viewer.session.dispose()

  // A later opener recovers records newer than the head left in an abandoned room (B21).
  const server2 = new FakeRoomServer()
  const leftover = new FakeRoomTransport(server2, 'user-c')
  await leftover.writeElement('left', {
    version: 1,
    versionNonce: 1,
    data: JSON.stringify(el('left', 1, 1)),
    updatedBy: 'c',
    updatedAt: 0,
  })
  const opener = make({ boardId, cloud, room: new FakeRoomTransport(server2, 'user-a') })
  const loaded = await opener.session.load()
  await waitFor(
    () => (cloud.heads.get(boardId)?.revision ?? 0) >= 2 || (cloud.deltas.get(boardId)?.size ?? 0) > 0,
    3000,
    'recovered and saved',
  )
  assert.ok((await headElements(cloud, boardId)).some((e) => e.id === 'left'), 'the recovered record is persisted')
  assert.ok(
    loaded.scene.elements.some((e) => e.id === 'left') ||
      opener.remotes.some((u) => u.elements.some((e) => e.id === 'left')),
  )
  opener.session.dispose()
})

void test('presence: throttled cursor, cleared on blur and after idle (B47)', async () => {
  const cloud = new MemoryCloudBackend()
  const server = new FakeRoomServer()
  const boardId = newBoard()
  const activity = manualActivity()
  const ta = new FakeRoomTransport(server, 'user-a')
  const a = make({ boardId, cloud, room: ta, activity })
  const b = make({ boardId, cloud, room: new FakeRoomTransport(server, 'user-b') })
  await a.session.load()
  await b.session.load()
  await waitFor(() => a.session.room.mode$.get() === 'collab')
  const before = ta.presenceWrites.length
  for (let i = 0; i < 20; i++) a.session.room.setCursor({ x: i, y: i })
  await sleep(80)
  const writes = ta.presenceWrites.length - before
  assert.ok(writes >= 1 && writes <= 3, `throttled presence writes: ${writes}`)
  assert.deepEqual(ta.presenceWrites.at(-1)!.cursor, { x: 19, y: 19 })
  activity.emit('inactive')
  await waitFor(() => ta.presenceWrites.at(-1)!.cursor === null, 1000, 'cursor cleared on blur')
  a.session.dispose()
  b.session.dispose()
})

void test('in-place element mutation (Excalidraw mutateElement mid-gesture) is still saved and broadcast', async () => {
  // Regression: the session stored the editor's own element objects as its persisted base.
  // Excalidraw then mutated the drawn element in place on pointer-up (v3 → v4), so the base
  // silently became v4 too: nothing looked dirty, the final frame was never saved or broadcast,
  // and peers stayed on the half-drawn shape.
  const cloud = new MemoryCloudBackend()
  const server = new FakeRoomServer()
  const boardId = newBoard()
  const a = make({ boardId, cloud, room: new FakeRoomTransport(server, 'user-a') })
  let bScene: El[] = []
  const b = make({
    boardId,
    cloud,
    room: new FakeRoomTransport(server, 'user-b'),
    identity: { uid: 'user-b', name: 'B', color: '#0f0' },
    ownerUid: 'user-b',
    getRenderedElements: () => bScene,
  })
  b.session.remote$.subscribe((u) => {
    if (u) bScene = mergeElements(bScene, [...u.elements])
  })
  await a.session.load()
  bScene = [...(await b.session.load()).scene.elements]
  await waitFor(() => a.session.room.mode$.get() === 'collab' && b.session.room.mode$.get() === 'collab')

  // Mid-gesture frame, saved and committed.
  const drawn = el('ellipse', 3, 30, { width: 90 }) as El & { version: number; versionNonce: number; width: number }
  a.session.saveLocal(scene([drawn]))
  await waitFor(() => idle(a.session) && cloud.heads.has(boardId))
  assert.equal((await headElements(cloud, boardId))[0].version, 3)

  // Pointer-up: the same object is mutated in place, then onChange fires with it again.
  Object.assign(drawn, { version: 4, versionNonce: 40, width: 179, updated: Date.now() + 1 })
  const result = a.session.saveLocal(scene([drawn]))
  assert.equal(result.accepted, true, 'the mutated element is a change')
  await waitFor(() => bScene.find((e) => e.id === 'ellipse')?.version === 4, 3000, 'final frame reaches B')
  await waitFor(() => idle(a.session), 3000, 'author saves the final frame')
  const saved = (await headElements(cloud, boardId))[0] as El & { width: number }
  assert.equal(saved.version, 4)
  assert.equal(saved.width, 179)

  // Copies handed to the editor never alias session state either.
  const update = [...b.remotes].reverse().find((u) => u.elements.some((e) => e.id === 'ellipse'))!
  Object.assign(
    update.elements.find((e) => e.id === 'ellipse')!,
    { width: 1 },
  )
  const bView = (b.session as unknown as { view: { scene: BoardScene<El> } }).view.scene
  assert.equal((bView.elements.find((e) => e.id === 'ellipse') as El & { width: number }).width, 179)
  a.session.dispose()
  b.session.dispose()
})

void test('room session canEdit follows the role and is re-published on a live role change (#13, B72)', async () => {
  const cloud = new MemoryCloudBackend()
  const server = new FakeRoomServer()
  const boardId = newBoard()
  const owner = make({ boardId, cloud, room: new FakeRoomTransport(server, 'user-a') })
  await owner.session.load()
  const viewerTransport = new FakeRoomTransport(server, 'user-v')
  const viewer = make({ boardId, cloud, room: viewerTransport, role: 'viewer', ownerUid: 'user-v' })
  await viewer.session.load()
  await waitFor(() => server.sessions.size === 2)
  await waitFor(() => server.sessions.get(viewerTransport.sessionId)?.canEdit === false)
  assert.equal([...server.sessions.values()].filter((record) => record.canEdit === true).length, 1)
  viewer.session.setRole('editor')
  await waitFor(() => server.sessions.get(viewerTransport.sessionId)?.canEdit === true)
  viewer.session.setRole('viewer')
  await waitFor(() => server.sessions.get(viewerTransport.sessionId)?.canEdit === false)
  owner.session.dispose()
  viewer.session.dispose()
})

// ---- A session without a downloaded base (dev stress 2026-11-27, finding 2; B10) ----

/** A board this device opened and saved before: its local copy is marked downloaded. */
async function boardOnDevice(cloud: MemoryCloudBackend, local: MemoryKeyValueBackend, count: number) {
  const boardId = newBoard()
  const first = make({ boardId, cloud, local })
  await first.session.load()
  first.session.saveLocal(scene(Array.from({ length: count }, (_, i) => el(`e${i}`, 1, 1))))
  await waitFor(() => idle(first.session) && cloud.heads.has(boardId), 3000, 'saved')
  await first.session.flush()
  first.session.dispose()
  return boardId
}

void test('online, a failed scene download leaves the board not loaded: not synced, not editable, no room, no seeding', async () => {
  const cloud = new MemoryCloudBackend()
  const server = new FakeRoomServer()
  const local = new MemoryKeyValueBackend()
  const boardId = await boardOnDevice(cloud, local, 30)
  const stored = await local.get<LocalSceneRecord<El>>('scenes', `user-a:${boardId}`)

  cloud.failObjectGets = true // Storage unreachable; Firestore (the head) still answers
  const tb = new FakeRoomTransport(server, 'user-a')
  const b = make({ boardId, cloud, local, room: tb })
  await assert.rejects(b.session.load(), (error: Error) => error.name === 'BoardLoadError')
  assert.equal(b.session.status$.get().kind, 'error', 'a load error, never synced')
  assert.equal(b.session.status$.get().readOnly, 'not-downloaded')
  assert.equal(b.session.saveLocal(scene([el('new', 1, 1)])).accepted, false, 'nothing is accepted')
  // A peer arrives: the failed session never joined the room and writes nothing to it.
  await new FakeRoomTransport(server, 'user-b').joinSession({ uid: 'user-b', joinedAt: 1, canEdit: true })
  await sleep(40)
  assert.equal(server.sessions.has(tb.sessionId), false, 'not in the room')
  assert.equal(tb.writes.length, 0, 'no seeding')
  assert.equal(cloud.calls.commit, 1, 'nothing saved')
  assert.deepEqual(await local.get('scenes', `user-a:${boardId}`), stored, 'local copy kept untouched')
  b.session.dispose()
})

void test('opened offline, then online with the download still failing: never synced; the room waits for the head', async () => {
  const cloud = new MemoryCloudBackend()
  const server = new FakeRoomServer()
  const local = new MemoryKeyValueBackend()
  const boardId = await boardOnDevice(cloud, local, 5)

  cloud.offline = true
  const connectivity = new ManualConnectivity(false)
  const tb = new FakeRoomTransport(server, 'user-a')
  const s = make({ boardId, cloud, local, room: tb, connectivity })
  const loaded = await s.session.load()
  assert.equal(loaded.readOnly, null, 'a downloaded copy stays editable offline (B09, B12)')
  assert.equal(s.session.saveLocal(scene([...loaded.scene.elements, el('offline', 1, 1)])).accepted, true)
  assert.equal(s.session.status$.get().kind, 'offline')
  await sleep(30)
  assert.equal(server.sessions.has(tb.sessionId), false, 'no room before the head is downloaded')

  cloud.offline = false
  cloud.failObjectGets = true
  connectivity.set(true)
  await waitFor(() => s.session.status$.get().kind === 'error', 3000, 'not-loaded status')
  await sleep(100)
  assert.notEqual(s.session.status$.get().kind, 'synced')
  assert.equal(s.session.status$.get().pending, true)
  assert.equal(server.sessions.has(tb.sessionId), false, 'still no room')
  assert.equal(cloud.calls.commit, 1, 'never saved without a base (B10)')
  assert.equal(cloud.calls.createDelta, 0, 'no delta without a base either (B10)')

  cloud.failObjectGets = false // the retry downloads the head: room, save, synced
  await waitFor(() => server.sessions.has(tb.sessionId) && idle(s.session), 6000, 'recovered')
  assert.ok(
    (await headElements(cloud, boardId)).some((e) => e.id === 'offline'),
    'offline edit saved',
  )
  s.session.dispose()
})

void test('entering collaboration seeds only unsaved elements, and at most MAX_SEED_ELEMENTS of them', async () => {
  async function seedsFor(unsaved: number) {
    const cloud = new MemoryCloudBackend()
    const server = new FakeRoomServer()
    const boardId = newBoard()
    const ta = new FakeRoomTransport(server, 'user-a')
    const a = make({ boardId, cloud, room: ta })
    await a.session.load()
    a.session.saveLocal(scene([el('saved', 1, 1)]))
    await waitFor(() => idle(a.session) && cloud.heads.has(boardId), 3000, 'saved')
    let release!: () => void
    // Keep the new edits unsaved, as a full write or as a delta.
    cloud.commitGate = cloud.deltaGate = new Promise((resolve) => (release = resolve))
    const fresh = Array.from({ length: unsaved }, (_, i) => el(`n${i}`, 1, 1))
    a.session.saveLocal(scene([el('saved', 1, 1), ...fresh]))
    await new FakeRoomTransport(server, 'user-b').joinSession({ uid: 'user-b', joinedAt: 1, canEdit: true })
    await waitFor(() => a.session.room.mode$.get() === 'collab', 3000, 'collab')
    await sleep(30)
    const seeded = ta.writes.map((write) => write.id)
    cloud.commitGate = cloud.deltaGate = null
    release()
    await waitFor(() => idle(a.session), 3000, 'flushed')
    const persisted = (await headElements(cloud, boardId)).length
    a.session.dispose()
    return { seeded, persisted }
  }
  const few = await seedsFor(3)
  assert.deepEqual(few.seeded.sort(byCodeUnit), ['n0', 'n1', 'n2'], 'unsaved elements seeded; saved ones not (B43, B57)')
  const many = await seedsFor(MAX_SEED_ELEMENTS + 1)
  assert.equal(many.seeded.length, 0, 'over the cap nothing is seeded')
  assert.equal(many.persisted, MAX_SEED_ELEMENTS + 2, 'the flush delivers them through the persisted scene')
})

// ---- Local writes (finding 4) ----

void test('local writes are coalesced while editing; the latest edit is on the device and survives a reload (B09)', async () => {
  const cloud = new MemoryCloudBackend()
  const boardId = newBoard()
  const local = new MemoryKeyValueBackend()
  let writes = 0
  const update = local.update.bind(local)
  local.update = ((store, key, fn) => {
    if (store === 'scenes') writes++
    return update(store, key, fn)
  }) as typeof local.update
  const { session } = make({
    boardId,
    cloud,
    local,
    cloudOptions: { ...fast, debounceMs: 60_000, maxWaitMs: 60_000 }, // no cloud save in this test
    localWriteOptions: { debounceMs: 30, minIntervalMs: 120 },
  })
  await session.load()
  const before = writes
  const started = Date.now()
  for (let i = 1; i <= 40; i++) {
    session.saveLocal(scene([el('s', i, i, { x: i })]))
    await sleep(5)
  }
  // At most one write per 120 ms minimum interval of the time the edits really took (Windows
  // timers stretch the 40 x 5 ms loop), plus the leading and the trailing write.
  const most = Math.ceil((Date.now() - started) / 120) + 2
  await sleep(250)
  const during = writes - before
  assert.ok(during >= 1 && during <= Math.min(most, 20), `${during} local writes for 40 edits (at most ${most})`)
  const record = await local.get<LocalSceneRecord<El>>('scenes', `user-a:${boardId}`)
  assert.equal(record!.scene.elements[0].version, 40, 'the latest edit is on the device')
  assert.equal(record!.pending, true)

  // An edit right before the session ends (reload, navigation) is written by dispose.
  session.saveLocal(scene([el('s', 41, 41, { x: 41 })]))
  session.dispose()
  await sleep(20)
  const reopened = make({ boardId, cloud, local })
  await reopened.session.load()
  await waitFor(() => idle(reopened.session) && cloud.heads.has(boardId), 3000, 'pending saved on reopen')
  assert.equal((await headElements(cloud, boardId))[0].version, 41)
  reopened.session.dispose()
})

void test('a peer live edit not yet in the head makes the receiver pending at once, not when the device write lands (B67)', async () => {
  const cloud = new MemoryCloudBackend()
  const server = new FakeRoomServer()
  const boardId = newBoard()
  const a = make({ boardId, cloud, room: new FakeRoomTransport(server, 'user-a') })
  const b = make({
    boardId,
    cloud,
    room: new FakeRoomTransport(server, 'user-b'),
    identity: { uid: 'user-b', name: 'B', color: '#0f0' },
    ownerUid: 'user-b',
    localWriteOptions: { debounceMs: 2000, minIntervalMs: 2000 }, // the device write comes late
  })
  await a.session.load()
  await b.session.load()
  await waitFor(() => a.session.room.mode$.get() === 'collab' && b.session.room.mode$.get() === 'collab')
  let release!: () => void
  cloud.commitGate = new Promise((resolve) => (release = resolve)) // A's save stays in flight
  a.session.saveLocal(scene([el('from-a', 1, 1)]))
  await waitFor(() => b.remotes.some((u) => u.source === 'room'), 3000, 'live edit at B')
  assert.equal(b.session.status$.get().pending, true, 'pending while the edit is only live')
  cloud.commitGate = null
  release()
  await waitFor(() => idle(a.session) && idle(b.session), 4000, 'persisted by the author; B clean again')
  a.session.dispose()
  b.session.dispose()
})
