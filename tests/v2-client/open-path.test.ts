// Unit tests: the fast open path. A head read while opening (or written by the migration call) is
// handed to the first load instead of being read again; a brand-new board's empty head needs no
// download. Freshness still comes from the head listener and the CAS (in-memory backend).
import assert from 'node:assert/strict'
import test from 'node:test'
import { CloudSceneStore } from '../../apps/whiteboard/src/features/board-core/cloud-scene-store'
import { SCENE_FORMAT_VERSION, type SceneObject } from '../../apps/whiteboard/src/features/board-core/format'
import {
  commitWholeScene,
  initialFromMigration,
  migratedHeadFromReply,
} from '../../apps/whiteboard/src/features/board-core/scene-reader-core'
import { MemoryKeyValueBackend } from '../../apps/whiteboard/src/features/board-core/local-scene-store'
import { ManualConnectivity } from '../../apps/whiteboard/src/features/board-core/runtime'
import { createV2BoardSession } from '../../apps/whiteboard/src/features/board-core/v2-board-session'
import { decodeSceneObject } from '../../apps/whiteboard/src/features/board-core/format'
import { MemoryCloudBackend, el, manualActivity, sleep, waitFor, type El } from './fakes'
import type { BoardDocument, Project } from '../../packages/storage/src/index'
import { firstOpenCreate } from '../../apps/whiteboard/src/features/editor/persistence/v2/first-open'

/** The default sort order (UTF-16 code units), written out. */
const byCodeUnit = (a: string, b: string): number => Number(a > b) - Number(a < b)

const fast = { debounceMs: 20, conflictBaseMs: 1, retryBaseMs: 20, retryMaxMs: 50 }
/** Delta writes off, for tests about head moves (CAS on a handed head, newer heads): a delta moves none. */
const fullWrites = { ...fast, deltaSaves: false }
let n = 0
const newBoard = () => `open-${++n}`
const EMPTY: SceneObject<El> = {
  formatVersion: SCENE_FORMAT_VERSION,
  elements: [],
  appState: {},
  files: {},
  fileIds: [],
}

/** A board with one saved revision holding `ids`. */
async function seeded(ids: string[]) {
  const backend = new MemoryCloudBackend()
  const id = newBoard()
  const writer = new CloudSceneStore<El>({ boardId: id, backend, ...fast })
  await writer.load()
  // An empty scene equals the empty base, so it is written only when forced (like a migration head).
  void writer.enqueue({ elements: ids.map((x) => el(x)), appState: {}, files: {} }, { force: ids.length === 0 })
  await waitFor(() => backend.heads.get(id)?.revision === 1)
  writer.dispose()
  backend.calls = { put: 0, commit: 0, delete: 0, exists: 0, get: 0, readHead: 0, createDelta: 0, readDelta: 0 }
  return { backend, id }
}

async function headIds(backend: MemoryCloudBackend, id: string) {
  const object = await decodeSceneObject(backend.objects.get(backend.heads.get(id)!.objectPath)!)
  return object.elements.map((e) => e.id).sort(byCodeUnit)
}

void test('a head handed to load is not read again; its object is still downloaded; open writes nothing (B02, B10)', async () => {
  const { backend, id } = await seeded(['a', 'b'])
  const head = structuredClone(backend.heads.get(id)!)
  const store = new CloudSceneStore<El>({ boardId: id, backend, ...fast })
  const snapshot = await store.load({ head })
  assert.equal(backend.calls.readHead, 0)
  assert.equal(backend.calls.get, 1)
  assert.deepEqual(snapshot.scene.elements.map((e) => e.id).sort(byCodeUnit), ['a', 'b'])
  assert.equal(snapshot.head?.revision, 1)
  assert.equal(store.state$.get().hasBase, true)
  await sleep(60)
  assert.equal(backend.calls.commit + backend.calls.put + backend.calls.createDelta, 0)
  store.dispose()
})

void test('a known empty object (new board) needs no read and no download; the first save is a CAS on it', async () => {
  const { backend, id } = await seeded([])
  const head = structuredClone(backend.heads.get(id)!)
  const store = new CloudSceneStore<El>({ boardId: id, backend, ...fullWrites })
  await store.load({ head, object: EMPTY })
  assert.equal(backend.calls.readHead + backend.calls.get, 0)
  void store.enqueue({ elements: [el('x')], appState: {}, files: {} })
  await waitFor(() => backend.heads.get(id)?.revision === 2 && !store.hasPending)
  assert.deepEqual(await headIds(backend, id), ['x'])
  store.dispose()
})

