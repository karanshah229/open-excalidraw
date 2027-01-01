// Unit tests: CloudSceneStore save guards, CAS conflicts, retries and files (in-memory backend).
import assert from 'node:assert/strict'
import test from 'node:test'
import { CloudSceneStore } from '../../apps/whiteboard/src/features/board-core/cloud-scene-store'
import { DAY_MS, decodeSceneObject, fileObjectPath } from '../../apps/whiteboard/src/features/board-core/format'
import { ManualConnectivity, systemClock } from '../../apps/whiteboard/src/features/board-core/runtime'
import { readHeadScene } from '../../apps/whiteboard/src/features/board-core/scene-reader-core'
import type { BoardScene } from '../../apps/whiteboard/src/features/board-core/board-session'
import { MemoryCloudBackend, el, sleep, waitFor, type El } from './fakes'

/** The default sort order (UTF-16 code units), written out. */
const byCodeUnit = (a: string, b: string): number => Number(a > b) - Number(a < b)

const fast = { debounceMs: 20, conflictBaseMs: 1, retryBaseMs: 20, retryMaxMs: 50 }
/**
 * Tests of the full-write path itself (CAS, conflicts, uploads, orphan clean-up, cadence) keep delta
 * writes off: with deltas (the default) a plain edit never moves the head. delta-saves.test.ts covers
 * the delta path.
 */
const fullWrites = { ...fast, deltaSaves: false }
const scene = (elements: El[], extra: Partial<BoardScene<El>> = {}): BoardScene<El> => ({
  elements,
  appState: {},
  files: {},
  ...extra,
})
let board = 0
const newBoard = () => `board-${++board}`

async function headScene(backend: MemoryCloudBackend, boardId: string) {
  const head = backend.heads.get(boardId)!
  return decodeSceneObject(backend.objects.get(head.objectPath)!)
}

void test('opening a board writes nothing (B02)', async () => {
  const backend = new MemoryCloudBackend()
  const id = newBoard()
  const store = new CloudSceneStore<El>({ boardId: id, backend, ...fast })
  await store.load()
  await sleep(60)
  assert.equal(backend.calls.commit, 0)
  assert.equal(backend.calls.put, 0)
  assert.equal(store.state$.get().phase, 'idle')
  store.dispose()
})

void test('debounced and single-flight: many edits → one commit; first write binds owner (B06, B20)', async () => {
  const backend = new MemoryCloudBackend()
  const id = newBoard()
  const store = new CloudSceneStore<El>({ boardId: id, backend, ...fast })
  await store.load()
  for (let v = 1; v <= 5; v++) void store.enqueue(scene([el('a', v, v)]))
  await waitFor(() => !store.hasPending && store.state$.get().phase === 'idle' && backend.heads.has(id))
  assert.equal(backend.calls.commit, 1)
  assert.equal(backend.heads.get(id)!.revision, 1)
  assert.equal(backend.heads.get(id)!.ownerId, 'user-a')
  assert.equal((await headScene(backend, id)).elements[0].version, 5)
  store.dispose()
})

void test('an older acknowledgement never clears a newer pending edit (B07)', async () => {
  const backend = new MemoryCloudBackend()
  const id = newBoard()
  const store = new CloudSceneStore<El>({ boardId: id, backend, ...fullWrites })
  await store.load()
  let release!: () => void
  backend.commitGate = new Promise((resolve) => (release = resolve))
  const first = store.enqueue(scene([el('a', 1, 1)]), { immediate: true })
  await waitFor(() => backend.calls.commit === 1)
  void store.enqueue(scene([el('a', 2, 1)])) // edit while the first save is in flight
  backend.commitGate = null
  release()
  await first
  assert.equal(store.hasPending, true, 'newer edit still pending after the older ack')
  await waitFor(() => !store.hasPending && store.state$.get().phase === 'idle')
  assert.equal(backend.heads.get(id)!.revision, 2)
  assert.equal((await headScene(backend, id)).elements[0].version, 2)
  store.dispose()
})

