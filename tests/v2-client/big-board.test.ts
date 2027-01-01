// Unit tests: per-change cost on big boards (backlog item 11). The session's view index and dirty set
// are maintained per change, with exactly the semantics of the whole-view rebuilds they replace.
import assert from 'node:assert/strict'
import test from 'node:test'
import type { BoardScene } from '../../apps/whiteboard/src/features/board-core/board-session'
import { MemoryKeyValueBackend } from '../../apps/whiteboard/src/features/board-core/local-scene-store'
import {
  VersionGuard,
  contentSignature,
  mergeElements,
  surelySameContent,
} from '../../apps/whiteboard/src/features/board-core/merge'
import { ManualConnectivity } from '../../apps/whiteboard/src/features/board-core/runtime'
import { readHeadScene } from '../../apps/whiteboard/src/features/board-core/scene-reader-core'
import { createV2BoardSession } from '../../apps/whiteboard/src/features/board-core/v2-board-session'
import { ViewIndex } from '../../apps/whiteboard/src/features/board-core/view-index'
import { MemoryCloudBackend, el, manualActivity, waitFor, type El } from './fakes'

/** Deterministic PRNG for the randomized equivalence checks. */
function prng(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return seed / 0x7fffffff
  }
}

function randomElements(random: () => number, count: number, ids: number): El[] {
  return Array.from({ length: count }, () =>
    el(`e${Math.floor(random() * ids)}`, 1 + Math.floor(random() * 4), 1 + Math.floor(random() * 3), {
      x: Math.floor(random() * 3),
    }),
  )
}

const stamps = (elements: readonly El[]) => elements.map((e) => `${e.id}@${e.version}/${e.versionNonce}/${e.x}`)

void test('ViewIndex.applyLocal / applyRemote equal mergeElements, including duplicates and view-only ids', () => {
  const random = prng(42)
  for (let round = 0; round < 400; round++) {
    const view = mergeElements(randomElements(random, Math.floor(random() * 12), 10), [])
    const index = new ViewIndex<El>()
    index.reset(view)
    assert.deepEqual(stamps(index.elements), stamps(view))
    // Some scene elements are the view's own objects (the editor reuses unchanged ones).
    const scene = randomElements(random, Math.floor(random() * 12), 10).map((element) =>
      random() < 0.4 ? (view.find((v) => v.id === element.id) ?? element) : element,
    )
    const byId = new Map(view.map((element) => [element.id, element]))
    const expectedChanged = scene.filter((element) => {
      const old = byId.get(element.id)
      return !old || old.version !== element.version || old.versionNonce !== element.versionNonce
    })
    const changed = index.applyLocal(scene)
    const expected = mergeElements(scene, view)
    assert.deepEqual(stamps(index.elements), stamps(expected), `applyLocal round ${round}`)
    assert.deepEqual(stamps(changed), stamps(expectedChanged), `changed round ${round}`)
    for (const element of expected) assert.equal(index.get(element.id), element)

    const incoming = randomElements(random, Math.floor(random() * 6), 14)
    const before = index.elements
    index.applyRemote(incoming)
    assert.deepEqual(stamps(index.elements), stamps(mergeElements(before, incoming)), `applyRemote round ${round}`)
    assert.equal(before.length <= index.elements.length, true)
  }
})

void test('surelySameContent: true only when content signatures are certainly equal', () => {
  const base = el('a', 1, 1, { points: [[0, 0], [1, 2]], boundElements: [{ id: 'b', type: 'text' }], link: null })
  assert.equal(surelySameContent(base, { ...base }), true, 'shallow copy')
  assert.equal(surelySameContent(base, structuredClone(base)), true, 'deep copy')
  assert.equal(surelySameContent(base, { ...base, version: 9, versionNonce: 5, updated: 1 }), true, 'stamp only')
  assert.equal(surelySameContent(base, { ...base, extra: undefined } as any), true, 'undefined equals missing')
  assert.equal(surelySameContent(base, { ...base, points: [[0, 0], [1, 3]] } as any), false, 'nested change')
  assert.equal(surelySameContent(base, { ...base, isDeleted: true }), false, 'deletion')
  assert.equal(surelySameContent(base, { ...base, link: 'x' } as any), false)
  const { link: _link, ...withoutLink } = base as any
  assert.equal(surelySameContent(base, withoutLink), false, 'missing key with a null value')
  // Whenever it says true, the signatures agree.
  const random = prng(7)
  for (let i = 0; i < 300; i++) {
    const a: any = el('x', 1, 1, { x: Math.floor(random() * 2), points: [[0, Math.floor(random() * 2)]] })
    const b: any = el('x', 2, 2, { x: Math.floor(random() * 2), points: [[0, Math.floor(random() * 2)]] })
    if (surelySameContent(a, b)) assert.equal(contentSignature(a), contentSignature(b))
  }
})

