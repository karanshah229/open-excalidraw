// Unit tests: readers apply pending deltas (delta saves phase 2, docs/rework/delta-saves-design.md
// §4.1, §4.5): the session's load, live deltas, deletions after a compaction, compaction heads,
// recovery, readHeadScene and the presentation's change feed (in-memory backend).
import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import type {
  BoardScene,
  BoardSession,
  RemoteSceneUpdate,
} from '../../apps/whiteboard/src/features/board-core/board-session'
import { CloudSceneStore } from '../../apps/whiteboard/src/features/board-core/cloud-scene-store'
import { decodeSceneObject, type SceneObject } from '../../apps/whiteboard/src/features/board-core/format'
import { MemoryKeyValueBackend } from '../../apps/whiteboard/src/features/board-core/local-scene-store'
import { ManualConnectivity } from '../../apps/whiteboard/src/features/board-core/runtime'
import { readHeadScene, watchHeadScene } from '../../apps/whiteboard/src/features/board-core/scene-reader-core'
import { DeltaSet, foldDeltas, type SceneDelta } from '../../apps/whiteboard/src/features/board-core/scene-deltas'
import {
  createV2BoardSession,
  type V2BoardSessionOptions,
} from '../../apps/whiteboard/src/features/board-core/v2-board-session'
import { MemoryCloudBackend, el, manualActivity, sleep, waitFor, type El } from './fakes'

const fast = { debounceMs: 20, conflictBaseMs: 1, retryBaseMs: 20, retryMaxMs: 60 }
let n = 0
const newBoard = () => `dboard-${++n}`
const byCodeUnit = (a: string, b: string): number => Number(a > b) - Number(a < b)
const ids = (elements: readonly { id: string }[]) => elements.map((element) => element.id).sort(byCodeUnit)

/** A board whose head (revision 1) holds `elements`. */
async function seeded(backend: MemoryCloudBackend, elements: El[], appState: Record<string, unknown> = {}) {
  const boardId = newBoard()
  const writer = new CloudSceneStore<El>({ boardId, backend, ...fast })
  await writer.load()
  await writer.enqueue({ elements, appState, files: {} }, { immediate: true })
  writer.dispose()
  return boardId
}

function open(backend: MemoryCloudBackend, boardId: string, overrides: Partial<V2BoardSessionOptions<El>> = {}) {
  const remotes: RemoteSceneUpdate<El>[] = []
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
    cloudOptions: fast,
    ...overrides,
  })
  session.remote$.subscribe((update) => update && remotes.push(update))
  return { session, remotes, connectivity }
}

/** The session's view of the editor's scene (what it merged remote updates into). */
const view = (session: BoardSession<El>) => (session as unknown as { view: { scene: BoardScene<El> } }).view.scene
const byId = (session: BoardSession<El>, id: string) => view(session).elements.find((element) => element.id === id)
const clean = (session: BoardSession<El>) => session.status$.get().kind === 'synced' && !session.status$.get().pending

void test('open: the scene is the base merged with every pending delta; nothing is saved', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1), el('b', 1, 1)])
  await backend.putDelta(boardId, 's1-1', { elements: [el('b', 2, 1, { x: 50 }), el('c', 1, 1)] })
  await backend.putDelta(boardId, 's1-2', { elements: [el('a', 1, 1, { isDeleted: true, version: 3 })] })
  const commits = backend.calls.commit
  const { session } = open(backend, boardId)
  const loaded = await session.load()
  assert.deepEqual(ids(loaded.scene.elements), ['a', 'b', 'c'])
  const scene = new Map(loaded.scene.elements.map((element) => [element.id, element]))
  assert.equal(scene.get('b')!.x, 50, 'the delta copy wins')
  assert.equal(scene.get('a')!.isDeleted, true, 'a deletion carried by a delta applies')
  assert.equal(loaded.pending, false)
  await sleep(60)
  assert.ok(clean(session), 'deltas are persisted content: not pending')
  assert.equal(backend.calls.commit, commits, 'opening writes nothing (B02)')
  session.dispose()
})

