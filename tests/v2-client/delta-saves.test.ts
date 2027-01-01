// Unit tests: writers save deltas (delta saves phase 3, docs/rework/delta-saves-design.md §2.2,
// §4.2-4.7) with the flag on, and the same edits as full writes with it off (in-memory backend).
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import type { BoardScene, BoardSession } from '../../apps/whiteboard/src/features/board-core/board-session'
import { CloudSceneStore } from '../../apps/whiteboard/src/features/board-core/cloud-scene-store'
import {
  LARGE_DELTA_BODY_BYTES,
  MAX_DELTA_BODY_BYTES,
  decodeSceneObject,
  fileObjectPath,
} from '../../apps/whiteboard/src/features/board-core/format'
import { MemoryKeyValueBackend } from '../../apps/whiteboard/src/features/board-core/local-scene-store'
import { ManualConnectivity } from '../../apps/whiteboard/src/features/board-core/runtime'
import { readHeadScene } from '../../apps/whiteboard/src/features/board-core/scene-reader-core'
import {
  createV2BoardSession,
  type V2BoardSessionOptions,
} from '../../apps/whiteboard/src/features/board-core/v2-board-session'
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

const fast = { debounceMs: 20, conflictBaseMs: 1, retryBaseMs: 20, retryMaxMs: 60 }
let n = 0
const newBoard = () => `wboard-${++n}`
const byCodeUnit = (a: string, b: string): number => Number(a > b) - Number(a < b)
const ids = (elements: readonly { id: string }[]) => elements.map((element) => element.id).sort(byCodeUnit)
const scene = (elements: El[], extra: Partial<BoardScene<El>> = {}): BoardScene<El> => ({
  elements,
  appState: {},
  files: {},
  ...extra,
})

/** A board whose head (revision 1) holds `elements`, written as a full write. */
async function seeded(backend: MemoryCloudBackend, elements: El[], appState: Record<string, unknown> = {}) {
  const boardId = newBoard()
  const writer = new CloudSceneStore<El>({ boardId, backend, ...fast, deltaSaves: false })
  await writer.load()
  await writer.enqueue(scene(elements, { appState }), { immediate: true })
  writer.dispose()
  return boardId
}

function store(backend: MemoryCloudBackend, boardId: string, deltaSaves = true) {
  return new CloudSceneStore<El>({ boardId, backend, ...fast, deltaSaves })
}

function open(backend: MemoryCloudBackend, boardId: string, overrides: Partial<V2BoardSessionOptions<El>> = {}) {
  const connectivity = new ManualConnectivity(true)
  const session = createV2BoardSession<El>({
    boardId,
    mode: 'cloud',
    role: 'owner',
    identity: { uid: 'user-a', name: 'A', color: '#f00' },
    ownerUid: 'user-a',
    local: new MemoryKeyValueBackend(),
    cloud: backend,
    connectivity,
    activity: manualActivity(),
    cloudOptions: { ...fast, deltaSaves: true },
    peerFallbackMs: 60,
    peerJitterMs: 20,
    ...overrides,
  })
  return { session, connectivity }
}

const view = (session: BoardSession<El>) => (session as unknown as { view: { scene: BoardScene<El> } }).view.scene
const clean = (session: BoardSession<El>) => session.status$.get().kind === 'synced' && !session.status$.get().pending
const idle = (s: CloudSceneStore<El>) => !s.hasPending && s.state$.get().phase === 'idle'
const deltaCount = (backend: MemoryCloudBackend, boardId: string) => backend.deltas.get(boardId)?.size ?? 0