void test('concurrent writers converge via CAS conflict → merge → retry; failed uploads deleted (B16)', async () => {
  const backend = new MemoryCloudBackend()
  const id = newBoard()
  const a = new CloudSceneStore<El>({ boardId: id, backend, ...fullWrites })
  const b = new CloudSceneStore<El>({ boardId: id, backend, ...fullWrites })
  await Promise.all([a.load(), b.load()])
  await Promise.all([
    a.enqueue(scene([el('from-a', 1, 1), el('shared', 2, 50)]), { immediate: true }),
    b.enqueue(scene([el('from-b', 1, 1), el('shared', 2, 10)]), { immediate: true }),
  ])
  const final = await headScene(backend, id)
  assert.deepEqual(final.elements.map((e) => e.id).sort(byCodeUnit), ['from-a', 'from-b', 'shared'])
  assert.equal(final.elements.find((e) => e.id === 'shared')!.versionNonce, 10, 'tie → lower nonce')
  assert.equal(backend.heads.get(id)!.revision, 2)
  assert.ok(backend.calls.delete >= 1, 'conflicting upload deleted')
  assert.equal(backend.sceneObjectCount(id), 2, 'no orphan objects (revision 1 and 2 only)')
  a.dispose()
  b.dispose()
})

void test('a CAS race the rules report as permission-denied is a conflict, not a block', async () => {
  const backend = new MemoryCloudBackend()
  backend.denyStaleCommits = true
  const id = newBoard()
  const a = new CloudSceneStore<El>({ boardId: id, backend, ...fullWrites })
  const b = new CloudSceneStore<El>({ boardId: id, backend, ...fullWrites })
  await Promise.all([a.load(), b.load()])
  await Promise.all([
    a.enqueue(scene([el('from-a', 1, 1)]), { immediate: true }),
    b.enqueue(scene([el('from-b', 1, 1)]), { immediate: true }),
  ])
  assert.deepEqual((await headScene(backend, id)).elements.map((e) => e.id).sort(byCodeUnit), ['from-a', 'from-b'])
  assert.equal(backend.heads.get(id)!.revision, 2)
  assert.notEqual(a.state$.get().phase, 'blocked')
  assert.notEqual(b.state$.get().phase, 'blocked')
  a.dispose()
  b.dispose()
})

void test('a lost CAS race stays a conflict even when server reads lag (no permanent block)', async () => {
  const backend = new MemoryCloudBackend()
  backend.denyStaleCommits = true
  const id = newBoard()
  const a = new CloudSceneStore<El>({ boardId: id, backend, ...fullWrites })
  const b = new CloudSceneStore<El>({ boardId: id, backend, ...fullWrites })
  await Promise.all([a.load(), b.load()])
  // Every listener-servable read keeps answering the empty base, as a lagging head listener did on
  // real dev; only the strongly consistent read sees the winner's commit.
  backend.staleHeadReads = { head: null, count: 50 }
  await Promise.all([
    a.enqueue(scene([el('from-a', 1, 1)]), { immediate: true }),
    b.enqueue(scene([el('from-b', 1, 1)]), { immediate: true }),
  ])
  await waitFor(() => !a.hasPending && !b.hasPending, 5000, 'both saved')
  assert.deepEqual((await headScene(backend, id)).elements.map((e) => e.id).sort(byCodeUnit), ['from-a', 'from-b'])
  assert.notEqual(a.state$.get().phase, 'blocked')
  assert.notEqual(b.state$.get().phase, 'blocked')
  a.dispose()
  b.dispose()
})

void test('a lost commit reply neither loses nor duplicates content (B17)', async () => {
  const backend = new MemoryCloudBackend()
  const id = newBoard()
  const store = new CloudSceneStore<El>({ boardId: id, backend, ...fast })
  await store.load()
  backend.loseReplies = 1
  void store.enqueue(scene([el('a', 1, 1)]), { immediate: true })
  await waitFor(() => !store.hasPending && store.state$.get().phase === 'idle', 3000, 'converged')
  assert.equal(backend.heads.get(id)!.revision, 1, 'no duplicate revision')
  assert.equal(backend.objects.has(backend.heads.get(id)!.objectPath), true, 'committed object kept')
  assert.equal((await headScene(backend, id)).elements.length, 1)
  store.dispose()
})

