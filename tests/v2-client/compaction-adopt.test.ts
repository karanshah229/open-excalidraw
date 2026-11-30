// Unit tests: compaction heads adopted without a download (delta saves phase 4,
// docs/rework/delta-saves-design.md §4.5). A tab that holds exactly the deltas a compaction folded
// builds the new base itself; anything uncertain downloads it (in-memory backend, whose compaction
// runs the server's fold).
import assert from 'node:assert/strict'
import test from 'node:test'
import type { BoardScene, RemoteSceneUpdate } from '../../apps/whiteboard/src/features/board-core/board-session'
import { CloudSceneStore } from '../../apps/whiteboard/src/features/board-core/cloud-scene-store'
import { decodeSceneObject, type SceneObject } from '../../apps/whiteboard/src/features/board-core/format'
import { MemoryKeyValueBackend } from '../../apps/whiteboard/src/features/board-core/local-scene-store'
import { ManualConnectivity } from '../../apps/whiteboard/src/features/board-core/runtime'
import { DeltaSet, compactDeltas, type SceneDelta } from '../../apps/whiteboard/src/features/board-core/scene-deltas'
import { createV2BoardSession } from '../../apps/whiteboard/src/features/board-core/v2-board-session'
import { MemoryCloudBackend, el, manualActivity, serverMerge, sleep, waitFor, type El } from './fakes'

const fast = { debounceMs: 20, conflictBaseMs: 1, retryBaseMs: 20, retryMaxMs: 60 }
const DAY = 86_400_000
let n = 0
const newBoard = () => `cboard-${++n}`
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

/** A loaded store fed by the head and delta listeners, as the session wires it. */
async function reader(backend: MemoryCloudBackend, boardId: string) {
  const remotes: RemoteSceneUpdate<El>[] = []
  const store = new CloudSceneStore<El>({
    boardId,
    backend,
    ...fast,
    deltaSaves: true,
    onRemoteHead: (update) => remotes.push(update as unknown as RemoteSceneUpdate<El>),
  })
  await store.load()
  const stopHead = backend.watchHead(boardId, (head) => store.notifyHead(head))
  const stopDeltas = backend.watchDeltas(
    boardId,
    (changes) => store.notifyDeltas(changes),
    () => {},
  )
  const internals = store as unknown as { baseObject: SceneObject<El>; persisted: SceneObject<El>; deltas: DeltaSet<El> }
  return {
    store,
    remotes,
    base: () => internals.baseObject,
    persisted: () => internals.persisted,
    pending: () => internals.deltas.size,
    stop() {
      stopHead()
      stopDeltas()
      store.dispose()
    },
  }
}

const serverObject = async (backend: MemoryCloudBackend, boardId: string) =>
  decodeSceneObject(backend.objects.get(backend.heads.get(boardId)!.objectPath)!) as Promise<SceneObject<El>>
const timeOf = (value: unknown) => (typeof value === 'number' ? value : null)
const byId = (object: SceneObject<El>, id: string) => object.elements.find((element) => element.id === id)