void test('flag on: a small edit writes one delta; no upload and no head move', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1), el('b', 1, 1)])
  const head = backend.heads.get(boardId)!
  const puts = backend.calls.put
  const s = store(backend, boardId)
  await s.load()
  await s.enqueue(scene([el('a', 2, 1, { x: 9 }), el('b', 1, 1)]), { immediate: true })
  assert.equal(backend.calls.put, puts, 'no scene object uploaded')
  assert.equal(backend.heads.get(boardId), head, 'head untouched')
  const [delta] = await backend.clientDeltas(boardId)
  assert.deepEqual(ids(delta.body.elements), ['a'], 'only the changed element')
  assert.equal(delta.body.appState, undefined, 'appState unchanged: not carried')
  const record = backend.deltas.get(boardId)!.get(delta.id)!
  assert.equal(record.createdBy, 'user-a')
  assert.equal(record.baseRevision, 1)
  assert.match(delta.id, /^[A-Za-z0-9_-]+-1$/)
  // The persisted scene holds it: nothing is pending, and readers see it.
  assert.ok(idle(s))
  assert.equal(s.baseElements.find((element) => element.id === 'a')!.x, 9)
  assert.equal((await readHeadScene<El>(backend, boardId))!.scene.elements.find((e) => e.id === 'a')!.x, 9)
  // The same content again is a no-op.
  await s.enqueue(scene([el('a', 2, 1, { x: 9 }), el('b', 1, 1)]), { immediate: true })
  assert.equal(deltaCount(backend, boardId), 1)
  s.dispose()
})

void test('flag off: the same edit is a full write (upload + head move), no delta', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  const s = store(backend, boardId, false)
  await s.load()
  await s.enqueue(scene([el('a', 2, 1, { x: 2 })]), { immediate: true })
  assert.equal(backend.heads.get(boardId)!.revision, 2)
  assert.equal(backend.heads.get(boardId)!.formatVersion, 3, 'head format 3 even with delta writes off')
  assert.equal(deltaCount(backend, boardId), 0)
  assert.equal(backend.calls.createDelta, 0)
  s.dispose()
})

void test('appState is carried only when a persisted key changed, and only that key', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)], { viewBackgroundColor: '#fff', gridModeEnabled: true })
  const s = store(backend, boardId)
  await s.load()
  // Non-persisted keys (zoom, selection) are not a change.
  await s.enqueue(scene([el('a', 1, 1)], { appState: { viewBackgroundColor: '#fff', zoom: { value: 2 } } as any }), {
    immediate: true,
  })
  assert.equal(deltaCount(backend, boardId), 0, 'nothing persisted changed: no delta')
  await s.enqueue(scene([el('a', 1, 1)], { appState: { viewBackgroundColor: '#000', gridModeEnabled: true } }), {
    immediate: true,
  })
  const [delta] = await backend.clientDeltas(boardId)
  assert.deepEqual(delta.body.elements, [])
  assert.deepEqual(delta.body.appState, { viewBackgroundColor: '#000' })
  assert.equal(s.baseAppState.viewBackgroundColor, '#000')
  assert.equal(s.baseAppState.gridModeEnabled, true)
  s.dispose()
})

void test('deleting an element is carried as a tombstone; readers drop it', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1), el('b', 1, 1)])
  const s = store(backend, boardId)
  await s.load()
  await s.enqueue(scene([el('a', 1, 1), el('b', 2, 5, { isDeleted: true })]), { immediate: true })
  const [delta] = await backend.clientDeltas(boardId)
  assert.deepEqual(delta.body.elements.map((e) => [e.id, e.isDeleted, e.version]), [['b', true, 2]])
  const read = (await readHeadScene<El>(backend, boardId))!
  assert.equal(read.scene.elements.find((e) => e.id === 'b')!.isDeleted, true)
  // A never-persisted element deleted again has nothing to save.
  await s.enqueue(scene([el('a', 1, 1), el('b', 2, 5, { isDeleted: true }), el('tmp', 2, 1, { isDeleted: true })]), {
    immediate: true,
  })
  assert.equal(deltaCount(backend, boardId), 1)
  s.dispose()
})