void test('offline: status offline with retry, edits kept, saved once online (B12)', async () => {
  const backend = new MemoryCloudBackend()
  const connectivity = new ManualConnectivity(true)
  const id = newBoard()
  const store = new CloudSceneStore<El>({ boardId: id, backend, connectivity, ...fast })
  await store.load()
  backend.offline = true
  void store.enqueue(scene([el('a', 1, 1)]), { immediate: true })
  await waitFor(() => store.state$.get().phase === 'offline')
  assert.ok(store.state$.get().retryAt! > Date.now() - 10)
  assert.equal(store.state$.get().pending, true)
  backend.offline = false
  await waitFor(() => backend.heads.has(id) && !store.hasPending, 3000, 'retry succeeded')
  store.dispose()
})

void test('permission denied is terminal until resume (B79)', async () => {
  const backend = new MemoryCloudBackend()
  const id = newBoard()
  const store = new CloudSceneStore<El>({ boardId: id, backend, ...fast })
  await store.load()
  backend.deny = true
  void store.enqueue(scene([el('a', 1, 1)]), { immediate: true })
  await waitFor(() => store.state$.get().phase === 'blocked')
  const commits = backend.calls.commit
  await sleep(120)
  assert.equal(backend.calls.commit, commits, 'no retry loop on denial')
  backend.deny = false
  store.resume()
  await waitFor(() => backend.heads.has(id) && !store.hasPending)
  store.dispose()
})

void test('never saves without a downloaded base; a placeholder never overwrites the cloud (B10)', async () => {
  const backend = new MemoryCloudBackend()
  const id = newBoard()
  const seed = new CloudSceneStore<El>({ boardId: id, backend, ...fast })
  await seed.load()
  await seed.enqueue(scene([el('real-1', 1, 1), el('real-2', 1, 1)]), { immediate: true })
  seed.dispose()

  backend.offline = true
  const store = new CloudSceneStore<El>({ boardId: id, backend, ...fast })
  await assert.rejects(store.load())
  assert.equal(store.state$.get().hasBase, false)
  void store.enqueue(scene([el('offline-new', 1, 1)]), { immediate: true })
  await waitFor(() => store.state$.get().phase === 'offline')
  assert.equal(backend.heads.get(id)!.revision, 1)
  assert.equal(backend.deltas.get(id)?.size ?? 0, 0, 'nothing saved without a base')
  backend.offline = false
  await waitFor(() => !store.hasPending && store.state$.get().phase === 'idle')
  // The persisted scene (head object plus pending deltas) keeps the cloud elements.
  const ids = (await readHeadScene<El>(backend, id))!.scene.elements.map((e) => e.id).sort(byCodeUnit)
  assert.deepEqual(ids, ['offline-new', 'real-1', 'real-2'], 'cloud elements preserved')
  store.dispose()
})

void test('adopting a newer head keeps pending local edits and merges them (B09, B19)', async () => {
  const backend = new MemoryCloudBackend()
  const id = newBoard()
  const remotes: string[][] = []
  const a = new CloudSceneStore<El>({ boardId: id, backend, ...fast, debounceMs: 200 })
  const b = new CloudSceneStore<El>({ boardId: id, backend, ...fast })
  await Promise.all([a.load(), b.load()])
  const aWithRemote = new CloudSceneStore<El>({
    boardId: id,
    backend,
    ...fast,
    debounceMs: 200,
    onRemoteHead: ({ scene: s }) => remotes.push(s.elements.map((e) => e.id)),
  })
  await aWithRemote.load()
  void aWithRemote.enqueue(scene([el('local', 1, 1)])) // pending (debounced 200 ms)
  await b.enqueue(scene([el('remote', 1, 1)]), { immediate: true })
  aWithRemote.notifyHead(backend.heads.get(id)!)
  await waitFor(() => remotes.length === 1)
  assert.deepEqual(remotes[0], ['remote'])
  assert.equal(aWithRemote.hasPending, true, 'pending edit kept')
  await waitFor(() => !aWithRemote.hasPending && aWithRemote.state$.get().phase === 'idle')
  assert.deepEqual(
    (await readHeadScene<El>(backend, id))!.scene.elements.map((e) => e.id).sort(byCodeUnit),
    ['local', 'remote'],
  )
  for (const s of [a, b, aWithRemote]) s.dispose()
})