void test('a handed head that went stale before the load still converges: the CAS merges the newer head (B16)', async () => {
  const { backend, id } = await seeded(['a'])
  const stale = structuredClone(backend.heads.get(id)!)
  // Someone else saves revision 2 between the opener's head read and this load.
  const other = new CloudSceneStore<El>({ boardId: id, backend, ...fullWrites })
  await other.load()
  void other.enqueue({ elements: [el('a'), el('b', 1, 2)], appState: {}, files: {} })
  await waitFor(() => backend.heads.get(id)?.revision === 2)
  other.dispose()
  const store = new CloudSceneStore<El>({ boardId: id, backend, ...fullWrites })
  await store.load({ head: stale })
  assert.equal(store.currentHead?.revision, 1)
  void store.enqueue({ elements: [el('a'), el('c', 1, 3)], appState: {}, files: {} })
  await waitFor(() => backend.heads.get(id)?.revision === 3 && !store.hasPending)
  assert.deepEqual(await headIds(backend, id), ['a', 'b', 'c'])
  store.dispose()
})

void test('a handed head whose object the checkpoint trigger deleted moves on to the current head', async () => {
  const { backend, id } = await seeded(['a'])
  const stale = structuredClone(backend.heads.get(id)!)
  const other = new CloudSceneStore<El>({ boardId: id, backend, ...fullWrites })
  await other.load()
  void other.enqueue({ elements: [el('a'), el('b', 1, 2)], appState: {}, files: {} })
  await waitFor(() => backend.heads.get(id)?.revision === 2)
  other.dispose()
  backend.objects.delete(stale.objectPath)
  const store = new CloudSceneStore<El>({ boardId: id, backend, ...fullWrites })
  const snapshot = await store.load({ head: stale })
  assert.equal(snapshot.head?.revision, 2)
  assert.deepEqual(snapshot.scene.elements.map((e) => e.id).sort(byCodeUnit), ['a', 'b'])
  store.dispose()
})

void test('the session uses the handed head once: its first load reads no head, a later session reads from the server', async () => {
  const { backend, id } = await seeded(['a'])
  const head = structuredClone(backend.heads.get(id)!)
  let handed: { head: typeof head } | null = { head }
  const options = {
    boardId: id,
    mode: 'cloud' as const,
    role: 'owner' as const,
    identity: { uid: 'user-a', name: 'A', color: '#f00' },
    ownerUid: 'user-a',
    local: new MemoryKeyValueBackend(),
    cloud: backend,
    connectivity: new ManualConnectivity(true),
    activity: manualActivity(),
    cloudOptions: fast,
    initialHead: () => {
      const value = handed
      handed = null
      return value
    },
  }
  const first = createV2BoardSession<El>(options)
  const loaded = await first.load()
  assert.equal(backend.calls.readHead, 0)
  assert.equal(loaded.source, 'cloud')
  assert.equal(loaded.revision, 1)
  assert.deepEqual(
    loaded.scene.elements.map((e) => e.id),
    ['a'],
  )
  // The head listener still delivers a newer head after the load.
  const other = new CloudSceneStore<El>({ boardId: id, backend, ...fullWrites })
  await other.load()
  void other.enqueue({ elements: [el('a'), el('b', 1, 2)], appState: {}, files: {} })
  await waitFor(() => first.status$.get().revision === 2)
  other.dispose()
  first.dispose()
  backend.calls.readHead = 0
  const second = createV2BoardSession<El>(options)
  await second.load()
  assert.equal(backend.calls.readHead, 1)
  second.dispose()
})

void test('migratedHeadFromReply: only a head this call wrote is rebuilt; empty only without legacy content', () => {
  const reply = {
    migrated: true,
    source: 'none' as const,
    head: {
      ownerId: 'owner-1',
      projectId: 'project-1',
      revision: 1,
      objectPath: 'boards/b/scenes/1-x.json.gz',
      sha256: 'abc',
      sizeBytes: 79,
      elementCount: 0,
      updatedAtMs: 1700000000000,
    },
  }
  const written = migratedHeadFromReply(reply, 'user-a')
  assert.ok(written)
  assert.equal(written.empty, true)
  assert.deepEqual(written.head, {
    formatVersion: 3, // the migration writes head format 3 (delta saves §4.11)
    ownerId: 'owner-1',
    projectId: 'project-1',
    revision: 1,
    objectPath: 'boards/b/scenes/1-x.json.gz',
    sha256: 'abc',
    sizeBytes: 79,
    elementCount: 0,
    updatedAt: 1700000000000,
    updatedBy: 'user-a',
    reason: 'migrate',
    label: null,
  })
  // Migrated legacy content: the head is rebuilt, but the object must be downloaded.
  assert.equal(migratedHeadFromReply({ ...reply, source: 'embedded' }, 'user-a')?.empty, false)
  assert.equal(migratedHeadFromReply({ ...reply, head: { ...reply.head, elementCount: 3 } }, 'user-a')?.empty, false)
  // Another migration won, an old reply without a head, a malformed head or no caller: re-read.
  assert.equal(migratedHeadFromReply({ ...reply, migrated: false }, 'user-a'), null)
  assert.equal(migratedHeadFromReply({ migrated: true, source: 'none' }, 'user-a'), null)
  assert.equal(migratedHeadFromReply({ ...reply, head: { ...reply.head, revision: '1' } }, 'user-a'), null)
  assert.equal(migratedHeadFromReply({ ...reply, head: { ...reply.head, objectPath: undefined } }, 'user-a'), null)
  assert.equal(migratedHeadFromReply(reply, null), null)
  assert.equal(migratedHeadFromReply(null, 'user-a'), null)
})