void test('a body over 256 KiB falls back to a full write (upload + head CAS)', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  const s = store(backend, boardId)
  await s.load()
  // Random text barely compresses: about 640 KB of element JSON, about 480 KB gzip (a big paste).
  const big = Array.from({ length: 40 }, (_, i) => el(`big-${i}`, 1, 1, { text: randomBytes(12_000).toString('base64') }))
  await s.enqueue(scene([el('a', 1, 1), ...big]), { immediate: true })
  assert.equal(deltaCount(backend, boardId), 0, 'no delta document')
  assert.equal(backend.heads.get(boardId)!.revision, 2)
  assert.equal(backend.heads.get(boardId)!.formatVersion, 3, 'flag on: head format 3')
  const object = await decodeSceneObject(backend.objects.get(backend.heads.get(boardId)!.objectPath)!)
  assert.equal(object.elements.length, 41)
  assert.equal(MAX_DELTA_BODY_BYTES, 256 * 1024)
  s.dispose()
})

void test('a large delta on a small board is a full write; the same delta on a big board stays a delta', async () => {
  // About 60 KB gzip of barely compressible text: over LARGE_DELTA_BODY_BYTES, under the 256 KiB cap.
  const paste = () => Array.from({ length: 5 }, (_, i) => el(`paste-${i}`, 1, 1, { text: randomBytes(9_000).toString('base64') }))
  const small = new MemoryCloudBackend()
  const smallBoard = await seeded(small, [el('a', 1, 1)])
  const s = store(small, smallBoard)
  await s.load()
  await s.enqueue(scene([el('a', 1, 1), ...paste()]), { immediate: true })
  assert.equal(deltaCount(small, smallBoard), 0, 'small base: no delta document')
  assert.equal(small.heads.get(smallBoard)!.revision, 2, 'small base: the head moved')
  s.dispose()

  const big = new MemoryCloudBackend()
  const filler = Array.from({ length: 30 }, (_, i) => el(`fill-${i}`, 1, 1, { text: randomBytes(9_000).toString('base64') }))
  const bigBoard = await seeded(big, [el('a', 1, 1), ...filler])
  assert.ok(big.heads.get(bigBoard)!.sizeBytes > 2 * 60_000, 'the big base is more than twice the paste')
  const b = store(big, bigBoard)
  await b.load()
  await b.enqueue(scene([el('a', 1, 1), ...filler, ...paste()]), { immediate: true })
  assert.equal(deltaCount(big, bigBoard), 1, 'big base: one delta')
  assert.equal(big.heads.get(bigBoard)!.revision, 1, 'big base: the head did not move')
  assert.equal(LARGE_DELTA_BODY_BYTES, 32 * 1024)
  b.dispose()
})

void test('first save of a new board (no head yet) is a full write; the next edit is a delta', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = newBoard()
  const s = store(backend, boardId)
  await s.load()
  await s.enqueue(scene([el('a', 1, 1)]), { immediate: true })
  assert.equal(backend.heads.get(boardId)!.revision, 1)
  assert.equal(backend.heads.get(boardId)!.formatVersion, 3)
  assert.equal(deltaCount(backend, boardId), 0)
  await s.enqueue(scene([el('a', 2, 1, { x: 2 })]), { immediate: true })
  assert.equal(backend.heads.get(boardId)!.revision, 1)
  assert.equal(deltaCount(backend, boardId), 1)
  s.dispose()
})

void test('restore, import, named versions and whole-scene writes are full writes', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  const s = store(backend, boardId)
  await s.load()
  let revision = 1
  for (const request of [
    { reason: 'restore' as const },
    { reason: 'import' as const },
    { reason: 'named' as const, label: 'v', force: true },
    { reason: 'edit' as const, fullWrite: true },
  ]) {
    revision++
    await s.enqueue(scene([el('a', revision, 1, { x: revision })]), { ...request, immediate: true })
    assert.equal(backend.heads.get(boardId)!.revision, revision, `${request.reason} moved the head`)
    assert.equal(backend.heads.get(boardId)!.reason, request.reason)
  }
  assert.equal(deltaCount(backend, boardId), 0)
  s.dispose()
})

