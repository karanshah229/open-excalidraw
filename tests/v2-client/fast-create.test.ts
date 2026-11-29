// Unit tests: a board created on this device opens before its head exists (fast create). The
// session opens this device's copy at once, creates the head in the background and queues saves
// until the head exists; then they go through the normal CAS (in-memory backend).
import assert from 'node:assert/strict'
import test from 'node:test'
import type { BoardScene, SyncStatus } from '../../apps/whiteboard/src/features/board-core/board-session'
import { CloudSceneStore, type InitialCloudHead } from '../../apps/whiteboard/src/features/board-core/cloud-scene-store'
import { SCENE_FORMAT_VERSION, type SceneObject } from '../../apps/whiteboard/src/features/board-core/format'
import { MemoryKeyValueBackend } from '../../apps/whiteboard/src/features/board-core/local-scene-store'
import { ManualConnectivity } from '../../apps/whiteboard/src/features/board-core/runtime'
import { readHeadScene } from '../../apps/whiteboard/src/features/board-core/scene-reader-core'
import {
  createV2BoardSession,
  type BoardCreation,
  type CreationResult,
  type V2BoardSessionOptions,
} from '../../apps/whiteboard/src/features/board-core/v2-board-session'
import { creatingBoard } from '../../apps/whiteboard/src/features/editor/persistence/v2/board-creation'
import type { MigrationOutcome } from '../../apps/whiteboard/src/features/scenes/scene-reader-v2'
import { MemoryCloudBackend, el, manualActivity, sleep, waitFor, type El } from './fakes'

/** The default sort order (UTF-16 code units), written out. */
const byCodeUnit = (a: string, b: string): number => Number(a > b) - Number(a < b)

const fast = { debounceMs: 20, conflictBaseMs: 1, retryBaseMs: 20, retryMaxMs: 60 }
let n = 0
const newBoard = () => `fast-${++n}`
const EMPTY: SceneObject<El> = { formatVersion: SCENE_FORMAT_VERSION, elements: [], appState: {}, files: {}, fileIds: [] }
const scene = (elements: El[]): BoardScene<El> => ({ elements, appState: {}, files: {} })

/** What the first-open call does on the server: an empty head at revision 1. */
async function serverCreatesHead(backend: MemoryCloudBackend, id: string): Promise<InitialCloudHead<El>> {
  const existing = backend.heads.get(id)
  if (existing) return { head: structuredClone(existing) } // "present": the client downloads it
  const writer = new CloudSceneStore<El>({ boardId: id, backend, ...fast })
  await writer.load()
  void writer.enqueue(scene([]), { force: true })
  await waitFor(() => backend.heads.get(id)?.revision === 1, 3000, 'server head')
  writer.dispose()
  return { head: structuredClone(backend.heads.get(id)!), object: EMPTY }
}

/** A creation whose attempts the test answers one by one. */
function manualCreation() {
  const attempts: Array<{ resolve: (result: CreationResult<El>) => void; reject: (error: unknown) => void }> = []
  const creation: BoardCreation<El> = {
    ensureHead: () => new Promise((resolve, reject) => attempts.push({ resolve, reject })),
  }
  return { attempts, creation }
}

function make(
  backend: MemoryCloudBackend,
  id: string,
  creation: BoardCreation<El> | null,
  overrides: Partial<V2BoardSessionOptions<El>> = {},
) {
  let handed = creation
  const statuses: SyncStatus[] = []
  const session = createV2BoardSession<El>({
    boardId: id,
    mode: 'cloud',
    role: 'owner',
    identity: { uid: 'user-a', name: 'A', color: '#f00' },
    ownerUid: 'user-a',
    local: new MemoryKeyValueBackend(),
    cloud: backend,
    connectivity: new ManualConnectivity(true),
    activity: manualActivity(),
    cloudOptions: fast,
    localWriteOptions: { debounceMs: 5, minIntervalMs: 5, maxIntervalMs: 20 },
    creation: () => {
      const value = handed
      handed = null
      return value
    },
    ...overrides,
  })
  session.status$.subscribe((status) => statuses.push(status))
  return { session, statuses }
}

/** Live element ids of the persisted scene (the head's object plus pending deltas); null without a head. */
async function headIds(backend: MemoryCloudBackend, id: string) {
  const read = await readHeadScene<El>(backend, id)
  if (!read) return null
  return read.scene.elements.filter((e) => !e.isDeleted).map((e) => e.id).sort(byCodeUnit)
}
/** Cloud writes of any kind: uploads, head commits and delta documents. */
const cloudWrites = (backend: MemoryCloudBackend) => backend.calls.put + backend.calls.commit + backend.calls.createDelta