void test('tombstones older than the horizon are dropped at save time; no endless save loop (B17, B25)', async () => {
  const backend = new MemoryCloudBackend()
  const id = newBoard()
  const store = new CloudSceneStore<El>({ boardId: id, backend, ...fast })
  await store.load()
  const old = el('old', 5, 1, { isDeleted: true, updated: Date.now() - 31 * DAY_MS })
  await store.enqueue(scene([el('a', 1, 1), old]), { immediate: true })
  assert.deepEqual(
    (await headScene(backend, id)).elements.map((e) => e.id),
    ['a'],
  )
  // Saving the same local scene again (it still holds the old tombstone) is a no-op.
  await store.enqueue(scene([el('a', 1, 1), old]), { immediate: true })
  assert.equal(backend.heads.get(id)!.revision, 1)
  store.dispose()
})

void test('image files upload once, metadata only in the object, bytes hydrated on load (B82, B83, B85)', async () => {
  const backend = new MemoryCloudBackend()
  const id = newBoard()
  const dataURL = 'data:image/png;base64,AAECAwQ='
  const file = { id: 'f1', mimeType: 'image/png', dataURL, created: 1 }
  const store = new CloudSceneStore<El>({ boardId: id, backend, ...fullWrites })
  await store.load()
  await store.enqueue(scene([el('img', 1, 1, { fileId: 'f1' })], { files: { f1: file } }), { immediate: true })
  assert.ok(backend.objects.has(fileObjectPath(id, 'f1')))
  const object = await headScene(backend, id)
  assert.deepEqual(object.fileIds, ['f1'])
  assert.equal('dataURL' in object.files.f1, false)
  const putsBefore = backend.calls.put
  await store.enqueue(scene([el('img', 2, 1, { fileId: 'f1', x: 50 })], { files: { f1: file } }), { immediate: true })
  assert.equal(backend.calls.put - putsBefore, 1, 'moving an image uploads only the scene object')
  // Deleted image element keeps its file for undo
  await store.enqueue(scene([el('img', 3, 1, { fileId: 'f1', isDeleted: true })], { files: { f1: file } }), {
    immediate: true,
  })
  assert.deepEqual((await headScene(backend, id)).fileIds, ['f1'])
  store.dispose()

  const reader = new CloudSceneStore<El>({ boardId: id, backend, ...fullWrites })
  const loaded = await reader.load()
  assert.equal(loaded.scene.files.f1.dataURL, dataURL)
  const gets = backend.calls.get
  const knownReader = new CloudSceneStore<El>({ boardId: id, backend, ...fullWrites, knownFiles: () => ({ f1: file }) })
  await knownReader.load()
  assert.equal(backend.calls.get - gets, 1, 'known bytes reused: only the scene object downloaded')
  reader.dispose()
  knownReader.dispose()
})

void test('an .ico image uploads under the type the Storage rules accept (Linux and macOS report another one)', async () => {
  const backend = new MemoryCloudBackend()
  const id = newBoard()
  const mimeType = 'image/vnd.microsoft.icon'
  const file = { id: 'f1', mimeType, dataURL: `data:${mimeType};base64,AAEC`, created: 1 }
  const store = new CloudSceneStore<El>({ boardId: id, backend, ...fullWrites })
  await store.load()
  await store.enqueue(scene([el('img', 1, 1, { fileId: 'f1' })], { files: { f1: file } }), { immediate: true })
  assert.equal(backend.contentTypes.get(fileObjectPath(id, 'f1')), 'image/x-icon')
  store.dispose()
})