void test('a lost create reply, then a retry with newer edits: one document for it, then one for the rest (B17)', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  const s = new CloudSceneStore<El>({ boardId, backend, ...fast, retryBaseMs: 400, retryMaxMs: 400, deltaSaves: true })
  await s.load()
  backend.loseDeltaReplies = 1
  const saved = s.enqueue(scene([el('a', 2, 1, { x: 2 })]), { immediate: true })
  await waitFor(() => s.state$.get().retryAt !== undefined, 2000, 'lost reply: a retry is scheduled')
  assert.equal(deltaCount(backend, boardId), 1, 'the create landed')
  void s.enqueue(scene([el('a', 2, 1, { x: 2 }), el('b', 1, 1)])) // edited while the outcome was unknown
  await saved
  await waitFor(() => idle(s), 3000, 'retried')
  const deltas = await backend.clientDeltas(boardId)
  assert.equal(deltas.length, 2)
  assert.deepEqual(ids(deltas[0].body.elements), ['a'])
  assert.deepEqual(ids(deltas[1].body.elements), ['b'], 'the retry wrote only what was not in the first')
  assert.ok(backend.calls.readDelta >= 1, 'the denied re-create read its own document')
  s.dispose()
})

void test('a lost reply retried with no newer edits makes exactly one document', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  const s = store(backend, boardId)
  await s.load()
  backend.loseDeltaReplies = 1
  await s.enqueue(scene([el('a', 2, 1, { x: 3 })]), { immediate: true })
  await waitFor(() => idle(s), 3000, 'retried')
  assert.equal(deltaCount(backend, boardId), 1)
  assert.equal(backend.calls.createDelta, 2, 'the same id was sent twice')
  assert.equal(s.baseElements[0].x, 3)
  s.dispose()
})

void test('a create that never landed (failed before the server) is resent under the same id', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  const s = store(backend, boardId)
  await s.load()
  backend.failDeltaCreates = 1
  await s.enqueue(scene([el('a', 2, 1, { x: 2 })]), { immediate: true })
  await waitFor(() => idle(s), 3000, 'retried')
  const deltas = await backend.clientDeltas(boardId)
  assert.equal(deltas.length, 1)
  assert.match(deltas[0].id, /-1$/, 'the retry kept the first id')
  s.dispose()
})

void test('a denied delta (revoked editor) blocks; no document is written', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  const s = store(backend, boardId)
  await s.load()
  backend.deny = true
  void s.enqueue(scene([el('a', 2, 1, { x: 2 })]), { immediate: true })
  await waitFor(() => s.state$.get().phase === 'blocked', 2000, 'blocked')
  assert.equal(deltaCount(backend, boardId), 0)
  assert.ok(s.hasPending, 'the edit stays pending')
  backend.deny = false
  s.resume()
  await waitFor(() => idle(s), 3000, 'saved after resume')
  assert.equal(deltaCount(backend, boardId), 1)
  s.dispose()
})

void test('images are uploaded before the delta that references them; the delta carries metadata only', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  const s = store(backend, boardId)
  await s.load()
  const order: string[] = []
  const put = backend.putObject.bind(backend)
  backend.putObject = async (path, bytes) => {
    order.push(`put:${path}`)
    return put(path, bytes)
  }
  const create = backend.createDelta.bind(backend)
  backend.createDelta = async (board, id, delta) => {
    order.push('delta')
    return create(board, id, delta)
  }
  const file = { id: 'f1', mimeType: 'image/png', dataURL: 'data:image/png;base64,AAAA', created: 1 }
  await s.enqueue(scene([el('a', 1, 1), el('img', 1, 1, { type: 'image', fileId: 'f1' })], { files: { f1: file } }), {
    immediate: true,
  })
  assert.deepEqual(order, [`put:${fileObjectPath(boardId, 'f1')}`, 'delta'])
  const [delta] = await backend.clientDeltas(boardId)
  assert.deepEqual(delta.body.fileIds, ['f1'])
  assert.deepEqual(delta.body.files.f1, { id: 'f1', mimeType: 'image/png', created: 1 })
  // Another edit of the same element does not upload the image again.
  await s.enqueue(scene([el('a', 1, 1), el('img', 2, 1, { type: 'image', fileId: 'f1', x: 5 })], { files: { f1: file } }), {
    immediate: true,
  })
  assert.equal(order.filter((entry) => entry.startsWith('put:')).length, 1)
  s.dispose()
})

