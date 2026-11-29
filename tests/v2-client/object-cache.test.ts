// Device cache of scene base objects (object-cache.ts; delta-saves design §8).
import assert from 'node:assert/strict'
import test from 'node:test'
import { CloudSceneStore, readCurrentObject } from '../../apps/whiteboard/src/features/board-core/cloud-scene-store'
import {
  MemoryObjectCacheStorage,
  ObjectCache,
  withObjectCache,
  type CachedObjectEntry,
  type ObjectCacheStorage,
} from '../../apps/whiteboard/src/features/board-core/object-cache'
import {
  SCENE_FORMAT_VERSION,
  packSceneObject,
  sceneObjectPath,
  type SceneHead,
} from '../../apps/whiteboard/src/features/board-core/format'
import { MemoryCloudBackend, el, waitFor, type El } from './fakes'

const fast = { debounceMs: 20, conflictBaseMs: 1, retryBaseMs: 20, retryMaxMs: 50 }
let n = 0
const uuid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`
const bytesOf = (size: number) => new Uint8Array(size).fill(7)

/** A board whose head (at `revision`) points at a real gzip object holding `ids`. */
async function board(backend: MemoryCloudBackend, boardId: string, ids: string[], revision = 1) {
  const encoded = await packSceneObject({
    formatVersion: SCENE_FORMAT_VERSION,
    elements: ids.map((id) => el(id)),
    appState: {},
    files: {},
    fileIds: [],
  })
  const objectPath = sceneObjectPath(boardId, revision, uuid())
  backend.objects.set(objectPath, encoded.bytes)
  const head: SceneHead = {
    formatVersion: 2,
    ownerId: 'user-a',
    projectId: null,
    revision,
    objectPath,
    sha256: encoded.sha256,
    sizeBytes: encoded.sizeBytes,
    elementCount: ids.length,
    updatedAt: Date.now(),
    updatedBy: 'user-a',
    reason: 'edit',
  }
  backend.heads.set(boardId, head)
  return { head, bytes: encoded.bytes }
}

function setup(options: { storage?: ObjectCacheStorage; readTimeoutMs?: number } = {}) {
  const fake = new MemoryCloudBackend()
  const storage = new MemoryObjectCacheStorage()
  const cache = new ObjectCache(options.storage ?? storage, { readTimeoutMs: options.readTimeoutMs })
  return { fake, storage, cache, cloud: withObjectCache(fake, cache) }
}

const ids = (object: { elements: { id: string }[] }) => object.elements.map((element) => element.id)

void test('a second read of the same head is answered from the cache: no download', async () => {
  const { fake, storage, cloud } = setup()
  const { head } = await board(fake, 'b1', ['a', 'b'])
  const first = await readCurrentObject<El>(cloud, 'b1', head)
  assert.equal(fake.calls.get, 1)
  await waitFor(() => storage.entryMap.has(`user-a:${head.objectPath}`), 1000, 'cache write')
  const second = await readCurrentObject<El>(cloud, 'b1', head)
  assert.equal(fake.calls.get, 1)
  assert.deepEqual(ids(second.object), ids(first.object))
})

void test('cached bytes that do not hash to the head sha256 are dropped and downloaded again', async () => {
  const { fake, storage, cloud } = setup()
  const { head, bytes } = await board(fake, 'b1', ['a'])
  const key = `user-a:${head.objectPath}`
  const entry: CachedObjectEntry = { key, uid: 'user-a', boardId: 'b1', revision: 1, size: 4, usedAt: 1 }
  await storage.commit({ entry, bytes: bytesOf(4) })
  const loaded = await readCurrentObject<El>(cloud, 'b1', head)
  assert.equal(fake.calls.get, 1)
  assert.deepEqual(ids(loaded.object), ['a'])
  await waitFor(() => storage.byteMap.get(key)?.byteLength === bytes.byteLength, 1000, 'cache rewrite')
  // A corrupt entry (no bytes) is a miss too.
  storage.byteMap.delete(key)
  await readCurrentObject<El>(cloud, 'b1', head)
  assert.equal(fake.calls.get, 2)
})

void test("another user's cached object is never used", async () => {
  const { fake, storage, cache, cloud } = setup()
  const { head } = await board(fake, 'b1', ['a'])
  await readCurrentObject<El>(cloud, 'b1', head)
  await waitFor(() => storage.entryMap.size === 1, 1000, 'cache write')
  fake.currentUid = 'user-b'
  await readCurrentObject<El>(cloud, 'b1', head)
  assert.equal(fake.calls.get, 2)
  assert.equal(await cache.read('user-c', head.objectPath, head.sha256), null)
  await waitFor(() => storage.entryMap.size === 2, 1000, 'second user cached separately')
  await cache.clearUser('user-a')
  assert.deepEqual(
    [...storage.entryMap.values()].map((entry) => entry.uid),
    ['user-b'],
  )
})

void test('only the newest base per user and board is kept, and the size cap evicts the least recently used', async () => {
  let now = 0
  const storage = new MemoryObjectCacheStorage()
  const cache = new ObjectCache(storage, { maxBytes: 300, now: () => ++now })
  const path = (boardId: string, revision: number) => sceneObjectPath(boardId, revision, uuid())
  const b1r2 = path('b1', 2)
  await cache.write('user-a', b1r2, bytesOf(100))
  const b1r3 = path('b1', 3)
  await cache.write('user-a', b1r3, bytesOf(100))
  await cache.write('user-a', path('b1', 1), bytesOf(100)) // older than the cached base: ignored
  const otherUser = path('b1', 1)
  await cache.write('user-b', otherUser, bytesOf(100)) // other user: its own entry
  assert.deepEqual([...storage.entryMap.keys()].sort(), [`user-a:${b1r3}`, `user-b:${otherUser}`].sort())
  assert.equal(storage.byteMap.has(`user-a:${b1r2}`), false)
  // user-a's b1 is used again, so user-b's entry is now the least recently used.
  const entry = storage.entryMap.get(`user-a:${b1r3}`)!
  await storage.commit({ entry: { ...entry, usedAt: ++now } })
  const b2 = path('b2', 1)
  await cache.write('user-a', b2, bytesOf(150))
  assert.deepEqual([...storage.entryMap.keys()].sort(), [`user-a:${b1r3}`, `user-a:${b2}`].sort())
  // Larger than the whole cap: never cached. Not a scene object path: never cached.
  await cache.write('user-a', path('b3', 1), bytesOf(301))
  await cache.write('user-a', 'boards/b4/files/f1', bytesOf(10))
  assert.equal(storage.entryMap.size, 2)
})

void test('a read touches the entry, so it survives eviction over older ones', async () => {
  let now = 0
  const fake = new MemoryCloudBackend()
  const storage = new MemoryObjectCacheStorage()
  const cache = new ObjectCache(storage, { maxBytes: 10_000, now: () => ++now })
  const one = await board(fake, 'b1', ['a'])
  const two = await board(fake, 'b2', ['b'])
  await cache.write('user-a', one.head.objectPath, one.bytes)
  await cache.write('user-a', two.head.objectPath, two.bytes)
  assert.ok(await cache.read('user-a', one.head.objectPath, one.head.sha256))
  await waitFor(() => storage.entryMap.get(`user-a:${one.head.objectPath}`)!.usedAt > 2, 1000, 'touch')
  const limited = new ObjectCache(storage, { maxBytes: one.bytes.byteLength + 400, now: () => ++now })
  await limited.write('user-a', sceneObjectPath('b3', 1, uuid()), bytesOf(400))
  assert.equal(storage.entryMap.has(`user-a:${one.head.objectPath}`), true)
  assert.equal(storage.entryMap.has(`user-a:${two.head.objectPath}`), false)
})

void test('a failing or hanging device store falls back to the download and never fails the read', async () => {
  const broken: ObjectCacheStorage = {
    entries: () => Promise.reject(new Error('QuotaExceededError')),
    entry: () => Promise.reject(new Error('IndexedDB unavailable')),
    bytes: () => Promise.reject(new Error('IndexedDB unavailable')),
    commit: () => Promise.reject(new Error('QuotaExceededError')),
  }
  const failing = setup({ storage: broken })
  const { head } = await board(failing.fake, 'b1', ['a'])
  assert.deepEqual(ids((await readCurrentObject<El>(failing.cloud, 'b1', head)).object), ['a'])
  assert.deepEqual(ids((await readCurrentObject<El>(failing.cloud, 'b1', head)).object), ['a'])
  assert.equal(failing.fake.calls.get, 2)

  const never = new Promise<never>(() => {})
  const hanging: ObjectCacheStorage = {
    entries: () => never,
    entry: () => never,
    bytes: () => never,
    commit: () => never,
  }
  const slow = setup({ storage: hanging, readTimeoutMs: 20 })
  const other = await board(slow.fake, 'b2', ['b'])
  assert.deepEqual(ids((await readCurrentObject<El>(slow.cloud, 'b2', other.head)).object), ['b'])
  assert.equal(slow.fake.calls.get, 1)
})

void test('an object this device committed is cached once the head names it; the next open downloads nothing', async () => {
  const { fake, storage, cloud } = setup()
  const writer = new CloudSceneStore<El>({ boardId: 'b9', backend: cloud, ...fast })
  await writer.load()
  void writer.enqueue({ elements: [el('a'), el('b')], appState: {}, files: {} })
  await waitFor(() => fake.heads.get('b9')?.revision === 1, 3000, 'commit')
  writer.dispose()
  const head = fake.heads.get('b9')!
  await waitFor(() => storage.entryMap.has(`user-a:${head.objectPath}`), 1000, 'cache write')
  fake.calls.get = 0
  const reader = new CloudSceneStore<El>({ boardId: 'b9', backend: cloud, ...fast })
  const snapshot = await reader.load()
  assert.equal(fake.calls.get, 0)
  assert.deepEqual(snapshot.scene.elements.map((element) => element.id).sort(), ['a', 'b'])
  reader.dispose()
})

void test('an upload that no head names is never cached', async () => {
  const { fake, storage, cloud } = setup()
  const { head } = await board(fake, 'b1', ['a'])
  const lost = sceneObjectPath('b1', 2, uuid())
  await cloud.putObject(lost, bytesOf(10), 'application/gzip')
  // The CAS fails: another writer's head (not our upload) is current.
  const outcome = await cloud.commitHead('b1', 0, {
    objectPath: lost,
    sha256: 'x',
    sizeBytes: 10,
    elementCount: 0,
    reason: 'edit',
    label: null,
    ownerId: 'user-a',
    projectId: null,
  })
  assert.equal(outcome.ok, false)
  await cloud.deleteObject(lost)
  assert.equal(storage.entryMap.size, 0)
  assert.equal(fake.heads.get('b1')!.objectPath, head.objectPath)
})
