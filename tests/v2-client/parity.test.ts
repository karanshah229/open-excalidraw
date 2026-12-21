// Unit tests: v1-parity additions to the v2 session (live editor cap / spectators, one-time import
// of unsynced v1 local drafts). In-memory fakes, no emulators.
import assert from 'node:assert/strict'
import test from 'node:test'
import type { BoardScene } from '../../apps/whiteboard/src/features/board-core/board-session'
import { isSpectatorSession } from '../../apps/whiteboard/src/features/board-core/live-room'
import { MemoryKeyValueBackend } from '../../apps/whiteboard/src/features/board-core/local-scene-store'
import { ManualConnectivity } from '../../apps/whiteboard/src/features/board-core/runtime'
import { readHeadScene } from '../../apps/whiteboard/src/features/board-core/scene-reader-core'
import {
  createV2BoardSession,
  type V2BoardSessionOptions,
} from '../../apps/whiteboard/src/features/board-core/v2-board-session'
import { FakeRoomServer, FakeRoomTransport, MemoryCloudBackend, el, manualActivity, sleep, waitFor, type El } from './fakes'

/** The default sort order (UTF-16 code units), written out. */
const byCodeUnit = (a: string, b: string): number => Number(a > b) - Number(a < b)

const fast = { debounceMs: 20, conflictBaseMs: 1, retryBaseMs: 20, retryMaxMs: 60 }
let n = 0
const newBoard = () => `parity-${++n}`
const scene = (elements: El[]): BoardScene<El> => ({ elements, appState: {}, files: {} })