void test('session: status reaches Synced after a delta save and the board does not turn dirty again', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  const { session } = open(backend, boardId)
  await session.load()
  const kinds: string[] = []
  session.status$.subscribe((status) => kinds.push(status.kind))
  session.saveLocal(scene([el('a', 2, 1, { x: 4 })]))
  await waitFor(() => clean(session) && deltaCount(backend, boardId) === 1, 3000, 'synced')
  assert.ok(kinds.includes('saving'))
  // The listener delivers our own delta afterwards: applied again, it changes nothing.
  await sleep(60)
  assert.ok(clean(session))
  assert.equal(deltaCount(backend, boardId), 1)
  assert.equal(backend.heads.get(boardId)!.revision, 1)
  assert.equal(view(session).elements[0].x, 4)
  session.dispose()
})

void test('session: peers’ live elements are not in this tab’s delta; the author saves them', async () => {
  const backend = new MemoryCloudBackend()
  const server = new FakeRoomServer()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  const a = open(backend, boardId, { room: new FakeRoomTransport(server, 'user-a'), peerFallbackMs: 60_000 })
  // B's own save waits (long debounce): its live element is in A's view but not persisted yet.
  const b = open(backend, boardId, {
    room: new FakeRoomTransport(server, 'user-b'),
    identity: { uid: 'user-b', name: 'B', color: '#0f0' },
    ownerUid: 'user-b',
    peerFallbackMs: 60_000,
    cloudOptions: { ...fast, deltaSaves: true, debounceMs: 60_000, maxWaitMs: 60_000 },
  })
  await a.session.load()
  await b.session.load()
  await waitFor(() => a.session.room.mode$.get() === 'collab' && b.session.room.mode$.get() === 'collab')
  b.session.saveLocal(scene([...view(b.session).elements, el('fromB', 1, 1)]))
  await waitFor(() => view(a.session).elements.some((e) => e.id === 'fromB'), 2000, 'live element at A')
  a.session.saveLocal(scene([...view(a.session).elements.filter((e) => e.id !== 'a'), el('a', 2, 1, { x: 2 })]))
  await waitFor(() => deltaCount(backend, boardId) === 1, 2000, 'A saved')
  const [fromA] = await backend.clientDeltas(boardId)
  assert.deepEqual(ids(fromA.body.elements), ['a'], 'A did not resend B’s element')
  assert.equal(a.session.status$.get().pending, true, 'A still waits for B’s element to be persisted')
  // The author saves it; then both tabs are clean.
  await b.session.flush()
  await waitFor(() => clean(a.session) && clean(b.session), 3000, 'both synced')
  assert.equal(deltaCount(backend, boardId), 2)
  assert.deepEqual(ids((await readHeadScene<El>(backend, boardId))!.scene.elements), ['a', 'fromB'])
  a.session.dispose()
  b.session.dispose()
})