void test('a compaction head is adopted without a download: the same object the server wrote, element order included', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1), el('b', 1, 1), el('c', 1, 1)], { viewBackgroundColor: '#fff' })
  const fileId = 'img-1'
  backend.objects.set(`boards/${boardId}/files/${fileId}`, new Uint8Array([137, 80, 78, 71]))
  const r = await reader(backend, boardId)
  await backend.putDelta(boardId, 'k-1', { elements: [el('d', 1, 1), el('a', 2, 1, { x: 7 })] })
  await backend.putDelta(boardId, 'k-2', {
    elements: [el('b', 2, 1, { isDeleted: true })],
    appState: { viewBackgroundColor: '#000', theme: 'dark' },
  })
  await backend.putDelta(boardId, 'k-3', {
    elements: [el('pic', 1, 1, { type: 'image', fileId }), el('d', 2, 1, { y: 4 })],
    files: { [fileId]: { id: fileId, mimeType: 'image/png', created: 1 } },
    fileIds: [fileId],
  })
  await waitFor(() => r.pending() === 3 && byId(r.persisted(), 'pic') !== undefined, 2000, 'deltas applied')
  const persistedBefore = structuredClone(r.persisted())
  const gets = backend.calls.get
  const head = await backend.compact(boardId)
  await waitFor(() => r.store.currentHead?.revision === head.revision, 2000, 'compaction head adopted')
  await sleep(30)
  assert.equal(backend.calls.get, gets, 'no Storage download')
  assert.deepEqual(r.store.compactionStats, { adoptedLocally: 1, downloaded: 0 })
  assert.deepStrictEqual(r.base(), await serverObject(backend, boardId), 'exactly the compactor object')
  assert.equal(byId(r.base(), 'b')?.isDeleted, true, 'tombstone kept')
  assert.equal(r.base().appState.viewBackgroundColor, '#000')
  assert.equal(r.base().appState.theme, 'dark')
  assert.deepEqual(r.base().fileIds, [fileId])
  assert.deepEqual(r.base().files[fileId], { id: fileId, mimeType: 'image/png', created: 1 })
  assert.equal(r.pending(), 0, 'the folded deltas are forgotten')
  const sortedIds = (object: SceneObject<El>) => object.elements.map((element) => element.id).sort()
  assert.deepEqual(sortedIds(r.persisted()), sortedIds(persistedBefore), 'the scene did not change')
  for (const element of persistedBefore.elements) assert.deepEqual(byId(r.persisted(), element.id), element)
  assert.deepEqual(r.persisted().appState, persistedBefore.appState)
  r.stop()
})

void test('a delta this tab missed (count mismatch): the new base is downloaded', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  const r = await reader(backend, boardId)
  await backend.putDelta(boardId, 'm-1', { elements: [el('b', 1, 1)] })
  await backend.putDelta(boardId, 'm-2', { elements: [el('c', 1, 1)] }, { notify: false })
  await waitFor(() => r.pending() === 1, 2000, 'the delivered delta applied')
  const gets = backend.calls.get
  const head = await backend.compact(boardId)
  await waitFor(() => r.store.currentHead?.revision === head.revision, 2000, 'compaction head adopted')
  assert.equal(backend.calls.get, gets + 1, 'downloaded')
  assert.deepEqual(r.store.compactionStats, { adoptedLocally: 0, downloaded: 1 })
  assert.deepStrictEqual(r.base(), await serverObject(backend, boardId))
  assert.ok(byId(r.persisted(), 'c'), 'the missed delta arrives with the base')
  r.stop()
})

void test('an own delta still on this tab clock that the compactor folded: downloaded', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  const r = await reader(backend, boardId)
  // The listener never delivers this tab's delta, so its time stays the local clock's.
  const listeners = backend.deltaWatchers.get(boardId)
  backend.deltaWatchers.delete(boardId)
  await r.store.enqueue(scene([el('a', 1, 1), el('mine', 1, 1)]), { immediate: true })
  assert.equal(backend.deltas.get(boardId)?.size, 1, 'written as a delta')
  const gets = backend.calls.get
  const head = await backend.compact(boardId)
  await waitFor(() => r.store.currentHead?.revision === head.revision, 2000, 'compaction head adopted')
  assert.equal(backend.calls.get, gets + 1, 'downloaded')
  assert.deepEqual(r.store.compactionStats, { adoptedLocally: 0, downloaded: 1 })
  assert.ok(byId(r.persisted(), 'mine'))
  if (listeners) backend.deltaWatchers.set(boardId, listeners)
  r.stop()
})