const ids = (elements: readonly El[]) => elements.map((e) => e.id).sort(byCodeUnit)

void test('opens at once before the head exists; edits wait for it, then are saved through the CAS on the created head', async () => {
  const backend = new MemoryCloudBackend()
  const id = newBoard()
  const { attempts, creation } = manualCreation()
  const { session, statuses } = make(backend, id, creation)
  const loaded = await session.load()
  assert.equal(loaded.source, 'empty')
  assert.equal(loaded.revision, null)
  assert.equal(loaded.readOnly, null, 'editable before the head exists')
  assert.equal(backend.calls.readHead, 0, 'the load does not wait for (or read) the head')
  assert.equal(attempts.length, 1, 'the creation started with the load')
  assert.equal(session.status$.get().kind, 'saving', 'never "synced" before the head exists')
  assert.equal(session.status$.get().pending, false, 'nothing to lose yet: no close warning')

  assert.equal(session.saveLocal(scene([el('a')])).accepted, true)
  await sleep(80)
  assert.equal(cloudWrites(backend), 0, 'no upload, commit or delta before the head exists (B10)')
  assert.equal(session.status$.get().pending, true, 'the edit is pending (close warning armed)')

  attempts[0].resolve(await serverCreatesHead(backend, id))
  await waitFor(() => session.status$.get().kind === 'synced' && !session.status$.get().pending, 3000, 'saved')
  assert.deepEqual(await headIds(backend, id), ['a'])
  assert.equal(session.status$.get().pending, false)
  assert.ok(!statuses.some((status) => status.kind === 'blocked' || status.kind === 'conflict'))
  session.dispose()
})

void test('reload before the head exists: the device copy reopens with the edit, which reaches the head once it exists', async () => {
  const backend = new MemoryCloudBackend()
  const id = newBoard()
  const local = new MemoryKeyValueBackend()
  const first = manualCreation()
  const before = make(backend, id, first.creation, { local })
  await before.session.load()
  before.session.saveLocal(scene([el('a'), el('b')]))
  await before.session.flush() // pagehide
  before.session.dispose() // the reload; the creation never answered
  first.attempts[0].resolve(null)
  assert.equal(backend.heads.get(id), undefined)

  const second = manualCreation()
  const after = make(backend, id, second.creation, { local })
  const loaded = await after.session.load()
  assert.equal(loaded.source, 'local')
  assert.deepEqual(ids(loaded.scene.elements), ['a', 'b'], 'the edits made before the head came back')
  assert.equal(after.session.status$.get().pending, true)
  second.attempts[0].resolve(await serverCreatesHead(backend, id))
  await waitFor(() => after.session.status$.get().kind === 'synced', 3000, 'saved after reload')
  assert.deepEqual(await headIds(backend, id), ['a', 'b'])
  after.session.dispose()
})

void test('offline: the board opens and edits are kept; the head is created once the network is back', async () => {
  const backend = new MemoryCloudBackend()
  const id = newBoard()
  const connectivity = new ManualConnectivity(false)
  const local = new MemoryKeyValueBackend()
  const { attempts, creation } = manualCreation()
  const { session } = make(backend, id, creation, { connectivity, local })
  const loaded = await session.load()
  assert.equal(loaded.readOnly, null, 'a new board is editable offline (its content is only on this device)')
  assert.equal(attempts.length, 0, 'no creation attempt while offline')
  assert.equal(session.saveLocal(scene([el('a')])).accepted, true)
  await session.flush()
  assert.equal(session.status$.get().kind, 'offline')
  assert.equal(session.status$.get().pending, true)

  connectivity.set(true)
  await waitFor(() => attempts.length === 1, 1000, 'creation on reconnect')
  attempts[0].resolve(await serverCreatesHead(backend, id))
  await waitFor(() => session.status$.get().kind === 'synced', 3000, 'saved after reconnect')
  assert.deepEqual(await headIds(backend, id), ['a'])
  session.dispose()
})