void test('session: the peer fallback saves a vanished author’s live edit as a delta', async () => {
  const backend = new MemoryCloudBackend()
  const server = new FakeRoomServer()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  const owner = open(backend, boardId, { room: new FakeRoomTransport(server, 'user-a') })
  await owner.session.load()
  const author = new FakeRoomTransport(server, 'user-c')
  await author.joinSession({ uid: 'user-c', joinedAt: 0 })
  await waitFor(() => owner.session.room.mode$.get() === 'collab')
  const ghost = el('ghost', 1, 1)
  await author.writeElement('ghost', {
    version: 1,
    versionNonce: 1,
    data: JSON.stringify(ghost),
    updatedBy: 'user-c',
    updatedAt: 0,
  })
  await waitFor(() => deltaCount(backend, boardId) === 1, 3000, 'fallback delta')
  const [delta] = await backend.clientDeltas(boardId)
  assert.deepEqual(ids(delta.body.elements), ['ghost'])
  assert.equal(backend.heads.get(boardId)!.revision, 1, 'no full write')
  await waitFor(() => !server.elements.has('ghost'), 3000, 'room record cleaned after the delta')
  await author.leaveSession()
  owner.session.dispose()
})

void test('session: offline edits, then reconnect: one delta with everything newer than the persisted scene', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1), el('b', 1, 1)])
  const { session, connectivity } = open(backend, boardId)
  await session.load()
  connectivity.set(false)
  backend.offline = true
  for (let v = 2; v <= 6; v++)
    session.saveLocal(scene([el('a', v, 1, { x: v }), el('b', 1, 1), ...(v >= 4 ? [el('c', v, 1, { x: v })] : [])]))
  session.saveLocal(scene([el('a', 6, 1, { x: 6 }), el('b', 2, 1, { isDeleted: true }), el('c', 6, 1, { x: 6 })]))
  await sleep(80)
  assert.equal(deltaCount(backend, boardId), 0)
  backend.offline = false
  connectivity.set(true)
  await waitFor(() => clean(session), 4000, 'synced after reconnect')
  const deltas = await backend.clientDeltas(boardId)
  assert.equal(deltas.length, 1, 'one delta')
  assert.deepEqual(
    deltas[0].body.elements.map((e) => [e.id, e.version, Boolean(e.isDeleted)]).sort(),
    [
      ['a', 6, false],
      ['b', 2, true],
      ['c', 6, false],
    ],
  )
  assert.equal(backend.heads.get(boardId)!.revision, 1)
  session.dispose()
})

void test('session: a device record with unsaved edits saves one delta on the next open', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  const local = new MemoryKeyValueBackend()
  const first = open(backend, boardId, { local })
  await first.session.load()
  backend.offline = true
  first.connectivity.set(false)
  first.session.saveLocal(scene([el('a', 3, 1, { x: 3 }), el('n', 1, 1)]))
  await first.session.flush().catch(() => {})
  first.session.dispose()
  backend.offline = false
  const second = open(backend, boardId, { local })
  await second.session.load()
  await waitFor(() => clean(second.session), 3000, 'saved on open')
  const deltas = await backend.clientDeltas(boardId)
  assert.equal(deltas.length, 1)
  assert.deepEqual(ids(deltas[0].body.elements), ['a', 'n'])
  second.session.dispose()
})

void test('history: deltas create no versions; a compaction does, and the session adopts it without a save', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  const { session } = open(backend, boardId)
  await session.load()
  for (let v = 2; v <= 4; v++) {
    session.saveLocal(scene([el('a', v, 1, { x: v }), el(`n${v}`, 1, 1), ...view(session).elements.filter((e) => e.id.startsWith('n'))]))
    await waitFor(() => clean(session), 3000, `save ${v}`)
  }
  assert.equal(deltaCount(backend, boardId), 3)
  assert.equal((await backend.listVersions(boardId, { limit: 10, beforeRevision: null })).length, 0)
  const commits = backend.calls.commit
  await backend.compact(boardId)
  await waitFor(() => session.status$.get().revision === 2, 2000, 'compaction head adopted')
  await sleep(60)
  assert.ok(clean(session))
  assert.equal(backend.calls.commit, commits, 'nothing saved after the compaction')
  const versions = await backend.listVersions(boardId, { limit: 10, beforeRevision: null })
  assert.equal(versions.length, 1)
  assert.equal(versions[0].revision, 1)
  const head = backend.heads.get(boardId)!
  assert.equal(head.reason, 'compact')
  const object = await decodeSceneObject(backend.objects.get(head.objectPath)!)
  assert.deepEqual(ids(object.elements), ['a', 'n2', 'n3', 'n4'])
  assert.equal(deltaCount(backend, boardId), 0)
  // The next edit is a delta on the compacted base.
  session.saveLocal(scene([...view(session).elements.filter((e) => e.id !== 'a'), el('a', 9, 1, { x: 9 })]))
  await waitFor(() => clean(session) && deltaCount(backend, boardId) === 1, 3000, 'delta after compaction')
  assert.equal(backend.deltas.get(boardId)!.values().next().value!.baseRevision, 2)
  session.dispose()
})