void test('an own delta still on this tab clock written after the compactor read: left out, stays pending', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  const r = await reader(backend, boardId)
  await backend.putDelta(boardId, 'o-1', { elements: [el('b', 1, 1)] })
  await waitFor(() => r.pending() === 1, 2000, 'delta applied')
  const heads = backend.watchers.get(boardId)
  backend.watchers.delete(boardId)
  const head = await backend.compact(boardId)
  await sleep(20) // the deletion of o-1 arrives
  // This tab's delta, never delivered back by the listener: it keeps the local clock's time.
  const listeners = backend.deltaWatchers.get(boardId)
  backend.deltaWatchers.delete(boardId)
  await r.store.enqueue(scene([el('a', 1, 1), el('b', 1, 1), el('mine', 1, 1)]), { immediate: true })
  assert.equal(backend.deltas.get(boardId)?.size, 1, 'written as a delta after the compaction')
  if (heads) backend.watchers.set(boardId, heads)
  const gets = backend.calls.get
  r.store.notifyHead(structuredClone(head))
  await waitFor(() => r.store.currentHead?.revision === head.revision, 2000, 'compaction head adopted')
  assert.equal(backend.calls.get, gets, 'no download')
  assert.deepEqual(r.store.compactionStats, { adoptedLocally: 1, downloaded: 0 })
  assert.deepStrictEqual(r.base(), await serverObject(backend, boardId))
  assert.equal(r.pending(), 1, 'the own delta stays pending')
  assert.ok(byId(r.persisted(), 'mine'))
  if (listeners) backend.deltaWatchers.set(boardId, listeners)
  r.stop()
})

void test('a missed delta plus an unrelated one held here (count and time match): the digest differs, downloaded', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  const r = await reader(backend, boardId)
  await backend.putDelta(boardId, 'x-extra', { elements: [el('x', 1, 1)] }, { createdAt: 100 })
  await backend.putDelta(boardId, 'f-missed', { elements: [el('a', 2, 1, { x: 42 })] }, { createdAt: 200, notify: false })
  await backend.putDelta(boardId, 'g-held', { elements: [el('g', 1, 1)] }, { createdAt: 300 })
  await waitFor(() => r.pending() === 2, 2000, 'x and g applied')
  // x leaves the server unseen by this tab (as a delta folded earlier and still kept here would).
  backend.deltas.get(boardId)!.delete('x-extra')
  const gets = backend.calls.get
  const head = await backend.compact(boardId)
  assert.equal(head.foldedCount, 2, 'f and g: the same count this tab holds')
  assert.equal(timeOf(head.foldedThrough), 300, 'and the same newest time')
  await waitFor(() => r.store.currentHead?.revision === head.revision, 2000, 'compaction head adopted')
  assert.equal(backend.calls.get, gets + 1, 'downloaded')
  assert.deepEqual(r.store.compactionStats, { adoptedLocally: 0, downloaded: 1 })
  assert.equal(byId(r.base(), 'a')?.x, 42, 'the missed edit is in the base')
  assert.equal(byId(r.persisted(), 'a')?.x, 42)
  r.stop()
})

void test('a compaction head without a digest (an older compactor): downloaded', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  const r = await reader(backend, boardId)
  await backend.putDelta(boardId, 'n-1', { elements: [el('b', 1, 1)] })
  await waitFor(() => r.pending() === 1, 2000, 'delta applied')
  const gets = backend.calls.get
  const head = await backend.compact(boardId, { digest: false })
  await waitFor(() => r.store.currentHead?.revision === head.revision, 2000, 'compaction head adopted')
  assert.equal(backend.calls.get, gets + 1)
  assert.deepEqual(r.store.compactionStats, { adoptedLocally: 0, downloaded: 1 })
  r.stop()
})

void test('an own delta the listener delivered (server time): adopted without a download', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  const r = await reader(backend, boardId)
  await r.store.enqueue(scene([el('a', 1, 1), el('mine', 1, 1)]), { immediate: true })
  const internals = r.store as unknown as { deltas: { deltas: Map<string, { serverTime: boolean }> } }
  await waitFor(() => [...internals.deltas.deltas.values()].every((entry) => entry.serverTime), 2000, 'retimed')
  const gets = backend.calls.get
  const head = await backend.compact(boardId)
  await waitFor(() => r.store.currentHead?.revision === head.revision, 2000, 'compaction head adopted')
  assert.equal(backend.calls.get, gets)
  assert.deepEqual(r.store.compactionStats, { adoptedLocally: 1, downloaded: 0 })
  assert.deepStrictEqual(r.base(), await serverObject(backend, boardId))
  r.stop()
})