void test('a failing creation is retried (backoff, and at once on focus); "error" meanwhile, never synced; nothing is lost', async () => {
  const backend = new MemoryCloudBackend()
  const id = newBoard()
  const { attempts, creation } = manualCreation()
  const { session, statuses } = make(backend, id, creation)
  await session.load()
  session.saveLocal(scene([el('a')]))
  attempts[0].reject(Object.assign(new Error('unavailable'), { code: 'unavailable' }))
  await waitFor(() => session.status$.get().kind === 'error', 1000, 'error status')
  assert.ok(session.status$.get().retryAt, 'an automatic retry is scheduled')
  assert.equal(session.status$.get().pending, true)

  // The backoff retries by itself (first delay 0.5–1 s); the call is skipped (metadata not synced yet).
  await waitFor(() => attempts.length === 2, 2000, 'automatic retry')
  attempts[1].resolve(null)
  await waitFor(() => /not in the cloud/.test(session.status$.get().error ?? ''), 1000, 'skipped call reported')

  // Focus (reconcile) does not wait for the backoff.
  void session.reconcile()
  await waitFor(() => attempts.length === 3, 200, 'focus retries at once')
  attempts[2].resolve(await serverCreatesHead(backend, id))
  await waitFor(() => session.status$.get().kind === 'synced', 3000, 'saved after the retry')
  assert.deepEqual(await headIds(backend, id), ['a'])
  assert.ok(!statuses.some((status) => status.kind === 'synced' && status.revision === null), 'never "synced" without a head')
  session.dispose()
})

void test('a second client opening the board while it is being created converges (both edits persisted)', async () => {
  const backend = new MemoryCloudBackend()
  const id = newBoard()
  const a = manualCreation()
  const b = manualCreation()
  const first = make(backend, id, a.creation)
  const second = make(backend, id, b.creation) // another tab or device, its own creation call
  await Promise.all([first.session.load(), second.session.load()])
  first.session.saveLocal(scene([el('a')]))
  second.session.saveLocal(scene([el('b')]))
  // The server writes one head; both calls answer it.
  const created = await serverCreatesHead(backend, id)
  a.attempts[0].resolve(created)
  await waitFor(() => first.session.status$.get().kind === 'synced' && !first.session.status$.get().pending, 3000, 'first save')
  // The second call answers the head it found (revision 1), possibly already stale: its save merges
  // (a delta on the current head, or a CAS conflict merged for a full write).
  b.attempts[0].resolve({ head: created.head })
  await waitFor(
    () =>
      first.session.status$.get().kind === 'synced' &&
      second.session.status$.get().kind === 'synced' &&
      !second.session.status$.get().pending &&
      first.session.status$.get().revision === backend.heads.get(id)?.revision &&
      second.session.status$.get().revision === backend.heads.get(id)?.revision,
    5000,
    'both converge',
  )
  assert.deepEqual(await headIds(backend, id), ['a', 'b'])
  first.session.dispose()
  second.session.dispose()
})

void test('a refused creation shows "blocked", keeps the edits on the device and commits nothing; a reconcile tries again', async () => {
  const backend = new MemoryCloudBackend()
  const id = newBoard()
  const local = new MemoryKeyValueBackend()
  const { attempts, creation } = manualCreation()
  const { session } = make(backend, id, creation, { local })
  await session.load()
  session.saveLocal(scene([el('a')]))
  attempts[0].resolve('denied')
  await waitFor(() => session.status$.get().kind === 'blocked', 1000, 'blocked status')
  assert.ok(session.status$.get().error)
  assert.equal(session.status$.get().pending, true)
  await sleep(1200)
  assert.equal(attempts.length, 1, 'a denial is not retried automatically')
  await session.flush()
  assert.equal(backend.calls.commit + backend.calls.createDelta, 0)
  const record = await local.get<{ scene: BoardScene<El>; pending: boolean }>('scenes', `user-a:${id}`)
  assert.deepEqual(
    record?.scene.elements.map((e) => e.id),
    ['a'],
  )
  assert.equal(record?.pending, true)

  void session.reconcile()
  await waitFor(() => attempts.length === 2, 200, 'retry on reconcile')
  attempts[1].resolve(await serverCreatesHead(backend, id))
  await waitFor(() => session.status$.get().kind === 'synced', 3000, 'saved after access returned')
  assert.deepEqual(await headIds(backend, id), ['a'])
  session.dispose()
})