void test('an image swept during a long offline stretch is re-uploaded before the head commit (orphan grace)', async () => {
  const backend = new MemoryCloudBackend()
  const id = newBoard()
  let offset = 0
  const clock = { ...systemClock, now: () => Date.now() + offset }
  const store = new CloudSceneStore<El>({ boardId: id, backend, clock, ...fast })
  await store.load()
  const file = { id: 'f9', mimeType: 'image/png', dataURL: 'data:image/png;base64,AAEC', created: 1 }
  backend.failCommits = 1
  void store.enqueue(scene([el('img', 1, 1, { fileId: 'f9' })], { files: { f9: file } }), { immediate: true })
  await waitFor(() => store.state$.get().phase === 'offline', 3000, 'first commit failed')
  assert.ok(backend.objects.has(fileObjectPath(id, 'f9')), 'image uploaded before the failed commit')
  backend.objects.delete(fileObjectPath(id, 'f9')) // swept as an orphan
  offset = 13 * 60 * 60 * 1000
  await store.flush()
  await waitFor(() => !store.hasPending && backend.heads.has(id), 3000, 'saved')
  assert.ok(backend.objects.has(fileObjectPath(id, 'f9')), 'image re-uploaded')
  store.dispose()
})

void test('a save captured for one user is never written under another (B08)', async () => {
  const backend = new MemoryCloudBackend()
  const id = newBoard()
  const store = new CloudSceneStore<El>({ boardId: id, backend, ...fast })
  await store.load()
  backend.currentUid = 'user-b'
  void store.enqueue(scene([el('a', 1, 1)]), { immediate: true })
  await sleep(80)
  assert.equal(backend.heads.has(id), false)
  store.dispose()
})

void test('a head whose object the checkpoint trigger already deleted moves on to the current head', async () => {
  const backend = new MemoryCloudBackend()
  const id = newBoard()
  const writer = new CloudSceneStore<El>({ boardId: id, backend, ...fullWrites })
  await writer.load()
  void writer.enqueue(scene([el("a")]))
  await waitFor(() => backend.heads.get(id)?.revision === 1)
  const stale = backend.heads.get(id)!
  void writer.enqueue(scene([el("a"), el("b", 1, 2)]))
  await waitFor(() => backend.heads.get(id)?.revision === 2)
  // The trigger deleted revision 1's object (not kept as a version) before this reader fetched it.
  backend.objects.delete(stale.objectPath)
  const { readCurrentObject } = await import('../../apps/whiteboard/src/features/board-core/cloud-scene-store')
  const loaded = await readCurrentObject<El>(backend, id, stale)
  assert.equal(loaded.head.revision, 2)
  assert.deepEqual(loaded.object.elements.map((e) => e.id).sort(byCodeUnit), ['a', 'b'])
  // A head listener delivering the stale head adopts the current one instead of failing.
  const reader = new CloudSceneStore<El>({ boardId: id, backend, ...fullWrites })
  reader.notifyHead(stale)
  await waitFor(() => reader.state$.get().revision === 2)
  // The current head's own object missing is a real error.
  backend.objects.delete(backend.heads.get(id)!.objectPath)
  await assert.rejects(readCurrentObject<El>(backend, id, backend.heads.get(id)!), /object-not-found/)
  writer.dispose()
  reader.dispose()
})

// ---- Save cadence (dev stress 2026-11-27, finding 5) ----

void test('a continuous edit stream with no debounce pause still commits within the maximum wait', async () => {
  const backend = new MemoryCloudBackend()
  const id = newBoard()
  const store = new CloudSceneStore<El>({ boardId: id, backend, ...fullWrites, debounceMs: 60, maxWaitMs: 150, minIntervalMs: 100 })
  await store.load()
  // An edit every 15 ms for 750 ms: never a 60 ms pause, like drawing (onChange about every frame).
  const streamStart = Date.now()
  for (let i = 1; i <= 50; i++) {
    void store.enqueue(scene([el('stroke', i, i)]))
    await sleep(15)
  }
  const duringStream = backend.calls.commit
  // A loaded machine stretches the stream (and may open debounce pauses): bound by its real length,
  // at most one save per minimum interval, which is still far fewer than one per edit.
  const allowed = Math.ceil((Date.now() - streamStart) / 100) + 1
  assert.ok(duringStream >= 2, `saved during the stream (${duringStream} commits)`)
  assert.ok(duringStream <= Math.min(allowed, 25), `coalesced, not one save per edit (${duringStream} commits, at most ${allowed})`)
  await waitFor(() => !store.hasPending && store.state$.get().phase === 'idle', 3000, 'settled')
  assert.equal((await headScene(backend, id)).elements[0].version, 50, 'the last edit is saved')
  store.dispose()
})