void test('a revision gap (a head this tab never adopted): downloaded', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  const r = await reader(backend, boardId)
  // Another tab's full write (revision 2) that this tab's head listener misses.
  const heads = backend.watchers.get(boardId)
  backend.watchers.delete(boardId)
  const writer = new CloudSceneStore<El>({ boardId, backend, ...fast, deltaSaves: false })
  await writer.load()
  await writer.enqueue(scene([el('a', 2, 1, { x: 9 })]), { immediate: true })
  writer.dispose()
  if (heads) backend.watchers.set(boardId, heads)
  await backend.putDelta(boardId, 'g-1', { elements: [el('b', 1, 1)] })
  await waitFor(() => r.pending() === 1, 2000, 'delta applied')
  const gets = backend.calls.get
  const head = await backend.compact(boardId)
  assert.equal(head.revision, 3)
  await waitFor(() => r.store.currentHead?.revision === 3, 2000, 'compaction head adopted')
  assert.equal(backend.calls.get, gets + 1, 'downloaded')
  assert.deepEqual(r.store.compactionStats, { adoptedLocally: 0, downloaded: 1 })
  assert.equal(byId(r.persisted(), 'a')?.x, 9, 'the missed full write arrives with the base')
  r.stop()
})

void test('a tie at foldedThrough cut by the batch limit: downloaded; a tie folded whole: adopted', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  const r = await reader(backend, boardId)
  await backend.putDelta(boardId, 't-1', { elements: [el('b', 1, 1)] }, { createdAt: 5_000_000 })
  await backend.putDelta(boardId, 't-2', { elements: [el('c', 1, 1)] }, { createdAt: 5_000_000 })
  await backend.putDelta(boardId, 't-3', { elements: [el('d', 1, 1)] }, { createdAt: 5_000_000 })
  await waitFor(() => r.pending() === 3, 2000, 'deltas applied')
  const gets = backend.calls.get
  // The batch limit cuts inside the tie: t-1 and t-2 folded, t-3 left pending.
  const first = await backend.compact(boardId, { limit: 2 })
  await waitFor(() => r.store.currentHead?.revision === first.revision, 2000, 'first compaction head adopted')
  assert.equal(backend.calls.get, gets + 1, 'three deltas at foldedThrough, two folded: downloaded')
  assert.deepEqual(r.store.compactionStats, { adoptedLocally: 0, downloaded: 1 })
  assert.equal(r.pending(), 1, 't-3 stays pending')
  assert.ok(byId(r.persisted(), 'd'))
  // A tie folded whole is unambiguous: the digest names exactly the deltas held.
  await backend.putDelta(boardId, 't-4', { elements: [el('e', 1, 1)] }, { createdAt: 5_000_000 })
  await waitFor(() => r.pending() === 2, 2000, 't-4 applied')
  const second = await backend.compact(boardId)
  await waitFor(() => r.store.currentHead?.revision === second.revision, 2000, 'second compaction head adopted')
  assert.equal(backend.calls.get, gets + 1, 'no second download')
  assert.deepEqual(r.store.compactionStats, { adoptedLocally: 1, downloaded: 1 })
  assert.deepStrictEqual(r.base(), await serverObject(backend, boardId))
  r.stop()
})

void test('a tombstone past the horizon (the compactor prunes it): downloaded, and it is gone', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1), el('old', 1, 1)])
  const r = await reader(backend, boardId)
  await backend.putDelta(boardId, 'p-1', { elements: [el('old', 2, 1, { isDeleted: true, updated: Date.now() - 31 * DAY })] })
  await waitFor(() => r.pending() === 1, 2000, 'delta applied')
  const gets = backend.calls.get
  const head = await backend.compact(boardId)
  await waitFor(() => r.store.currentHead?.revision === head.revision, 2000, 'compaction head adopted')
  assert.equal(backend.calls.get, gets + 1)
  assert.deepEqual(r.store.compactionStats, { adoptedLocally: 0, downloaded: 1 })
  assert.equal(byId(r.base(), 'old'), undefined, 'pruned by the compactor')
  r.stop()
})