void test('a head created with content elsewhere is downloaded and merged LWW with the edits made here', async () => {
  const backend = new MemoryCloudBackend()
  const id = newBoard()
  // Another tab created the head and saved "x" before this tab's call answered.
  await serverCreatesHead(backend, id)
  const other = new CloudSceneStore<El>({ boardId: id, backend, ...fast })
  await other.load()
  void other.enqueue(scene([el('x')]))
  await waitFor(() => !other.hasPending && other.state$.get().phase === 'idle')
  other.dispose()
  const { attempts, creation } = manualCreation()
  const { session } = make(backend, id, creation)
  const remote: string[] = []
  session.remote$.subscribe((update) => update && remote.push(...update.elements.map((e) => e.id)))
  await session.load()
  session.saveLocal(scene([el('a')]))
  attempts[0].resolve({ head: structuredClone(backend.heads.get(id)!) }) // "present": no known object
  await waitFor(() => session.status$.get().kind === 'synced' && !session.status$.get().pending, 3000, 'merged')
  assert.deepEqual(remote, ['x'], 'the head content reached the editor')
  assert.deepEqual(await headIds(backend, id), ['a', 'x'])
  session.dispose()
})

void test('the store never assumes an empty base while the head is being created (B10), even on flush and refresh', async () => {
  const backend = new MemoryCloudBackend()
  const id = newBoard()
  const store = new CloudSceneStore<El>({ boardId: id, backend, ...fast })
  store.awaitHead()
  void store.enqueue(scene([el('a')]))
  await store.flush()
  await store.refreshFromServer() // a reconnect re-read finds no head
  assert.equal(store.state$.get().hasBase, false)
  assert.equal(store.state$.get().creating, true)
  assert.equal(cloudWrites(backend), 0)
  await store.headCreated(await serverCreatesHead(backend, id))
  await waitFor(() => !store.hasPending && store.state$.get().phase === 'idle', 3000, 'saved')
  assert.equal(store.state$.get().creating, false)
  assert.deepEqual(await headIds(backend, id), ['a'])
  store.dispose()
})

// ---- the editor's creation source (v2/board-creation.ts) ----

const emptyHead = { revision: 1, objectPath: 'boards/x/scenes/1-a.json.gz' } as never
const migrated = (empty = true): MigrationOutcome => ({ status: 'migrated', head: emptyHead, empty })

void test('board creation: the call started with the access reads answers the first attempt; a known empty head needs no download', async () => {
  let creates = 0
  let migrates = 0
  const board = creatingBoard(Promise.resolve(migrated()), {
    create: async () => (creates++, migrated()),
    migrate: async () => (migrates++, migrated()),
  })
  const result = await board.ensureHead()
  assert.ok(result && result !== 'denied' && result.object, 'the empty object is known')
  assert.equal(creates + migrates, 0)
  assert.equal(board.settled, true)
  await board.created
})

void test('board creation: a failed or offline first call is made again; a skipped one falls back to the metadata sync', async () => {
  const calls: string[] = []
  const offline = creatingBoard(Promise.resolve({ status: 'skipped', reason: 'offline' }), {
    create: async () => (calls.push('create'), migrated()),
    migrate: async () => (calls.push('migrate'), migrated()),
  })
  assert.ok(await offline.ensureHead())
  assert.deepEqual(calls, ['create'])

  calls.length = 0
  const unsupported = creatingBoard(Promise.resolve({ status: 'skipped', reason: 'failed-precondition' }), {
    create: async () => (calls.push('create'), migrated()),
    migrate: async () => (calls.push('migrate'), { status: 'present', head: emptyHead }),
  })
  const head = await unsupported.ensureHead()
  assert.deepEqual(calls, ['migrate'])
  assert.ok(head && head !== 'denied' && !head.object, 'an existing head is downloaded')
})

void test('board creation: a refused migration is a denial; a failure rejects (the session retries); not settled until a head', async () => {
  const denied = creatingBoard(Promise.resolve(null), {
    create: async () => ({ status: 'skipped', reason: 'permission-denied' }),
    migrate: async () => ({ status: 'skipped', reason: 'permission-denied' }),
  })
  assert.equal(await denied.ensureHead(), 'denied')
  assert.equal(denied.settled, false)

  let fail = true
  const flaky = creatingBoard(null, {
    create: async () => {
      throw new Error('unavailable')
    },
    migrate: async () => {
      if (fail) throw new Error('unavailable')
      return migrated(false)
    },
  })
  await assert.rejects(flaky.ensureHead())
  assert.equal(flaky.settled, false)
  fail = false
  const head = await flaky.ensureHead()
  assert.ok(head && head !== 'denied' && !head.object, 'a migrated head with content is downloaded')
  assert.equal(flaky.settled, true)
})