void test('VersionGuard: the first edit after load builds no content signatures for copies of the head', () => {
  let reads = 0
  const nested = { get value() { return (reads++, 1) } }
  const head = Array.from({ length: 500 }, (_, i) => el(`e${i}`, 1, 1, { meta: nested }))
  const guard = new VersionGuard(() => 7)
  guard.observe(head)
  // The editor's copies (restoreElements, snapshots) share nested values with the head.
  const editor = head.map((element) => ({ ...element }))
  assert.equal(guard.normalize(editor).bumped.length, 0)
  assert.equal(reads, 0, 'nested values compared by reference, never serialized')
})

/** Counts `new Map(iterable)` / `new Set(iterable)` over at least `min` entries while `run` runs. */
function countBigCollections(min: number, run: () => void): number {
  const OriginalMap = globalThis.Map
  const OriginalSet = globalThis.Set
  let count = 0
  const size = (iterable: any) => (Array.isArray(iterable) ? iterable.length : 0)
  globalThis.Map = class extends OriginalMap<any, any> {
    constructor(iterable?: any) {
      super(iterable)
      if (size(iterable) >= min) count++
    }
  } as MapConstructor
  globalThis.Set = class extends OriginalSet<any> {
    constructor(iterable?: any) {
      super(iterable)
      if (size(iterable) >= min) count++
    }
  } as SetConstructor
  try {
    run()
  } finally {
    globalThis.Map = OriginalMap
    globalThis.Set = OriginalSet
  }
  return count
}

void test('saveLocal on a big board builds no whole-scene maps per frame; the view, dirty state and saves stay exact', async () => {
  const cloud = new MemoryCloudBackend()
  const boardId = 'big-board-1'
  const options = {
    boardId,
    mode: 'cloud' as const,
    role: 'owner' as const,
    identity: { uid: 'user-a', name: 'A', color: '#f00' },
    ownerUid: 'user-a',
    cloud,
    connectivity: new ManualConnectivity(true),
    activity: manualActivity(),
    cloudOptions: { debounceMs: 20, maxWaitMs: 60, minIntervalMs: 0, conflictBaseMs: 1, retryBaseMs: 20, retryMaxMs: 60 },
    localWriteOptions: { debounceMs: 5, minIntervalMs: 10 },
  }
  const seed = createV2BoardSession<El>({ ...options, local: new MemoryKeyValueBackend() })
  await seed.load()
  const board = Array.from({ length: 3000 }, (_, i) => el(`e${i}`, 1, 1, { x: i }))
  seed.saveLocal({ elements: board, appState: {}, files: {} })
  await seed.flush()
  seed.dispose()

  const session = createV2BoardSession<El>({ ...options, local: new MemoryKeyValueBackend() })
  const loaded = await session.load()
  const canvas: readonly El[] = loaded.scene.elements
  const scene = (elements: El[]): BoardScene<El> => ({ elements, appState: {}, files: {} })
  session.saveLocal(scene([...canvas, el('stroke', 1, 1)])) // first edit
  const stroke: any = el('stroke', 1, 1)
  const big = countBigCollections(1000, () => {
    for (let frame = 2; frame <= 21; frame++) {
      stroke.version = frame
      stroke.versionNonce = frame
      stroke.x = frame
      assert.equal(session.saveLocal(scene([...canvas, stroke])).accepted, true)
    }
    // An echo (nothing changed) is a no-op too.
    assert.equal(session.saveLocal(scene([...canvas, stroke])).accepted, false)
  })
  assert.equal(big, 0, 'no map or set over the whole scene per frame')
  assert.equal(session.status$.get().pending, true)

  // Undo back to the committed scene (stroke gone as a never-persisted tombstone): clean (B66).
  await waitFor(() => session.status$.get().kind === 'synced' && !session.status$.get().pending, 3000, 'stroke saved')
  // The persisted scene (head object plus pending deltas) holds the stroke.
  assert.equal((await readHeadScene<El>(cloud, boardId))!.scene.elements.length, 3001)
  const saves = () => cloud.calls.commit + cloud.calls.createDelta
  const savesBefore = saves()
  const moved = { ...canvas[10], x: -1, version: 2, versionNonce: 9 }
  const edited = canvas.map((element, i) => (i === 10 ? moved : element))
  session.saveLocal(scene([...edited, { ...stroke }]))
  assert.equal(session.status$.get().pending, true)
  session.saveLocal(scene([...edited.map((element, i) => (i === 10 ? { ...canvas[10], version: 3, versionNonce: 4 } : element)), { ...stroke }]))
  await waitFor(() => !session.status$.get().pending, 3000, 'content back to the head: not dirty (B66)')
  assert.equal(saves(), savesBefore, 'nothing saved for an undo to the persisted scene')
  session.dispose()
})

/** A memory backend that counts reads and writes per store. */
function countingLocal() {
  const local = new MemoryKeyValueBackend()
  const counts = { get: { scenes: 0, checkpoints: 0 }, update: { scenes: 0, checkpoints: 0 } }
  const get = local.get.bind(local)
  const update = local.update.bind(local)
  local.get = ((store, key) => (counts.get[store]++, get(store, key))) as typeof local.get
  local.update = ((store, key, fn) => (counts.update[store]++, update(store, key, fn))) as typeof local.update
  return { local, counts }
}