void test('edits made during a save do not chain the next save back-to-back: it waits the minimum interval', async () => {
  const backend = new MemoryCloudBackend()
  const id = newBoard()
  const puts: number[] = []
  const put = backend.putObject.bind(backend)
  backend.putObject = async (path: string, bytes: Uint8Array) => {
    if (path.includes('/scenes/')) puts.push(Date.now())
    return put(path, bytes)
  }
  const store = new CloudSceneStore<El>({ boardId: id, backend, ...fullWrites, debounceMs: 10, maxWaitMs: 50, minIntervalMs: 400 })
  await store.load()
  // The interval runs from a save's start (state 'saving'), not its upload, which comes after
  // packing and starts later on a loaded machine.
  const starts: number[] = []
  let saving = false
  store.state$.subscribe((state) => {
    if (state.phase === 'saving' && !saving) starts.push(Date.now())
    saving = state.phase === 'saving'
  })
  let release!: () => void
  backend.commitGate = new Promise((resolve) => (release = resolve))
  void store.enqueue(scene([el('a', 1, 1)]))
  await waitFor(() => puts.length === 1, 2000, 'first save uploading')
  void store.enqueue(scene([el('a', 2, 2)])) // arrives while the first save is in flight
  await sleep(100)
  backend.commitGate = null
  release()
  await waitFor(() => puts.length === 2 && !store.hasPending && store.state$.get().phase === 'idle', 3000, 'second save')
  assert.equal(starts.length, 2, 'two saves')
  assert.ok(starts[1] - starts[0] >= 395, `second save started ${starts[1] - starts[0]} ms after the first (minimum 400)`)
  assert.equal((await headScene(backend, id)).elements[0].version, 2)
  store.dispose()
})

void test('flush saves pending edits at once, ignoring the interval (pagehide, close warning B67)', async () => {
  const backend = new MemoryCloudBackend()
  const id = newBoard()
  const store = new CloudSceneStore<El>({ boardId: id, backend, ...fullWrites, debounceMs: 10, maxWaitMs: 50, minIntervalMs: 5000 })
  await store.load()
  await store.enqueue(scene([el('a', 1, 1)]))
  void store.enqueue(scene([el('a', 2, 2)]))
  assert.equal(store.state$.get().pending, true, 'pending while waiting for the interval')
  const started = Date.now()
  await store.flush()
  assert.ok(Date.now() - started < 1000, 'flush did not wait for the interval')
  assert.equal(store.state$.get().pending, false)
  assert.equal((await headScene(backend, id)).elements[0].version, 2)

  // A flush during an in-flight save also saves the newer edits before it resolves.
  let release!: () => void
  backend.commitGate = new Promise((resolve) => (release = resolve))
  void store.enqueue(scene([el('a', 3, 3)]), { immediate: true })
  await waitFor(() => backend.calls.commit === 3, 2000, 'third save committing')
  void store.enqueue(scene([el('a', 4, 4)]))
  const flushed = store.flush()
  backend.commitGate = null
  release()
  await flushed
  assert.equal(store.state$.get().pending, false)
  assert.equal((await headScene(backend, id)).elements[0].version, 4)
  store.dispose()
})

// ---- CAS as one write (finding 8): a lost race surfaces as a rules denial ----