/** Two collaborating tabs on one board (room fake), B with the given cloud options. */
async function pair(backend: MemoryCloudBackend, boardId: string, bCloud: Partial<typeof fast> & Record<string, unknown> = {}) {
  const server = new FakeRoomServer()
  const a = open(backend, boardId, { room: new FakeRoomTransport(server, 'user-a') })
  const b = open(backend, boardId, {
    room: new FakeRoomTransport(server, 'user-b'),
    identity: { uid: 'user-b', name: 'B', color: '#0f0' },
    ownerUid: 'user-b',
    cloudOptions: { ...fast, deltaSaves: true, ...bCloud },
  })
  await a.session.load()
  await b.session.load()
  await waitFor(() => a.session.room.mode$.get() === 'collab' && b.session.room.mode$.get() === 'collab')
  return { a, b, server }
}
/** Polls the saved board (base + deltas) until `id` has the stamp and x given (waitFor is synchronous). */
async function savedStampIs(backend: MemoryCloudBackend, boardId: string, id: string, want: unknown[], timeoutMs = 4000) {
  const start = Date.now()
  let got: unknown
  for (;;) {
    got = stampOf((await readHeadScene<El>(backend, boardId))!.scene.elements, id)
    if (JSON.stringify(got) === JSON.stringify(want)) return
    if (Date.now() - start > timeoutMs) assert.fail(`saved ${id} is ${JSON.stringify(got)}, want ${JSON.stringify(want)}`)
    await sleep(10)
  }
}
const stampOf = (elements: readonly El[], id: string) => {
  const e = elements.find((x) => x.id === id)
  return e && [e.version, e.versionNonce, e.x]
}

void test('tie at one version, different content: every tab and the saved board end on the winner (lower nonce)', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  const { a, b } = await pair(backend, boardId)
  // Both bump 'a' to version 2 at once; B's copy has the lower nonce, so it wins the tie everywhere.
  a.session.saveLocal(scene([el('a', 2, 900, { x: 5 })]))
  b.session.saveLocal(scene([el('a', 2, 100, { x: 7 })]))
  await waitFor(() => clean(a.session) && clean(b.session), 4000, 'both synced')
  await savedStampIs(backend, boardId, 'a', [2, 100, 7])
  assert.deepEqual(stampOf(view(a.session).elements, 'a'), [2, 100, 7])
  assert.deepEqual(stampOf(view(b.session).elements, 'a'), [2, 100, 7])
  a.session.dispose()
  b.session.dispose()
})

void test('tie at one version, different content: if the winner’s author never saves, the peer fallback saves it', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  // B's own save waits a minute: its winning live copy reaches A through the room only.
  const { a, b } = await pair(backend, boardId, { debounceMs: 60_000, maxWaitMs: 60_000 })
  a.session.saveLocal(scene([el('a', 2, 900, { x: 5 })]))
  await waitFor(() => deltaCount(backend, boardId) === 1, 2000, 'A saved its losing copy')
  b.session.saveLocal(scene([el('a', 2, 100, { x: 7 })]))
  await waitFor(() => JSON.stringify(stampOf(view(a.session).elements, 'a')) === JSON.stringify([2, 100, 7]), 2000, 'A shows the winner')
  // B vanishes without saving; A's peer fallback (60 ms + jitter in tests) must persist the winner.
  b.session.dispose()
  await savedStampIs(backend, boardId, 'a', [2, 100, 7])
  await waitFor(() => clean(a.session), 4000, 'A synced')
  a.session.dispose()
})