void test('a live delta merges by LWW, reaches the editor, and is not saved again', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  const { session, remotes } = open(backend, boardId)
  await session.load()
  const commits = backend.calls.commit
  await backend.putDelta(boardId, 's2-1', { elements: [el('a', 2, 1, { x: 7 }), el('new', 1, 1)] })
  await waitFor(() => byId(session, 'new') !== undefined, 2000, 'delta applied')
  const update = remotes.at(-1)!
  assert.equal(update.source, 'head')
  assert.deepEqual(ids(update.elements), ['a', 'new'], 'only the delta elements are emitted')
  assert.equal(byId(session, 'a')!.x, 7)
  // An older delta copy loses to the view's newer one.
  await backend.putDelta(boardId, 's2-2', { elements: [el('a', 1, 9, { x: -1 })] })
  await sleep(40)
  assert.equal(byId(session, 'a')!.x, 7)
  assert.ok(clean(session))
  assert.equal(backend.calls.commit, commits, 'no save for content already in a delta')
  session.dispose()
})

void test('local pending edits still win over deltas; a save then holds both', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  // Full writes: the end of this test checks the new base object a full write composes.
  const { session } = open(backend, boardId, { cloudOptions: { ...fast, deltaSaves: false } })
  await session.load()
  session.saveLocal({ elements: [el('a', 5, 1, { x: 1 })], appState: {}, files: {} })
  await backend.putDelta(boardId, 's3-1', { elements: [el('a', 4, 1, { x: 2 }), el('b', 1, 1)] })
  await waitFor(() => byId(session, 'b') !== undefined, 2000, 'delta applied')
  assert.equal(byId(session, 'a')!.x, 1, 'the newer local edit stays')
  await waitFor(() => clean(session), 3000, 'saved')
  // The save went before or after the delta arrived; either way the persisted scene has both.
  const read = (await readHeadScene<El>(backend, boardId))!
  assert.deepEqual(ids(read.scene.elements), ['a', 'b'])
  assert.equal(read.scene.elements.find((element) => element.id === 'a')!.x, 1)
  // A save after the delta composes onto base + deltas: the new base holds the delta too.
  session.saveLocal({ elements: [...view(session).elements, el('c', 1, 1)], appState: {}, files: {} })
  await waitFor(() => clean(session) && backend.heads.get(boardId)!.revision >= 2, 3000, 'saved again')
  const head = backend.heads.get(boardId)!
  const object = await decodeSceneObject(backend.objects.get(head.objectPath)!)
  assert.deepEqual(ids(object.elements), ['a', 'b', 'c'])
  session.dispose()
})

void test('a delta deleted after a compaction removes nothing (deletion before the compacted head)', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  await backend.putDelta(boardId, 's4-1', { elements: [el('b', 1, 1)] })
  const { session, remotes } = open(backend, boardId)
  await session.load()
  const commits = backend.calls.commit
  const emitted = remotes.length
  // The compactor commits its head, then deletes; this listener sees the deletion first.
  const watchers = backend.watchers.get(boardId)
  backend.watchers.delete(boardId)
  await backend.compact(boardId)
  await sleep(40)
  assert.ok(byId(session, 'b'), 'content kept although its delta is gone')
  assert.ok(clean(session), 'not dirty: the persisted scene still holds the content')
  if (watchers) backend.watchers.set(boardId, watchers)
  await session.reconcile() // the compacted head now arrives (re-read)
  await sleep(40)
  assert.ok(byId(session, 'b'))
  assert.ok(clean(session))
  assert.deepEqual(
    remotes.slice(emitted).flatMap((update) => update.elements),
    [],
    'no element reached the editor: the content did not change',
  )
  assert.equal(backend.calls.commit, commits, 'nothing saved')
  session.dispose()
})

void test('a compaction head: content unchanged, nothing emitted or saved, folded deltas forgotten', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)], { viewBackgroundColor: '#fff' })
  const { session, remotes } = open(backend, boardId)
  await session.load()
  await backend.putDelta(boardId, 's5-1', { elements: [el('b', 1, 1)], appState: { viewBackgroundColor: '#000' } })
  await backend.putDelta(boardId, 's5-2', { elements: [el('a', 2, 1, { x: 3 })] })
  await waitFor(() => byId(session, 'b') !== undefined && byId(session, 'a')!.x === 3, 2000, 'deltas applied')
  const emitted = remotes.length
  const commits = backend.calls.commit
  const head = await backend.compact(boardId)
  await waitFor(() => session.status$.get().revision === head.revision, 2000, 'compaction head adopted')
  await sleep(40)
  assert.deepEqual(ids(view(session).elements), ['a', 'b'])
  assert.equal(byId(session, 'a')!.x, 3)
  assert.equal(view(session).appState.viewBackgroundColor, '#000')
  assert.ok(clean(session))
  assert.deepEqual(
    remotes.slice(emitted).flatMap((update) => update.elements),
    [],
    'no element reached the editor',
  )
  assert.equal(backend.calls.commit, commits)
  const cloud = (session as unknown as { cloud: { deltas: DeltaSet<El> | null } }).cloud
  assert.equal(cloud.deltas?.size, 0, 'deleted deltas whose content the new base holds are dropped')
  session.dispose()
})