void test('a CAS denial whose re-read still shows the old head (stale server read) is re-checked, not a block', async () => {
  const backend = new MemoryCloudBackend()
  backend.denyStaleCommits = true
  const id = newBoard()
  const store = new CloudSceneStore<El>({ boardId: id, backend, ...fullWrites })
  await store.load()
  await store.enqueue(scene([el('mine', 1, 1)]), { immediate: true })
  const base = structuredClone(backend.heads.get(id)!)
  // Another writer commits revision 2 first; our CAS on revision 1 is denied by the rules, and the
  // first server read after the denial still answers revision 1.
  const other = new CloudSceneStore<El>({ boardId: id, backend, ...fullWrites })
  await other.load()
  await other.enqueue(scene([el('theirs', 1, 1)]), { immediate: true })
  const stale = { head: base, count: 0 }
  const commit = backend.commitHead.bind(backend)
  backend.commitHead = async (...args: Parameters<MemoryCloudBackend['commitHead']>) => {
    try {
      return await commit(...args)
    } catch (error) {
      stale.count = 1 // the read right after this denial is stale
      backend.staleHeadReads = stale
      throw error
    }
  }
  // Before the re-check, this denial blocked the store and the save never resolved.
  await Promise.race([store.enqueue(scene([el('mine', 2, 2)]), { immediate: true }), sleep(3000)])
  assert.notEqual(store.state$.get().phase, 'blocked', 'a lost race is never a block')
  assert.equal(store.state$.get().pending, false)
  const head = await headScene(backend, id)
  assert.deepEqual(head.elements.map((e) => `${e.id}@${e.version}`).sort(byCodeUnit), ['mine@2', 'theirs@1'])
  assert.equal(backend.heads.get(id)!.revision, 3)
  store.dispose()
  other.dispose()
})

// ---- Contention (backlog items 12, 13) ----

/** Holds `putObject` for scene objects of `boardId` until released; counts them. */
function gatePuts(backend: MemoryCloudBackend) {
  const put = backend.putObject.bind(backend)
  const gate = { held: [] as Array<() => void>, puts: [] as string[], enabled: true }
  backend.putObject = async (path: string, bytes: Uint8Array) => {
    gate.puts.push(path)
    if (gate.enabled && path.includes('/scenes/')) await new Promise<void>((resolve) => gate.held.push(resolve))
    return put(path, bytes)
  }
  return gate
}

const watch = (backend: MemoryCloudBackend, id: string, store: CloudSceneStore<El>) =>
  backend.watchHead(id, (head) => store.notifyHead(head))

void test('a newer head announced during the upload: no commit attempt for it, the upload is deleted, edits merge onto the new head', async () => {
  const backend = new MemoryCloudBackend()
  const id = newBoard()
  const a = new CloudSceneStore<El>({ boardId: id, backend, ...fullWrites })
  const b = new CloudSceneStore<El>({ boardId: id, backend, ...fullWrites })
  await Promise.all([a.load(), b.load()])
  const unwatch = watch(backend, id, a)
  const gate = gatePuts(backend)
  const saved = a.enqueue(scene([el('from-a', 1, 1)]), { immediate: true })
  await waitFor(() => gate.held.length === 1, 2000, 'a uploading')
  const abandoned = gate.puts[0]
  gate.enabled = false
  await b.enqueue(scene([el('from-b', 1, 1)]), { immediate: true }) // b wins revision 1
  const commitsBefore = backend.calls.commit
  await saved
  gate.held.splice(0).forEach((release) => release()) // the abandoned upload lands late
  await waitFor(() => !backend.objects.has(abandoned), 2000, 'abandoned upload deleted')
  assert.equal(backend.calls.commit - commitsBefore, 1, 'one commit: never a CAS for the stale upload')
  assert.equal(backend.heads.get(id)!.revision, 2)
  assert.deepEqual((await headScene(backend, id)).elements.map((e) => e.id).sort(byCodeUnit), ['from-a', 'from-b'])
  assert.equal(backend.sceneObjectCount(id), 2, 'only committed objects remain (revision 1 kept as a version by the fake)')
  unwatch()
  a.dispose()
  b.dispose()
})