void test('a delta created after foldedThrough stays pending on top; the next compaction is adopted too', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)], { theme: 'light' })
  const r = await reader(backend, boardId)
  await backend.putDelta(boardId, 'q-1', { elements: [el('b', 1, 1)], appState: { theme: 'dark' } })
  await waitFor(() => r.pending() === 1, 2000, 'delta applied')
  // The head arrives after the deletion of the folded delta and after a newer delta.
  const heads = backend.watchers.get(boardId)
  backend.watchers.delete(boardId)
  const first = await backend.compact(boardId)
  await backend.putDelta(boardId, 'q-2', { elements: [el('c', 1, 1), el('a', 2, 1)], appState: { theme: 'light' } })
  await waitFor(() => r.pending() === 2 && byId(r.persisted(), 'c') !== undefined, 2000, 'newer delta applied')
  if (heads) backend.watchers.set(boardId, heads)
  const gets = backend.calls.get
  r.store.notifyHead(structuredClone(first))
  await waitFor(() => r.store.currentHead?.revision === first.revision, 2000, 'first compaction adopted')
  assert.equal(backend.calls.get, gets)
  assert.equal(r.pending(), 1, 'q-2 stays pending')
  assert.equal(byId(r.base(), 'c'), undefined, 'not in the base')
  assert.ok(byId(r.persisted(), 'c'), 'but in the scene')
  assert.equal(byId(r.persisted(), 'a')?.version, 2)
  assert.equal(r.persisted().appState.theme, 'light', 'the newer delta wins over the base')
  const second = await backend.compact(boardId)
  await waitFor(() => r.store.currentHead?.revision === second.revision, 2000, 'second compaction adopted')
  assert.equal(backend.calls.get, gets)
  assert.deepEqual(r.store.compactionStats, { adoptedLocally: 2, downloaded: 0 })
  assert.deepStrictEqual(r.base(), await serverObject(backend, boardId))
  assert.equal(r.pending(), 0)
  r.stop()
})

void test('session: a compaction adopted here emits nothing to the editor and saves nothing', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)], { viewBackgroundColor: '#fff' })
  const remotes: RemoteSceneUpdate<El>[] = []
  const session = createV2BoardSession<El>({
    boardId,
    mode: 'cloud',
    role: 'owner',
    identity: { uid: 'user-a', name: 'A', color: '#f00' },
    ownerUid: 'user-a',
    local: new MemoryKeyValueBackend(),
    cloud: backend,
    connectivity: new ManualConnectivity(true),
    activity: manualActivity(),
    cloudOptions: { ...fast, deltaSaves: true },
  })
  session.remote$.subscribe((update) => update && remotes.push(update))
  await session.load()
  await backend.putDelta(boardId, 's-1', { elements: [el('b', 1, 1)], appState: { viewBackgroundColor: '#000' } })
  await backend.putDelta(boardId, 's-2', { elements: [el('a', 2, 1, { x: 3 })] })
  const view = () => (session as unknown as { view: { scene: BoardScene<El> } }).view.scene
  await waitFor(() => view().elements.some((element) => element.id === 'b'), 2000, 'deltas applied')
  await waitFor(() => view().elements.find((element) => element.id === 'a')?.x === 3, 2000, 'deltas applied')
  const emitted = remotes.length
  const commits = backend.calls.commit
  const gets = backend.calls.get
  const head = await backend.compact(boardId)
  await waitFor(() => session.status$.get().revision === head.revision, 2000, 'compaction head adopted')
  await sleep(40)
  assert.equal(backend.calls.get, gets, 'no download')
  assert.deepEqual(
    remotes.slice(emitted).flatMap((update) => update.elements),
    [],
    'no element reached the editor',
  )
  assert.equal(backend.calls.commit, commits)
  assert.equal(backend.calls.createDelta, 0)
  const cloud = (session as unknown as { cloud: CloudSceneStore<El> }).cloud
  assert.deepEqual(cloud.compactionStats, { adoptedLocally: 1, downloaded: 0 })
  assert.equal(view().appState.viewBackgroundColor, '#000')
  session.dispose()
})