void test('appState comes from the newest delta by createdAt (ties by id), over the base', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)], { viewBackgroundColor: '#base', gridModeEnabled: true })
  // Written out of order: the newest by createdAt wins, not the last written.
  await backend.putDelta(
    boardId,
    'z-late',
    { elements: [], appState: { viewBackgroundColor: '#newest' } },
    { createdAt: 300 },
  )
  await backend.putDelta(
    boardId,
    'a-early',
    { elements: [], appState: { viewBackgroundColor: '#old' } },
    { createdAt: 100 },
  )
  await backend.putDelta(boardId, 'b-tie', { elements: [], appState: { theme: 'dark' } }, { createdAt: 300 })
  const { session } = open(backend, boardId)
  const loaded = await session.load()
  assert.equal(loaded.scene.appState.viewBackgroundColor, '#newest')
  assert.equal(loaded.scene.appState.theme, 'dark')
  assert.equal(loaded.scene.appState.gridModeEnabled, true, 'keys no delta carries stay from the base')
  const read = (await readHeadScene<El>(backend, boardId))!
  assert.deepEqual(read.scene.appState, loaded.scene.appState, 'readHeadScene agrees')
  session.dispose()
})

void test('identical stamps: a delta beats the base, and a newer delta beats an older one', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 2, 5, { x: 1 }), el('b', 2, 5, { x: 1 })])
  await backend.putDelta(
    boardId,
    'd-1',
    { elements: [el('a', 2, 5, { x: 2 }), el('b', 2, 5, { x: 2 })] },
    { createdAt: 10 },
  )
  await backend.putDelta(boardId, 'd-2', { elements: [el('b', 2, 5, { x: 3 })] }, { createdAt: 20 })
  const read = (await readHeadScene<El>(backend, boardId))!
  const scene = new Map(read.scene.elements.map((element) => [element.id, element]))
  assert.equal(scene.get('a')!.x, 2)
  assert.equal(scene.get('b')!.x, 3)
  const { session } = open(backend, boardId)
  const loaded = await session.load()
  assert.equal(loaded.scene.elements.find((element) => element.id === 'b')!.x, 3)
  session.dispose()
})

void test('more than 1,000 pending deltas (trigger never ran): all apply, in order', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('base', 1, 1)])
  for (let i = 0; i < 1100; i++) {
    const body = { elements: [el(`e${i % 300}`, 1 + Math.floor(i / 300), 1, { x: i })], files: {}, fileIds: [] }
    // Node's zlib here (the client decodes any gzip): 1,100 stream encodes would make this test slow.
    await backend.putDelta(boardId, `p-${i}`, body, { notify: false, raw: gzipSync(JSON.stringify(body)) })
  }
  const { session } = open(backend, boardId)
  const started = Date.now()
  const loaded = await session.load()
  console.log(`  load with 1,100 deltas: ${Date.now() - started} ms`)
  assert.equal(loaded.scene.elements.length, 301)
  const scene = new Map(loaded.scene.elements.map((element) => [element.id, element]))
  assert.equal(scene.get('e0')!.x, 900, 'the highest version of e0 (delta 900)')
  assert.equal(scene.get('e299')!.x, 899)
  assert.equal(loaded.pending, false)
  session.dispose()
})

void test('recovery after a reconnect re-reads the head and the deltas (missed events and a missed compaction)', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  await backend.putDelta(boardId, 'r-1', { elements: [el('b', 1, 1)] })
  const { session, connectivity } = open(backend, boardId)
  await session.load()
  connectivity.set(false)
  // While offline: a delta the listener never delivers, then a compaction whose head and deletions
  // are never delivered either.
  await backend.putDelta(boardId, 'r-2', { elements: [el('c', 1, 1)] }, { notify: false })
  const watchers = backend.watchers.get(boardId)
  const deltaWatchers = backend.deltaWatchers.get(boardId)
  backend.watchers.delete(boardId)
  backend.deltaWatchers.delete(boardId)
  await backend.compact(boardId)
  await backend.putDelta(boardId, 'r-3', { elements: [el('d', 1, 1)] }, { notify: false })
  if (watchers) backend.watchers.set(boardId, watchers)
  if (deltaWatchers) backend.deltaWatchers.set(boardId, deltaWatchers)
  const reads = backend.deltaReads
  connectivity.set(true)
  await waitFor(() => session.status$.get().readOnly === null, 2000, 'recovered')
  assert.ok(backend.deltaReads > reads, 'the deltas were re-read')
  assert.deepEqual(ids(view(session).elements), ['a', 'b', 'c', 'd'])
  await sleep(40)
  assert.ok(clean(session))
  session.dispose()
})