void test('Make a copy commits onto the head the migration just wrote: a CAS update, no head read or download', async () => {
  // The migration (server) wrote revision 1, an empty scene, together with the board's storage access.
  const { backend, id } = await seeded([])
  const head = structuredClone(backend.heads.get(id)!)
  const initial = initialFromMigration<El>(head, true)
  assert.deepEqual(initial?.object?.elements, [])
  const saved = await commitWholeScene<El>(
    backend,
    id,
    { elements: [el('x'), el('y', 1, 2)], appState: {}, files: {} },
    { ownerId: 'user-a', projectId: null, initial },
  )
  assert.equal(saved?.revision, 2)
  assert.equal(backend.calls.readHead + backend.calls.get, 0)
  assert.deepEqual(await headIds(backend, id), ['x', 'y'])
  // Without a known empty object the head is still not re-read, but its object is downloaded.
  assert.deepEqual(initialFromMigration<El>(head, false), { head })
  assert.equal(initialFromMigration<El>(null, true), null)
})

void test('firstOpenCreate: only a never-synced board of the user, in the user\'s own live unshared project', () => {
  const encode = (value: unknown) => JSON.parse(JSON.stringify(value))
  const project = { id: 'p1', name: 'General', ownerId: 'user-a', members: [], createdAt: 't', updatedAt: 't' }
  const document = {
    id: 'b1',
    projectId: 'p1',
    name: 'Fresh',
    active: true,
    createdAt: 't',
    updatedAt: 't',
    syncStatus: 'local-only',
    revision: 0,
    baseRevision: 0,
    syncAttempts: 2,
    nextSyncAt: 'later',
    lastSyncError: 'offline',
    formatVersion: 1,
    scene: { elements: [], appState: {} },
  } as unknown as BoardDocument
  const local = { document, project: project as unknown as Project }
  const created = firstOpenCreate(local, 'user-a', encode)
  // What the workspace sync would write: the metadata as synced, never the scene.
  assert.deepEqual(created?.project, project)
  assert.deepEqual(created?.board, {
    id: 'b1',
    projectId: 'p1',
    name: 'Fresh',
    active: true,
    createdAt: 't',
    updatedAt: 't',
    syncStatus: 'synced',
    revision: 0,
    baseRevision: 0,
    syncAttempts: 0,
    nextSyncAt: null,
    lastSyncError: null,
    formatVersion: 1,
  })
  assert.ok(firstOpenCreate({ ...local, document: { ...document, syncStatus: 'sync-failed' } }, 'user-a', encode))
  // Not this user's, not signed in, already synced, renamed after a sync, inactive, other project states.
  assert.equal(firstOpenCreate(local, 'user-b', encode), null)
  assert.equal(firstOpenCreate(local, null, encode), null)
  assert.equal(firstOpenCreate(null, 'user-a', encode), null)
  assert.equal(firstOpenCreate({ ...local, document: { ...document, syncStatus: 'synced' } }, 'user-a', encode), null)
  assert.equal(firstOpenCreate({ ...local, document: { ...document, revision: 3 } }, 'user-a', encode), null)
  assert.equal(firstOpenCreate({ ...local, document: { ...document, active: false } }, 'user-a', encode), null)
  assert.equal(firstOpenCreate({ ...local, document: { ...document, syncStatus: 'sync-blocked' } }, 'user-a', encode), null)
  assert.equal(firstOpenCreate({ document, project: undefined }, 'user-a', encode), null)
  for (const changed of [{ deletedAt: 'x' }, { isShared: true }, { id: 'p2' }, { ownerId: 'local-user' }])
    assert.equal(
      firstOpenCreate({ document, project: { ...project, ...changed } as unknown as Project }, 'user-a', encode),
      null,
    )
})