void test('DeltaSet: deletions noticed newest first still forget both deltas (no older appState over the base)', () => {
  const delta = (id: string, createdAt: number, theme: string): SceneDelta<El> => ({
    id,
    createdAt,
    body: { elements: [el(id, 1, 1)], appState: { theme }, files: {}, fileIds: [] },
  })
  const set = new DeltaSet<El>()
  set.add([delta('older', 1, 'light'), delta('newer', 2, 'dark')])
  set.markDeleted(['newer', 'older'])
  const base: SceneObject<El> = {
    formatVersion: 2,
    elements: [el('older', 1, 1), el('newer', 1, 1)],
    appState: { theme: 'dark' },
    files: {},
    fileIds: [],
  }
  set.prune(base)
  assert.equal(set.size, 0)
  assert.equal(set.fold(base).appState.theme, 'dark')
  // Forgotten deltas are not applied again when a stale list names them.
  assert.deepEqual(set.add([delta('older', 1, 'light')]), [])
  assert.equal(set.has('older'), true)
})

void test('DeltaSet.folded: the server-timed deltas up to foldedThrough when the count matches', () => {
  const delta = (id: string, createdAt: number): SceneDelta<El> => ({
    id,
    createdAt,
    body: { elements: [], files: {}, fileIds: [] },
  })
  const set = new DeltaSet<El>()
  set.add([delta('x', 1), delta('y', 2), delta('z', 3)])
  assert.deepEqual(
    set.folded(2, 2)?.map((item) => item.id),
    ['x', 'y'],
  )
  assert.equal(set.folded(3, 2), null, 'count mismatch')
  set.add([delta('own', 1)], false)
  assert.deepEqual(
    set.folded(2, 2)?.map((item) => item.id),
    ['x', 'y'],
    'a delta on the local clock is left out (the digest decides)',
  )
  set.retime([{ id: 'own', createdAt: 10 }])
  assert.deepEqual(
    set.folded(2, 2)?.map((item) => item.id),
    ['x', 'y'],
    'retimed past foldedThrough',
  )
})

void test('compactDeltas equals the server fold exactly, element order included (randomized)', async () => {
  const server = await serverMerge()
  let seed = 11
  const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
  const int = (max: number) => Math.floor(random() * max)
  const files = ['f1', 'f2', 'f3']
  // Fractional keys from a small pool (repeated keys: the id breaks the tie); every third round
  // some elements have none, so the result keeps the merge order.
  let keyed = (): boolean => true
  const element = () => {
    const image = random() < 0.3
    return el(`e${int(10)}`, 1 + int(3), int(3), {
      x: int(50),
      isDeleted: random() < 0.2,
      updated: 1,
      ...(image ? { type: 'image', fileId: files[int(3)] } : {}),
      ...(keyed() ? { index: `a${int(6)}` } : {}),
    })
  }
  for (let round = 0; round < 300; round++) {
    keyed = round % 3 === 0 ? () => random() < 0.7 : () => true
    // Repeated ids within the base and within a delta on purpose: the order rules must still match.
    const base: SceneObject<El> = {
      formatVersion: 2,
      elements: Array.from({ length: int(8) }, element),
      appState: { viewBackgroundColor: '#b' },
      files: { f1: { id: 'f1', mimeType: 'image/png', created: 1 } },
      fileIds: ['f1'],
    }
    const deltas: SceneDelta<El>[] = Array.from({ length: 1 + int(6) }, (_, index) => ({
      id: `d${int(4)}${index}`,
      createdAt: int(4),
      body: {
        elements: Array.from({ length: int(5) }, element),
        ...(random() < 0.5
          ? { appState: { viewBackgroundColor: `#${index}`, theme: random() < 0.5 ? 'dark' : 'light' } }
          : {}),
        files: random() < 0.5 ? { [files[int(3)]]: { id: 'x', mimeType: 'image/png', created: index } } : {},
        fileIds: [],
      },
    }))
    const expected = server.foldDeltas(
      base,
      deltas.map((delta) => ({ ...delta, createdAtMs: delta.createdAt })),
      0, // no tombstone pruned: the store adopts only then
    )
    assert.deepStrictEqual(compactDeltas(base, deltas), expected, `round ${round}`)
  }
})