void test('a failed delta read on open fails the load online like a failed head read (no partial board)', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  await backend.putDelta(boardId, 'f-1', { elements: [el('b', 1, 1)] })
  backend.failDeltaReads = 1
  const { session } = open(backend, boardId)
  await assert.rejects(session.load())
  assert.equal(session.status$.get().readOnly, 'not-downloaded')
  session.dispose()
  const again = open(backend, boardId)
  assert.deepEqual(ids((await again.session.load()).scene.elements), ['a', 'b'])
  again.session.dispose()
})

void test('prefetched deltas (open path) are used without a second read; images named by deltas load', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  const fileId = 'img-delta'
  backend.objects.set(`boards/${boardId}/files/${fileId}`, new Uint8Array([137, 80, 78, 71]))
  await backend.putDelta(boardId, 'i-1', {
    elements: [el('pic', 1, 1, { type: 'image', fileId })],
    files: { [fileId]: { id: fileId, mimeType: 'image/png', created: 1 } },
    fileIds: [fileId],
  })
  const head = structuredClone(backend.heads.get(boardId)!)
  const deltas = await backend.listDeltas(boardId)
  const reads = backend.deltaReads
  const { session } = open(backend, boardId, { initialHead: () => ({ head, deltas }) })
  const loaded = await session.load()
  assert.equal(backend.deltaReads, reads, 'no second delta read')
  assert.deepEqual(ids(loaded.scene.elements), ['a', 'pic'])
  assert.match(loaded.scene.files[fileId]?.dataURL ?? '', /^data:image\/png;base64,/)
  const read = (await readHeadScene<El>(backend, boardId))!
  assert.match(read.scene.files[fileId]?.dataURL ?? '', /^data:image\/png;base64,/, 'readHeadScene loads it too')
  assert.deepEqual(read.missingFileIds, [])
  session.dispose()
})

void test('readHeadScene applies deltas; a board without a head reads as null', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  await backend.putDelta(boardId, 'h-1', { elements: [el('b', 1, 1)] })
  const read = (await readHeadScene<El>(backend, boardId))!
  assert.deepEqual(ids(read.scene.elements), ['a', 'b'])
  assert.equal(await readHeadScene(backend, 'no-such-board'), null)
})

void test('the presentation feed (watchHeadScene) fires for new heads and deltas, not for deletions', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = await seeded(backend, [el('a', 1, 1)])
  let changes = 0
  const errors: unknown[] = []
  const stop = watchHeadScene(
    backend,
    boardId,
    () => changes++,
    (error) => errors.push(error),
  )
  await waitFor(() => changes === 1, 2000, 'the first head snapshot')
  await backend.putDelta(boardId, 'w-1', { elements: [el('b', 1, 1)] })
  await waitFor(() => changes === 2, 2000, 'delta change')
  const read = (await readHeadScene<El>(backend, boardId))!
  assert.deepEqual(ids(read.scene.elements), ['a', 'b'], 'what the presentation re-reads on that change')
  await backend.compact(boardId, { keepDeltas: true })
  await waitFor(() => changes === 3, 2000, 'head change')
  backend.deleteDeltas(boardId, ['w-1'])
  await sleep(30)
  assert.equal(changes, 3, 'a deletion is no change')
  stop()
  await backend.putDelta(boardId, 'w-2', { elements: [el('c', 1, 1)] })
  await sleep(30)
  assert.equal(changes, 3, 'stopped')
  assert.deepEqual([...errors], []) // a copy: the assertion would narrow `errors` to never[]

  // A board without a head (not migrated yet): no delta listener, so no denial that reads as lost access.
  const denied = backend.deniedDeltaWatches
  const stopHeadless = watchHeadScene(
    backend,
    'not-migrated',
    () => {},
    (error) => errors.push(error),
  )
  await sleep(30)
  assert.equal(backend.deniedDeltaWatches, denied)
  assert.deepEqual(errors, [])
  stopHeadless()
})