void test('edits already in the newer head (a peer committed what it saw live) are not uploaded again', async () => {
  const backend = new MemoryCloudBackend()
  const id = newBoard()
  const a = new CloudSceneStore<El>({ boardId: id, backend, ...fast })
  const b = new CloudSceneStore<El>({ boardId: id, backend, ...fast })
  await Promise.all([a.load(), b.load()])
  const unwatch = watch(backend, id, a)
  const gate = gatePuts(backend)
  const shared = el('shared', 2, 5)
  const saved = a.enqueue(scene([shared]), { immediate: true })
  await waitFor(() => gate.held.length === 1, 2000, 'a uploading')
  gate.enabled = false
  await b.enqueue(scene([{ ...shared }]), { immediate: true })
  const puts = gate.puts.length
  await saved
  gate.held.splice(0).forEach((release) => release())
  assert.equal(gate.puts.length, puts, 'no second upload: the head already has the content')
  assert.equal(backend.heads.get(id)!.revision, 1)
  assert.equal(a.hasPending, false)
  unwatch()
  a.dispose()
  b.dispose()
})

void test('a commit that failed before applying leaves no orphan once its revision is taken by our retry (B17 kept)', async () => {
  const backend = new MemoryCloudBackend()
  const id = newBoard()
  const store = new CloudSceneStore<El>({ boardId: id, backend, ...fullWrites })
  await store.load()
  backend.failCommits = 1 // unavailable before applying: outcome unknown to the client
  await waitForSave(store, scene([el('a', 1, 1)]))
  assert.equal(backend.heads.get(id)!.revision, 1)
  await waitFor(() => backend.sceneObjectCount(id) === 1, 2000, 'lost attempt deleted')
  assert.equal(backend.objects.has(backend.heads.get(id)!.objectPath), true)
  // A lost reply whose commit applied is still recognised and never deleted (B17).
  backend.loseReplies = 1
  await waitForSave(store, scene([el('a', 2, 2)]))
  assert.equal(backend.heads.get(id)!.revision, 2)
  assert.equal(backend.objects.has(backend.heads.get(id)!.objectPath), true)
  store.dispose()
})

async function waitForSave(store: CloudSceneStore<El>, value: BoardScene<El>) {
  void store.enqueue(value, { immediate: true })
  await waitFor(() => !store.hasPending && store.state$.get().phase === 'idle', 3000, 'saved')
}

void test('an upload finished after the session was disposed is deleted, never committed (B08)', async () => {
  const backend = new MemoryCloudBackend()
  const id = newBoard()
  const store = new CloudSceneStore<El>({ boardId: id, backend, ...fast })
  await store.load()
  const gate = gatePuts(backend)
  void store.enqueue(scene([el('a', 1, 1)]), { immediate: true })
  await waitFor(() => gate.held.length === 1, 2000, 'uploading')
  store.dispose()
  gate.held.splice(0).forEach((release) => release())
  await waitFor(() => backend.calls.delete === 1, 2000, 'own upload deleted')
  assert.equal(backend.calls.commit, 0)
  assert.equal(backend.sceneObjectCount(id), 0)
})

void test('writers that lost a CAS race retry with full jitter, and still converge', async () => {
  const backend = new MemoryCloudBackend()
  const id = newBoard()
  const delays: number[] = []
  const clock = { ...systemClock, setTimeout: (fn: () => void, ms: number) => (delays.push(ms), systemClock.setTimeout(fn, ms)) }
  const stores = Array.from({ length: 4 }, () =>
    new CloudSceneStore<El>({ boardId: id, backend, ...fullWrites, conflictBaseMs: 40, clock }),
  )
  await Promise.all(stores.map((s) => s.load()))
  await Promise.all(stores.map((s, i) => s.enqueue(scene([el(`w${i}`, 1, 1)]), { immediate: true })))
  assert.deepEqual((await headScene(backend, id)).elements.map((e) => e.id).sort(byCodeUnit), ['w0', 'w1', 'w2', 'w3'])
  const jitters = delays.filter((ms) => ms <= 40 * 8 && ms !== 0)
  assert.ok(new Set(jitters).size > 1 || jitters.length <= 1, `jittered retries ${jitters}`)
  stores.forEach((s) => s.dispose())
})