function make(overrides: Partial<V2BoardSessionOptions<El>> & { boardId: string }) {
  return createV2BoardSession<El>({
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
}
/** The persisted scene's elements: the head's object merged with the pending deltas. */
async function headElements(backend: MemoryCloudBackend, boardId: string) {
  return (await readHeadScene<El>(backend, boardId))!.scene.elements
}
const idle = (session: ReturnType<typeof make>) =>
  session.status$.get().kind === 'synced' && !session.status$.get().pending

void test('spectator rank: join order (server time), ties by session id; unlisted sessions are not spectators', () => {
  const sessions = {
    s1: { uid: 'a', joinedAt: 100, canEdit: true },
    s2: { uid: 'b', joinedAt: 200, canEdit: true },
    s0: { uid: 'c', joinedAt: 200, canEdit: true },
    s3: { uid: 'd', joinedAt: 300, canEdit: true },
  }
  assert.equal(isSpectatorSession(sessions, 's1', 2), false)
  assert.equal(isSpectatorSession(sessions, 's0', 2), false, 'tie broken by session id')
  assert.equal(isSpectatorSession(sessions, 's2', 2), true)
  assert.equal(isSpectatorSession(sessions, 's3', 2), true)
  assert.equal(isSpectatorSession(sessions, 'missing', 2), false)
  assert.equal(isSpectatorSession(sessions, 's3', 10), false, 'v1 cap of 10')
})

void test('spectator rank counts editing sessions only: early viewer sessions never make an editor a spectator (#13)', () => {
  const sessions: Record<string, { uid: string; joinedAt: number; canEdit?: boolean }> = {}
  // Ten viewer sessions that joined first, half with canEdit: false and half without the field.
  for (let i = 0; i < 10; i++)
    sessions[`viewer-${i}`] = i % 2 ? { uid: 'v', joinedAt: i, canEdit: false } : { uid: 'v', joinedAt: i }
  sessions.editor = { uid: 'e', joinedAt: 1000, canEdit: true }
  assert.equal(isSpectatorSession(sessions, 'editor', 10), false, 'viewers do not take editor slots')
  assert.equal(isSpectatorSession(sessions, 'editor', 1), false, 'the only editing session holds the only slot')
  assert.equal(isSpectatorSession(sessions, 'viewer-9', 1), false, 'a viewer session is never the spectator')
  sessions.early = { uid: 'x', joinedAt: 500, canEdit: true }
  assert.equal(isSpectatorSession(sessions, 'editor', 1), true, 'editing sessions still respect the cap')
})

void test('live editor cap: the session over the cap watches only (no room writes or presence) until a slot frees', async () => {
  const cloud = new MemoryCloudBackend()
  const server = new FakeRoomServer()
  const boardId = newBoard()
  const sessions: ReturnType<typeof make>[] = []
  const transports: FakeRoomTransport[] = []
  for (const name of ['a', 'b', 'c']) {
    const transport = new FakeRoomTransport(server, `user-${name}`)
    const session = make({
      boardId,
      cloud,
      room: transport,
      maxLiveEditors: 2,
      identity: { uid: `user-${name}`, name: name.toUpperCase(), color: '#f00' },
      ownerUid: `user-${name}`,
    })
    await session.load()
    await waitFor(() => server.sessions.has(transport.sessionId))
    await sleep(5) // distinct join times
    sessions.push(session)
    transports.push(transport)
  }
  const [a, b, c] = sessions
  await waitFor(() => c.room.spectator$.get(), 2000, 'third session is a spectator')
  assert.equal(a.room.spectator$.get(), false)
  assert.equal(b.room.spectator$.get(), false)
  await waitFor(() => a.room.mode$.get() === 'collab' && c.room.mode$.get() === 'collab')
  // The editor is in view mode for a spectator; an edit racing the switch is still saved, never broadcast.
  assert.equal(c.saveLocal(scene([el('c-race')])).accepted, true, 'an edit racing the switch to spectator is kept')
  let saved = false
  for (let tries = 0; tries < 100 && !saved; tries++) {
    saved = Boolean((await readHeadScene<El>(cloud, boardId))?.scene.elements.some((element) => element.id === 'c-race'))
    if (!saved) await sleep(50)
  }
  assert.ok(saved, 'the racing edit is saved')
  c.room.setCursor({ x: 1, y: 1 })
  await sleep(60)
  assert.equal(transports[2].presenceWrites.length, 0, 'a spectator publishes no presence')
  assert.ok(!transports[2].writes.length, 'a spectator writes no element records')
  assert.ok(!server.elements.has('c-race'), 'the racing edit is not broadcast')
  await waitFor(() => a.room.peers$.get().length === 1, 2000, 'A sees B only')
  assert.ok(!a.room.peers$.get().some((peer) => peer.sessionId === transports[2].sessionId))
  // Spectators still watch live edits.
  assert.equal(a.saveLocal(scene([el('a-shape')])).accepted, true)
  await waitFor(() => server.elements.has('a-shape'))

  a.dispose()
  await waitFor(() => !c.room.spectator$.get(), 3000, 'C becomes an editor when A leaves')
  assert.equal(c.saveLocal(scene([el('c-shape')])).accepted, true)
  await waitFor(() => transports[2].presenceWrites.length > 0, 2000, 'C publishes presence again')
  b.dispose()
  c.dispose()
})

void test('v1 draft import: unsynced v1 edits merge LWW on the first v2 open, are saved, and import only once', async () => {
  const cloud = new MemoryCloudBackend()
  const boardId = newBoard()
  const seed = make({ boardId, cloud })
  await seed.load()
  seed.saveLocal(scene([el('a', 3, 1), el('b', 1, 1)]))
  await waitFor(() => idle(seed) && cloud.heads.has(boardId))
  seed.dispose()

  const local = new MemoryKeyValueBackend()
  let calls = 0
  const legacyLocalScene = async () => {
    calls++
    // a: older than the cloud (cloud wins); b: edited offline in v1; c: created offline in v1.
    return scene([el('a', 2, 1, { x: 99 }), el('b', 2, 1, { x: 7 }), el('c', 1, 1)])
  }
  const first = make({ boardId, cloud, local, legacyLocalScene })
  const loaded = await first.load()
  assert.equal(calls, 1)
  const ids = loaded.scene.elements.map((element) => `${element.id}:${element.version}`).sort(byCodeUnit)
  assert.deepEqual(ids, ['a:3', 'b:2', 'c:1'])
  assert.equal(loaded.pending, true, 'imported edits are pending until saved')
  await waitFor(() => idle(first), 3000, 'imported edits saved')
  const persisted = (await headElements(cloud, boardId)).map((element) => `${element.id}:${element.version}`).sort(byCodeUnit)
  assert.deepEqual(persisted, ['a:3', 'b:2', 'c:1'])
  first.dispose()

  const second = make({ boardId, cloud, local, legacyLocalScene })
  await second.load()
  assert.equal(calls, 1, 'a board already opened under v2 on this device is never re-imported')
  second.dispose()

  const viewer = make({ boardId, cloud, role: 'viewer', legacyLocalScene })
  await viewer.load()
  assert.equal(calls, 1, 'viewers never import')
  viewer.dispose()

  // A draft already contained in the cloud scene writes nothing.
  const saves = cloud.calls.commit + cloud.calls.createDelta
  const clean = make({ boardId, cloud, legacyLocalScene: async () => scene([el('b', 2, 1, { x: 7 })]) })
  const cleanLoaded = await clean.load()
  assert.equal(cleanLoaded.pending, false)
  await sleep(60)
  assert.equal(cloud.calls.commit + cloud.calls.createDelta, saves)
  clean.dispose()
})