void test('tie at one version, same content: the winner’s stamp is saved once and nothing is saved again', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  const { a, b } = await pair(backend, boardId)
  a.session.saveLocal(scene([el('a', 2, 900, { x: 5 })]))
  b.session.saveLocal(scene([el('a', 2, 100, { x: 5 })]))
  await waitFor(() => clean(a.session) && clean(b.session), 4000, 'both synced')
  // The saved board holds the stamp every tab shows: the tie winner (lower nonce), not just the same content.
  await savedStampIs(backend, boardId, 'a', [2, 100, 5])
  assert.deepEqual(stampOf(view(a.session).elements, 'a'), [2, 100, 5])
  assert.deepEqual(stampOf(view(b.session).elements, 'a'), [2, 100, 5])
  await waitFor(() => clean(a.session) && clean(b.session), 4000, 'both synced after the winner’s stamp is saved')
  const deltasNow = deltaCount(backend, boardId)
  assert.ok(deltasNow <= 3, `one delta per tab, plus at most one for the winner's stamp (${deltasNow})`)
  await sleep(300)
  assert.equal(deltaCount(backend, boardId), deltasNow, 'no tab keeps re-saving a stamp-only difference')
  assert.ok(clean(a.session) && clean(b.session), 'both stay clean')
  a.session.dispose()
  b.session.dispose()
})

void test('tie at one version, same content, the winner learns of the saved copy before its own save runs: its stamp is still saved', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  // B's save waits: B edits first, then A's same-version copy is saved and reaches B before B saves.
  const { a, b } = await pair(backend, boardId, { debounceMs: 60_000, maxWaitMs: 60_000 })
  b.session.saveLocal(scene([el('a', 2, 100, { x: 5 })]))
  a.session.saveLocal(scene([el('a', 2, 900, { x: 5 })]))
  await waitFor(() => deltaCount(backend, boardId) >= 1, 2000, 'A saved its (losing) copy')
  await waitFor(
    () => (b.session as unknown as { cloud: CloudSceneStore<El> }).cloud.baseElements.some((e) => e.id === 'a' && e.versionNonce === 900),
    2000,
    'B holds the saved copy as persisted',
  )
  await b.session.flush()
  await savedStampIs(backend, boardId, 'a', [2, 100, 5])
  await waitFor(() => clean(a.session) && clean(b.session), 4000, 'both synced')
  a.session.dispose()
  b.session.dispose()
})

void test('two tabs editing concurrently converge through deltas with no head writes', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  const a = open(backend, boardId)
  const b = open(backend, boardId, {
    identity: { uid: 'user-b', name: 'B', color: '#0f0' },
    ownerUid: 'user-b',
  })
  await Promise.all([a.session.load(), b.session.load()])
  for (let i = 0; i < 5; i++) {
    a.session.saveLocal(scene([...view(a.session).elements, el(`a${i}`, 1, 1)]))
    b.session.saveLocal(scene([...view(b.session).elements, el(`b${i}`, 1, 1)]))
    await sleep(15)
  }
  const expected = ['a', ...[0, 1, 2, 3, 4].flatMap((i) => [`a${i}`, `b${i}`])].sort(byCodeUnit)
  await waitFor(
    () => [a, b].every(({ session }) => clean(session) && ids(view(session).elements).join() === expected.join()),
    5000,
    'converged',
  )
  assert.equal(backend.heads.get(boardId)!.revision, 1)
  assert.deepEqual(ids((await readHeadScene<El>(backend, boardId))!.scene.elements), expected)
  a.session.dispose()
  b.session.dispose()
})