void test('a commit is recorded with the next coalesced device write, not by rewriting the whole record (B07 kept)', async () => {
  const cloud = new MemoryCloudBackend()
  const { local, counts } = countingLocal()
  const session = createV2BoardSession<El>({
    boardId: 'big-board-2',
    mode: 'cloud',
    role: 'owner',
    identity: { uid: 'user-a', name: 'A', color: '#f00' },
    ownerUid: 'user-a',
    local,
    cloud,
    connectivity: new ManualConnectivity(true),
    activity: manualActivity(),
    cloudOptions: { debounceMs: 10, minIntervalMs: 0, conflictBaseMs: 1, retryBaseMs: 20, retryMaxMs: 60 },
    localWriteOptions: { debounceMs: 30, minIntervalMs: 30 },
  })
  await session.load()
  const before = counts.update.scenes
  session.saveLocal({ elements: [el('a', 1, 1)], appState: {}, files: {} })
  await waitFor(() => session.status$.get().kind === 'synced' && !session.status$.get().pending, 3000, 'synced')
  await new Promise((resolve) => setTimeout(resolve, 150))
  const record: any = await local.get('scenes', 'user-a:big-board-2')
  assert.equal(record.pending, false, 'the record is covered by the head (B07)')
  assert.equal(record.baseRevision, 1)
  assert.ok(counts.update.scenes - before <= 2, `${counts.update.scenes - before} whole-record writes for one edit and its commit`)
  // An edit made after the commit keeps the record pending until it is committed too.
  session.saveLocal({ elements: [el('a', 2, 2, { x: 5 })], appState: {}, files: {} })
  assert.equal(session.status$.get().pending, true)
  session.dispose()
})

void test('local-only boards: drawing does not re-read the checkpoint list on every edit', async () => {
  const { local, counts } = countingLocal()
  const session = createV2BoardSession<El>({
    boardId: 'big-board-3',
    mode: 'local-only',
    role: 'owner',
    identity: { uid: 'local', name: 'A', color: '#f00' },
    ownerUid: null,
    local,
    connectivity: new ManualConnectivity(true),
    activity: manualActivity(),
    localWriteOptions: { debounceMs: 5, minIntervalMs: 10 },
  })
  await session.load()
  session.saveLocal({ elements: [el('a', 1, 1)], appState: {}, files: {} })
  for (let i = 2; i <= 40; i++) {
    session.saveLocal({ elements: [el('a', i, i, { x: i })], appState: {}, files: {} })
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
  await session.flush()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.ok(counts.get.checkpoints <= 2, `${counts.get.checkpoints} checkpoint list reads for 40 edits`)
  assert.equal((await session.history.list()).items.length, 1, 'one checkpoint in the interval')
  session.dispose()
})

void test('open: the downloaded scene is stored on the device after the load, coalesced, and still before a reload (B11)', async () => {
  const cloud = new MemoryCloudBackend()
  const boardId = 'big-board-4'
  const base = {
    boardId,
    mode: 'cloud' as const,
    role: 'owner' as const,
    identity: { uid: 'user-a', name: 'A', color: '#f00' },
    ownerUid: 'user-a',
    cloud,
    connectivity: new ManualConnectivity(true),
    activity: manualActivity(),
    cloudOptions: { debounceMs: 10, minIntervalMs: 0, conflictBaseMs: 1, retryBaseMs: 20, retryMaxMs: 60 },
  }
  // The writer moves the head on every save (full writes): this test is about remote heads.
  const writer = createV2BoardSession<El>({
    ...base,
    cloudOptions: { ...base.cloudOptions, deltaSaves: false },
    local: new MemoryKeyValueBackend(),
  })
  await writer.load()
  writer.saveLocal({ elements: [el('a', 1, 1)], appState: {}, files: {} })
  await writer.flush()

  const { local, counts } = countingLocal()
  const reader = createV2BoardSession<El>({ ...base, local })
  await reader.load()
  assert.equal(counts.update.scenes, 0, 'the load resolves without rewriting the device record')
  // Several heads while open: one device write for all of them.
  for (let i = 2; i <= 6; i++) {
    writer.saveLocal({ elements: [el('a', i, i, { x: i })], appState: {}, files: {} })
    await writer.flush()
  }
  await waitFor(() => reader.status$.get().revision === 6, 3000, 'heads adopted')
  reader.dispose() // a reload: what is waiting is written now
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(counts.update.scenes, 1, 'one device write for the open and five heads')
  const record: any = await local.get('scenes', `user-a:${boardId}`)
  assert.equal(record.downloaded, true)
  assert.equal(record.scene.elements[0].version, 6)
  assert.equal(record.pending, false)
  writer.dispose()
})