void test('a new board (no head yet) starts its delta listener once its first save wrote the head', async () => {
  const backend = new MemoryCloudBackend()
  const boardId = newBoard()
  const { session } = open(backend, boardId)
  await session.load()
  await sleep(30)
  assert.equal(backend.deniedDeltaWatches, 0, 'no listener the rules would deny')
  session.saveLocal({ elements: [el('first', 1, 1)], appState: {}, files: {} })
  await waitFor(() => clean(session) && backend.heads.has(boardId), 3000, 'first save')
  await backend.putDelta(boardId, 'n-1', { elements: [el('from-peer', 1, 1)] })
  await waitFor(() => byId(session, 'from-peer') !== undefined, 2000, 'delta applied')
  assert.equal(backend.deniedDeltaWatches, 0)
  session.dispose()
})

void test('DeltaSet: a list read keeps deltas added after it started; a deleted delta stays until a base holds it', () => {
  const delta = (id: string, elements: El[], createdAt = 1): SceneDelta<El> => ({
    id,
    createdAt,
    body: { elements, files: {}, fileIds: [] },
  })
  const base = (elements: El[]): SceneObject<El> => ({
    formatVersion: 2,
    elements,
    appState: {},
    files: {},
    fileIds: [],
  })
  const set = new DeltaSet<El>()
  set.add([delta('x', [el('x', 1, 1)])])
  const mark = set.mark()
  set.add([delta('y', [el('y', 1, 1)])]) // from the listener, after the list read started
  set.sync([], mark) // the list read: neither listed
  set.prune(base([]))
  assert.deepEqual(ids(set.fold(base([])).elements), ['x', 'y'], 'x waits for a base that holds it')
  set.prune(base([el('x', 1, 1)]))
  assert.equal(set.size, 1, 'x forgotten once a base holds it; y was never deleted')
  // An appState-only delta is kept until the base has its value.
  const state = new DeltaSet<El>()
  state.add([{ id: 's', createdAt: 1, body: { elements: [], appState: { theme: 'dark' }, files: {}, fileIds: [] } }])
  state.markDeleted(['s'])
  state.prune(base([]))
  assert.equal(state.size, 1)
  state.prune({ ...base([]), appState: { theme: 'dark' } })
  assert.equal(state.size, 0)
})

void test('client foldDeltas equals the server fold that compaction writes (randomized)', async () => {
  const root = fileURLToPath(new URL('../..', import.meta.url))
  const server = await import(pathToFileURL(join(root, 'functions', 'src', 'v2', 'merge.ts')).href)
  let seed = 7
  const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
  const int = (max: number) => Math.floor(random() * max)
  const files = ['f1', 'f2', 'f3']
  const element = () => {
    const id = `e${int(8)}`
    const image = random() < 0.3
    return el(id, 1 + int(3), int(3), {
      x: int(50),
      isDeleted: random() < 0.2,
      updated: 1,
      ...(image ? { type: 'image', fileId: files[int(3)] } : {}),
    })
  }
  const uniqueById = (elements: El[]) => [...new Map(elements.map((item) => [item.id, item])).values()]
  for (let round = 0; round < 200; round++) {
    const baseElements = uniqueById(Array.from({ length: int(6) }, element))
    const base: SceneObject<El> = {
      formatVersion: 2,
      elements: baseElements,
      appState: { viewBackgroundColor: '#b' },
      files: { f1: { id: 'f1', mimeType: 'image/png', created: 1 } },
      fileIds: ['f1'],
    }
    const deltas: SceneDelta<El>[] = Array.from({ length: 1 + int(5) }, (_, index) => ({
      id: `d${index}`,
      createdAt: int(4),
      body: {
        elements: uniqueById(Array.from({ length: int(4) }, element)),
        ...(random() < 0.5
          ? { appState: { viewBackgroundColor: `#${index}`, theme: random() < 0.5 ? 'dark' : 'light' } }
          : {}),
        files: random() < 0.5 ? { [files[int(3)]]: { id: 'x', mimeType: 'image/png', created: index } } : {},
        fileIds: [],
      },
    }))
    const client = foldDeltas(base, deltas)
    // nowMs 0: the server prunes no tombstone, as the reader does not.
    const expected = server.foldDeltas(
      base,
      deltas.map((delta) => ({ ...delta, createdAtMs: delta.createdAt })),
      0,
    )
    const sorted = (object: SceneObject<El>) => [...object.elements].sort((a, b) => byCodeUnit(a.id, b.id))
    assert.deepEqual(sorted(client), sorted(expected), `elements, round ${round}`)
    assert.deepEqual(client.appState, expected.appState, `appState, round ${round}`)
    assert.deepEqual(client.files, expected.files, `files, round ${round}`)
    assert.deepEqual(client.fileIds, expected.fileIds, `fileIds, round ${round}`)
  }
})
