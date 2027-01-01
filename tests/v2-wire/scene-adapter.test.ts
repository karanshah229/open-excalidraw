// Unit tests: the editor side of the v2 seam (Excalidraw onChange <-> BoardSession), with a real
// V2 BoardSession over the in-memory cloud backend and a fake Excalidraw API.
//   node packages/mcp/node_modules/tsx/dist/cli.mjs --test tests/v2-wire/scene-adapter.test.ts
import assert from 'node:assert/strict'
import test from 'node:test'
import type { BoardSession, RemoteSceneUpdate } from '../../apps/whiteboard/src/features/board-core/board-session'
import { MemoryKeyValueBackend } from '../../apps/whiteboard/src/features/board-core/local-scene-store'
import { ManualConnectivity } from '../../apps/whiteboard/src/features/board-core/runtime'
import { createV2BoardSession } from '../../apps/whiteboard/src/features/board-core/v2-board-session'
import { commitWholeScene, readHeadScene } from '../../apps/whiteboard/src/features/board-core/scene-reader-core'
import {
  GUARD_FALLBACK_MS,
  createV2SceneAdapter,
} from '../../apps/whiteboard/src/features/editor/persistence/v2/scene-adapter'
import type { RoomTransport } from '../../apps/whiteboard/src/features/board-core/room-transport'
import { serializeElement } from '../../apps/whiteboard/src/features/board-core/room-transport'
import { FakeRoomServer, FakeRoomTransport, MemoryCloudBackend, el, waitFor, sleep } from '../v2-client/fakes'
import { fakeExcalidraw, manualFrames, refsFor, type FakeExcalidrawOptions } from './fake-excalidraw'

let n = 0
const board = () => `wire-${++n}`
// No minimum interval between saves: these tests wait for consecutive commits (cadence is tested in cloud-scene-store).
const fast = { debounceMs: 10, minIntervalMs: 0, conflictBaseMs: 1, retryBaseMs: 10, retryMaxMs: 30 }

async function setup(
  options: {
    boardId?: string
    cloud?: MemoryCloudBackend
    role?: 'owner' | 'viewer'
    initial?: any[]
    room?: RoomTransport
    excalidraw?: FakeExcalidrawOptions
  } = {},
) {
  const boardId = options.boardId ?? board()
  const cloud = options.cloud ?? new MemoryCloudBackend()
  const excalidraw = fakeExcalidraw(options.initial ?? [], options.excalidraw)
  const frames = manualFrames()
  const refs = refsFor(excalidraw.api)
  const published: any[] = []
  const sent: any[] = []
  let session: BoardSession<any> | null = null
  const adapter = createV2SceneAdapter(
    refs as any,
    () => ({
      session,
      canEdit: options.role !== 'viewer',
      sceneSession: { publish: (elements: readonly any[]) => published.push(elements) },
      triggerAutoCenter: () => {},
      sendScene: (elements: any[]) => sent.push(elements),
    }),
    { requestFrame: frames.requestFrame, cancelFrame: frames.cancelFrame },
  )
  session = createV2BoardSession<any>({
    boardId,
    mode: 'cloud',
    role: options.role ?? 'owner',
    identity: { uid: 'user-a', name: 'A', color: '#f00' },
    ownerUid: 'user-a',
    boardOwnerId: 'user-a',
    projectId: 'project-1',
    local: new MemoryKeyValueBackend(),
    cloud,
    connectivity: new ManualConnectivity(true),
    cloudOptions: fast,
    room: options.room ?? null,
    activity: { subscribe: () => () => {} },
    getRenderedElements: () => excalidraw.api.getSceneElementsIncludingDeleted(),
  })
  session.remote$.subscribe((update) => update && adapter.applyRemote(update as RemoteSceneUpdate<any>))
  session.undoReset$.subscribe(() => adapter.clearUndo())
  const loaded = await session.load()
  adapter.reset(loaded.scene.elements)
  return { boardId, cloud, excalidraw, frames, refs, adapter, session, published, sent, loaded }
}

const change = (ctx: Awaited<ReturnType<typeof setup>>) =>
  ctx.adapter.onChange(ctx.excalidraw.api.getSceneElementsIncludingDeleted(), ctx.excalidraw.api.getAppState())

/** The persisted scene's elements (the head's object plus pending deltas); [] without a head. */
async function headElements(cloud: MemoryCloudBackend, boardId: string) {
  return ((await readHeadScene<any>(cloud, boardId))?.scene.elements ?? []) as any[]
}
/** Saves that reached the cloud: head commits and delta documents. */
const saves = (cloud: MemoryCloudBackend) => cloud.calls.commit + cloud.calls.createDelta

void test('load normalization and pre-interaction changes are never saved (B02, B65)', async () => {
  const ctx = await setup()
  ctx.excalidraw.setElements([el('a')])
  change(ctx)
  change(ctx)
  await sleep(40)
  assert.equal(saves(ctx.cloud), 0, 'nothing written on open')
  assert.equal(ctx.session.status$.get().pending, false)
  assert.equal(ctx.published.length, 2, 'slides still receive the scene')
  ctx.session.dispose()
})

void test('a real edit is saved through saveLocal and published to the MCP bridge', async () => {
  const ctx = await setup()
  ctx.refs.userHasInteractedRef.current = true
  ctx.excalidraw.setElements([el('a')])
  change(ctx)
  assert.equal(ctx.session.status$.get().pending, true, 'close warning while the save is pending (B67)')
  assert.equal(ctx.sent.length, 1)
  await waitFor(() => ctx.cloud.heads.get(ctx.boardId)?.revision === 1, 2000, 'first head')
  assert.deepEqual(
    (await headElements(ctx.cloud, ctx.boardId)).map((e) => e.id),
    ['a'],
  )
  await waitFor(() => !ctx.session.status$.get().pending, 2000, 'synced')
  ctx.session.dispose()
})

void test('elements that vanish after interaction become versioned tombstones (B01)', async () => {
  const ctx = await setup()
  ctx.refs.userHasInteractedRef.current = true
  ctx.excalidraw.setElements([el('a', 3), el('b')])
  change(ctx)
  await waitFor(() => ctx.cloud.heads.get(ctx.boardId)?.revision === 1 && !ctx.session.status$.get().pending, 2000)
  const before = saves(ctx.cloud)
  ctx.excalidraw.setElements([el('b')]) // e.g. a programmatic replace dropped "a"
  change(ctx)
  await waitFor(() => saves(ctx.cloud) > before && !ctx.session.status$.get().pending, 2000)
  const a = (await headElements(ctx.cloud, ctx.boardId)).find((e) => e.id === 'a')
  assert.equal(a.isDeleted, true)
  assert.ok(a.version > 3, 'tombstone wins LWW against the live copy')
  ctx.session.dispose()
})

void test('remote updates apply with captureUpdate NEVER and the echo never saves (B22, B26, B34)', async () => {
  const ctx = await setup()
  ctx.refs.userHasInteractedRef.current = true
  ctx.excalidraw.setElements([el('a')])
  change(ctx)
  await waitFor(() => ctx.cloud.heads.get(ctx.boardId)?.revision === 1, 2000)
  const commits = saves(ctx.cloud)
  // Another writer commits a newer head with a new element.
  await commitWholeScene(
    ctx.cloud,
    ctx.boardId,
    { elements: [el('a'), el('peer', 1, 7)], appState: { viewBackgroundColor: '#123456' }, files: {} },
    { ownerId: 'user-a', projectId: 'project-1' },
  )
  await waitFor(
    () => ctx.excalidraw.api.getSceneElementsIncludingDeleted().some((e: any) => e.id === 'peer'),
    2000,
    'remote applied',
  )
  const remoteUpdate = ctx.excalidraw.updates.find((u) => u.elements?.some((e: any) => e.id === 'peer'))!
  assert.equal(remoteUpdate.captureUpdate, 'NEVER', 'remote never enters undo')
  assert.equal(remoteUpdate.appState?.viewBackgroundColor, '#123456')
  assert.equal(remoteUpdate.appState?.theme, undefined, 'the viewer theme is never overwritten')
  assert.equal(ctx.refs.applyingRemoteSceneRef.current, true, 'guard holds until the next frame')
  change(ctx) // Excalidraw's echo onChange
  ctx.frames.flush()
  assert.equal(ctx.refs.applyingRemoteSceneRef.current, false)
  await sleep(50)
  assert.equal(saves(ctx.cloud), commits + 1, 'only the other writer committed; the echo saved nothing')
  assert.equal(ctx.session.status$.get().pending, false)
  ctx.session.dispose()
})

void test('an edit made inside the remote-apply guard window is saved when the guard ends', async () => {
  const ctx = await setup()
  ctx.refs.userHasInteractedRef.current = true
  ctx.adapter.applyRemote({ source: 'room', elements: [el('peer', 2)], seq: 1 })
  ctx.excalidraw.setElements([...ctx.excalidraw.api.getSceneElementsIncludingDeleted(), el('mine')])
  change(ctx) // swallowed by the guard
  assert.equal(ctx.session.status$.get().pending, false)
  ctx.frames.flush()
  assert.equal(ctx.session.status$.get().pending, true, 'the absorbed edit is picked up at the end of the guard')
  await waitFor(() => ctx.cloud.heads.has(ctx.boardId), 2000)
  assert.ok((await headElements(ctx.cloud, ctx.boardId)).some((e) => e.id === 'mine'))
  ctx.session.dispose()
})

void test('a hidden tab (no animation frames) still ends the guard and saves the absorbed edit', async () => {
  const ctx = await setup()
  ctx.refs.userHasInteractedRef.current = true
  ctx.adapter.applyRemote({ source: 'room', elements: [el('peer', 2)], seq: 1 })
  ctx.excalidraw.setElements([...ctx.excalidraw.api.getSceneElementsIncludingDeleted(), el('mine')])
  change(ctx) // swallowed by the guard; frames are never flushed, as in a background tab
  assert.equal(ctx.refs.applyingRemoteSceneRef.current, true)
  await waitFor(() => ctx.refs.applyingRemoteSceneRef.current === false, GUARD_FALLBACK_MS * 10, 'guard fallback')
  await waitFor(() => ctx.cloud.heads.has(ctx.boardId), 2000, 'head commit')
  assert.ok((await headElements(ctx.cloud, ctx.boardId)).some((e) => e.id === 'mine'))
  ctx.excalidraw.setElements([...ctx.excalidraw.api.getSceneElementsIncludingDeleted(), el('later')])
  change(ctx)
  await waitFor(() => ctx.session.status$.get().pending === false, 2000, 'later edit saved')
  assert.ok((await headElements(ctx.cloud, ctx.boardId)).some((e) => e.id === 'later'), 'later edits are not swallowed')
  ctx.session.dispose()
})

void test('remote updates that arrive before Excalidraw mounts are applied on the first onChange', async () => {
  const ctx = await setup()
  const api = ctx.refs.apiRef.current
  ctx.refs.apiRef.current = null
  ctx.adapter.applyRemote({ source: 'head', elements: [el('early', 4)], seq: 1 })
  assert.equal(ctx.excalidraw.updates.length, 0)
  ctx.refs.apiRef.current = api
  change(ctx)
  assert.ok(api.getSceneElementsIncludingDeleted().some((e: any) => e.id === 'early'))
  ctx.session.dispose()
})

void test('remote LWW never rolls back a newer local element (B11)', async () => {
  const ctx = await setup({ initial: [el('a', 5, 1, { x: 50 })] })
  ctx.adapter.applyRemote({ source: 'room', elements: [el('a', 4, 1, { x: 1 })], seq: 1 })
  const a = ctx.excalidraw.api.getSceneElementsIncludingDeleted().find((e: any) => e.id === 'a')
  assert.equal(a.x, 50)
  assert.equal(a.version, 5)
  ctx.session.dispose()
})

void test('restore results and undo resets clear the undo stack; viewers never save (B38, B62)', async () => {
  const ctx = await setup({ role: 'viewer' })
  ctx.refs.userHasInteractedRef.current = true
  ctx.excalidraw.setElements([el('a')])
  change(ctx)
  await sleep(40)
  assert.equal(saves(ctx.cloud), 0, 'viewer edits are not persisted')
  ctx.adapter.applyScene({ elements: [el('r', 9)], appState: {}, files: {} }, { clearUndo: true })
  assert.equal(ctx.excalidraw.undoClears, 1)
  assert.equal(ctx.excalidraw.updates.at(-1)?.captureUpdate, 'NEVER')
  ctx.session.dispose()
})

void test('a deletion that keeps its version is bumped and re-applied locally (B36)', async () => {
  const ctx = await setup()
  ctx.refs.userHasInteractedRef.current = true
  ctx.excalidraw.setElements([el('a', 2)])
  change(ctx)
  await waitFor(() => ctx.cloud.heads.has(ctx.boardId) && !ctx.session.status$.get().pending, 2000)
  const before = saves(ctx.cloud)
  // Excalidraw undo can restore an element without raising its version.
  ctx.excalidraw.setElements([el('a', 2, 1, { isDeleted: true })])
  change(ctx)
  const local = ctx.excalidraw.api.getSceneElementsIncludingDeleted().find((e: any) => e.id === 'a')
  assert.equal(local.isDeleted, true)
  assert.ok(local.version > 2, 'the bump came back as a local-bump update and was applied')
  await waitFor(() => saves(ctx.cloud) > before && !ctx.session.status$.get().pending, 2000)
  const persisted = (await headElements(ctx.cloud, ctx.boardId)).find((e) => e.id === 'a')
  assert.equal(persisted.version, local.version, 'persisted version equals the local/broadcast version (B37)')
  ctx.session.dispose()
})

void test('remote updates wait while the user is mid-gesture, then merge (no dropped in-progress drawing)', async () => {
  const ctx = await setup()
  ctx.excalidraw.setAppState({ newElement: { id: 'drawing' }, cursorButton: 'down' })
  ctx.adapter.applyRemote({ source: 'room', elements: [el('peer', 2)], seq: 1 })
  assert.equal(ctx.excalidraw.updates.length, 0, 'nothing applied during the gesture')
  ctx.frames.flush()
  assert.equal(ctx.excalidraw.updates.length, 0, 'still waiting while the pointer is down')
  ctx.excalidraw.setAppState({ newElement: null, cursorButton: 'up' })
  ctx.frames.flush()
  assert.ok(ctx.excalidraw.api.getSceneElementsIncludingDeleted().some((e: any) => e.id === 'peer'))
  assert.equal(ctx.excalidraw.updates[0].captureUpdate, 'NEVER')
  ctx.session.dispose()
})

void test('a stale rendered copy never resurrects a newer remote deletion', async () => {
  const ctx = await setup()
  ctx.refs.userHasInteractedRef.current = true
  ctx.excalidraw.setElements([el('x', 1)])
  change(ctx)
  await waitFor(() => ctx.cloud.heads.has(ctx.boardId), 2000)
  // A peer deletes x (v2) while this canvas still renders x v1 (e.g. the apply was deferred by a gesture).
  ctx.excalidraw.setAppState({ cursorButton: 'down' })
  ctx.adapter.applyRemote({ source: 'room', elements: [el('x', 2, 1, { isDeleted: true })], seq: 99 })
  ctx.excalidraw.setElements([el('x', 1), el('y', 1)]) // the user's gesture adds y; x is the stale copy
  change(ctx)
  ctx.excalidraw.setAppState({ cursorButton: 'up' })
  ctx.frames.flush()
  const x = ctx.excalidraw.api.getSceneElementsIncludingDeleted().find((e: any) => e.id === 'x')
  assert.equal(x.isDeleted, true, 'the newer deletion wins on the canvas')
  await ctx.session.flush()
  await waitFor(() => !ctx.session.status$.get().pending, 2000)
  const head = (await headElements(ctx.cloud, ctx.boardId)).find((e) => e.id === 'x')
  assert.ok(!head || head.isDeleted || head.version === 1, 'x was not resurrected above the deletion')
  ctx.session.dispose()
})

// ---- Fractional-index normalisation (dev stress 2026-11-27, finding 3) ----

const record = (element: any, uid: string) => ({
  version: element.version,
  versionNonce: element.versionNonce,
  data: serializeElement(element),
  updatedBy: uid,
  updatedAt: Date.now(),
})
const byId = (ctx: Awaited<ReturnType<typeof setup>>) =>
  new Map<string, any>(ctx.excalidraw.api.getSceneElementsIncludingDeleted().map((e: any) => [e.id, e]))

void test('index normalisation of a remote merge is not an edit: never saved or broadcast, never beats a deletion', async () => {
  const server = new FakeRoomServer()
  const mine = new FakeRoomTransport(server, 'user-a')
  // Excalidraw re-indexes with a random nonce; the lowest one wins every version tie, as in the 1-in-101 run.
  const ctx = await setup({ room: mine, excalidraw: { normalizeIndices: true, nonce: () => 1 } })
  const peer = new FakeRoomTransport(server, 'user-b')
  await peer.joinSession({ uid: 'user-b', joinedAt: 0, canEdit: true })
  await waitFor(() => ctx.session.room.mode$.get() === 'collab', 2000, 'collab')
  ctx.refs.userHasInteractedRef.current = true
  // This tab appends "mine" after the last element ...
  ctx.excalidraw.setElements([el('mine', 1, 50, { index: 'a1' })])
  change(ctx)
  await waitFor(() => ctx.cloud.heads.has(ctx.boardId) && !ctx.session.status$.get().pending, 2000, 'mine saved')
  await sleep(150)
  const commits = saves(ctx.cloud)
  const writes = mine.writes.length
  // ... while the peer appended "theirs" after the same element and got the same key.
  const theirs = el('theirs', 1, 500, { index: 'a1' })
  await peer.writeElement('theirs', record(theirs, 'user-b'))
  await waitFor(() => byId(ctx).has('theirs'), 2000, 'remote applied')
  assert.ok(ctx.excalidraw.reindexed >= 1, 'Excalidraw re-indexed the colliding keys')
  change(ctx) // Excalidraw's echo onChange
  ctx.frames.flush() // the guard ends and saves the editor scene
  await sleep(150)
  const rendered = byId(ctx)
  assert.ok(rendered.get('mine').index < rendered.get('theirs').index, 'the canvas keeps valid, distinct keys')
  assert.equal(rendered.get('theirs').version, 1, 'a re-index is not a new version of the peer element')
  assert.equal(rendered.get('mine').version, 1, 'a re-index is not a new version of our element')
  assert.deepEqual(
    mine.writes.slice(writes).map((w) => `${w.id}@${w.record.version}`),
    [],
    'nothing broadcast',
  )
  assert.equal(saves(ctx.cloud), commits, 'nothing saved')
  // The owner deletes its element: Excalidraw bumps it to v2 with its own nonce.
  const committed = await peer.writeElement(
    'theirs',
    record({ ...theirs, version: 2, versionNonce: 400, isDeleted: true }, 'user-b'),
  )
  assert.equal(committed, true, 'the deletion is the room record')
  await waitFor(() => byId(ctx).get('theirs')?.isDeleted === true, 2000, 'deletion rendered')
  // Later edits here never resurrect it.
  ctx.excalidraw.setElements(
    ctx.excalidraw.api
      .getSceneElementsIncludingDeleted()
      .map((e: any) => (e.id === 'mine' ? { ...e, x: 99, version: e.version + 1, versionNonce: 77 } : e)),
  )
  change(ctx)
  await waitFor(() => saves(ctx.cloud) > commits && !ctx.session.status$.get().pending, 2000, 'edit saved')
  const head = new Map((await headElements(ctx.cloud, ctx.boardId)).map((e) => [e.id, e]))
  assert.equal(head.get('mine').x, 99)
  assert.ok(!head.get('theirs') || head.get('theirs').isDeleted, 'the head never holds the deleted element live')
  assert.ok(
    mine.writes.every((w) => w.id !== 'theirs'),
    'this tab never wrote the element it never edited',
  )
  ctx.session.dispose()
})

/** Fractional keys in code-unit order, as the dev stress generator makes them ('d' + 4 base-62 digits). */
function fractionalKey(i: number): string {
  const digits = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
  let key = ''
  for (let k = 0; k < 4; k++) {
    key = digits[i % 62] + key
    i = Math.floor(i / 62)
  }
  return `d${key}`
}

/**
 * A board whose persisted scene is a full-write base plus two small deltas (an edit of the first
 * element and a new stroke on top), as in the dev stress `size` area. `boundElements: null` as
 * Excalidraw creates elements: its `restoreElements` turns that into [] on load.
 */
async function baseWithDeltas(count: number) {
  const cloud = new MemoryCloudBackend()
  const boardId = board()
  const elements = Array.from({ length: count }, (_, i) =>
    el(`s-${i}`, 1, 1000 + i, { index: fractionalKey(i), boundElements: null, groupIds: [] }),
  )
  await commitWholeScene(cloud, boardId, { elements, appState: {}, files: {} }, { ownerId: 'user-a', projectId: 'project-1' })
  const edited = { ...elements[0], x: 30, version: 2, versionNonce: 7 }
  await cloud.putDelta(boardId, 'edit', { elements: [edited] }, { createdAt: 1 })
  await cloud.putDelta(
    boardId,
    'stroke',
    { elements: [el('stroke', 1, 9, { type: 'freedraw', index: fractionalKey(count), boundElements: null, groupIds: [], lastCommittedPoint: [4, 2] })] },
    { createdAt: 2 },
  )
  return { cloud, boardId }
}

/** Opens the board like a cold open: the loaded scene through Excalidraw's `restoreElements`. */
async function coldOpen(cloud: MemoryCloudBackend, boardId: string) {
  const ctx = await setup({ cloud, boardId, excalidraw: { normalizeIndices: true } })
  ctx.excalidraw.setElements(ctx.excalidraw.restore(ctx.loaded.scene.elements))
  change(ctx) // first onChange, before any interaction
  return ctx
}

const stampsOf = (elements: readonly any[]) => elements.map((e) => `${e.id}:${e.index}:${e.version}:${e.versionNonce}`)

void test('a board saved as base + deltas opens exactly as persisted: no re-index, no version bump', async () => {
  const { cloud, boardId } = await baseWithDeltas(300)
  const persisted = await headElements(cloud, boardId)
  assert.equal(persisted.length, 301)
  assert.deepEqual(
    persisted.map((e) => e.id),
    [...persisted].sort((a, b) => (a.index < b.index ? -1 : 1)).map((e) => e.id),
    'readers (thumbnails, export) get the fold in z-order: the stroke on top',
  )
  const ctx = await coldOpen(cloud, boardId)
  assert.equal(ctx.excalidraw.reindexed, 0, 'restoreElements re-indexed nothing')
  assert.deepEqual(stampsOf(ctx.excalidraw.api.getSceneElementsIncludingDeleted()), stampsOf(persisted))
  ctx.session.dispose()
})

void test('a compacted base (server fold) opens without a re-index, alone or with a newer delta', async () => {
  const { cloud, boardId } = await baseWithDeltas(300)
  await cloud.compact(boardId)
  const compacted = await headElements(cloud, boardId)
  const ctx = await coldOpen(cloud, boardId)
  assert.equal(ctx.excalidraw.reindexed, 0, 'compacted base: nothing re-indexed')
  assert.deepEqual(stampsOf(ctx.excalidraw.api.getSceneElementsIncludingDeleted()), stampsOf(compacted))
  ctx.session.dispose()
  // A z-order change after the compaction (s-5 brought to front) plus an edit lower down.
  const front = compacted.find((e) => e.id === 's-5')
  await cloud.putDelta(boardId, 'front', { elements: [{ ...front, index: fractionalKey(400), version: 2, versionNonce: 3 }] }, { createdAt: 3 })
  const reopened = await coldOpen(cloud, boardId)
  assert.equal(reopened.excalidraw.reindexed, 0, 'compacted base + delta: nothing re-indexed')
  const rendered = reopened.excalidraw.api.getSceneElementsIncludingDeleted()
  assert.equal(rendered.at(-1).id, 's-5', 'brought to front')
  assert.deepEqual(stampsOf(rendered), stampsOf(await headElements(cloud, boardId)))
  reopened.session.dispose()
})

void test('the first edit after a reopen saves the edited element only (restore defaults are not edits)', async () => {
  const { cloud, boardId } = await baseWithDeltas(300)
  const persisted = await headElements(cloud, boardId)
  const ctx = await coldOpen(cloud, boardId)
  const stroke = byId(ctx).get('stroke')
  assert.equal(stroke.boundElements, null, 'the persisted value, not restore’s []')
  assert.deepEqual(stroke.lastCommittedPoint, [4, 2])
  ctx.refs.userHasInteractedRef.current = true
  ctx.excalidraw.setElements(
    ctx.excalidraw.api
      .getSceneElementsIncludingDeleted()
      .map((e: any) => (e.id === 's-7' ? { ...e, y: 50, version: e.version + 1, versionNonce: 5 } : e)),
  )
  const deltas = ctx.cloud.calls.createDelta
  const commits = ctx.cloud.calls.commit
  change(ctx)
  await waitFor(() => saves(cloud) > deltas + commits && !ctx.session.status$.get().pending, 2000, 'edit saved')
  assert.equal(ctx.cloud.calls.commit, commits, 'a delta, not a full write')
  const after = new Map((await headElements(cloud, boardId)).map((e) => [e.id, e]))
  const reversioned = persisted.filter((e) => {
    const now = after.get(e.id)
    return now.version !== e.version || now.versionNonce !== e.versionNonce
  })
  assert.deepEqual(reversioned.map((e) => e.id), ['s-7'], 'only the edited element has a new version')
  ctx.session.dispose()
})

void test('a saved shape without groupIds keeps the ones restore gave it (Excalidraw crashes without them)', async () => {
  const cloud = new MemoryCloudBackend()
  const boardId = board()
  const incomplete = el('incomplete', 1, 1000, { index: fractionalKey(0), boundElements: null })
  delete (incomplete as any).groupIds
  await commitWholeScene(cloud, boardId, { elements: [incomplete], appState: {}, files: {} }, { ownerId: 'user-a', projectId: 'project-1' })
  const ctx = await coldOpen(cloud, boardId)
  const shape = byId(ctx).get('incomplete')
  assert.deepEqual(shape.groupIds, [], 'the canvas keeps the repaired value')
  assert.equal(shape.boundElements, null, 'other restore defaults still give way to the persisted value')
  assert.equal(shape.version, 1, 'opening is not an edit')
  ctx.session.dispose()
})

void test('load normalisation of colliding keys is not saved with the first edit', async () => {
  const cloud = new MemoryCloudBackend()
  const boardId = board()
  // Two clients appended concurrently earlier; the head holds both with the same key.
  await commitWholeScene(
    cloud,
    boardId,
    { elements: [el('p', 1, 5, { index: 'a1', groupIds: [] }), el('q', 1, 6, { index: 'a1', groupIds: [] })], appState: {}, files: {} },
    { ownerId: 'user-a', projectId: 'project-1' },
  )
  const ctx = await setup({ cloud, boardId, excalidraw: { normalizeIndices: true, nonce: () => 1 } })
  // Excalidraw's initialData path: restoreElements re-indexes the duplicates (a version bump each).
  ctx.excalidraw.setElements(ctx.excalidraw.restore(ctx.loaded.scene.elements))
  assert.equal(ctx.excalidraw.reindexed, 1, 'Excalidraw re-indexed the later duplicate')
  change(ctx) // first onChange, before any interaction
  ctx.refs.userHasInteractedRef.current = true
  ctx.excalidraw.setElements([...ctx.excalidraw.api.getSceneElementsIncludingDeleted(), el('new', 1, 9, { index: 'a2' })])
  const before = saves(cloud)
  change(ctx)
  await waitFor(() => saves(cloud) > before && !ctx.session.status$.get().pending, 2000, 'saved')
  const head = new Map((await headElements(cloud, boardId)).map((e) => [e.id, e]))
  assert.ok(head.has('new'))
  assert.equal(head.get('p').version, 1, 'load normalisation is not an edit')
  assert.equal(head.get('q').version, 1, 'load normalisation is not an edit')
  assert.equal(head.get('p').index, 'a1', 'the persisted key stays the author’s')
  assert.equal(head.get('q').index, 'a1', 'the persisted key stays the author’s')
  // A real edit of the re-indexed element is one version up and carries the canvas key.
  const q = byId(ctx).get('q')
  ctx.excalidraw.setElements(
    ctx.excalidraw.api
      .getSceneElementsIncludingDeleted()
      .map((e: any) => (e.id === 'q' ? { ...e, x: 5, version: e.version + 1, versionNonce: 31 } : e)),
  )
  const beforeEdit = saves(cloud)
  change(ctx)
  await waitFor(() => saves(cloud) > beforeEdit && !ctx.session.status$.get().pending, 2000, 'edit')
  const edited = (await headElements(cloud, boardId)).find((e) => e.id === 'q')
  assert.equal(edited.version, 2)
  assert.equal(edited.index, q.index)
  assert.notEqual(edited.index, 'a1')
  ctx.session.dispose()
})

/** Counts `new Map(array)` / `new Set(array)` over at least `min` entries while `run` runs. */
function countBigCollections(min: number, run: () => void): number {
  const OriginalMap = globalThis.Map
  const OriginalSet = globalThis.Set
  let count = 0
  const big = (iterable: any) => Array.isArray(iterable) && iterable.length >= min
  globalThis.Map = class extends OriginalMap<any, any> {
    constructor(iterable?: any) {
      super(iterable)
      if (big(iterable)) count++
    }
  } as MapConstructor
  globalThis.Set = class extends OriginalSet<any> {
    constructor(iterable?: any) {
      super(iterable)
      if (big(iterable)) count++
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

void test('drawing on a big board: onChange builds no map over the whole scene per frame; vanished elements still become tombstones (B01)', async () => {
  const ctx = await setup()
  ctx.refs.userHasInteractedRef.current = true
  const board = Array.from({ length: 3000 }, (_, i) => el(`e${i}`, 1, 1, { x: i, index: `a${String(i).padStart(5, '0')}` }))
  ctx.excalidraw.setElements(board)
  change(ctx)
  const stroke: any = el('stroke', 1, 1, { index: 'b0' })
  const big = countBigCollections(1000, () => {
    for (let frame = 1; frame <= 20; frame++) {
      stroke.version = frame
      stroke.versionNonce = frame
      stroke.x = frame
      ctx.excalidraw.setElements([...board, stroke])
      change(ctx)
    }
  })
  assert.equal(big, 0, 'adapter and session do per-frame work without whole-scene maps')
  // A programmatic replace that drops an element still tombstones it (the slow path).
  ctx.excalidraw.setElements([...board.slice(1), stroke])
  change(ctx)
  await ctx.session.flush()
  const head = await headElements(ctx.cloud, ctx.boardId)
  assert.equal(head.find((e: any) => e.id === 'e0')?.isDeleted, true)
  assert.equal(head.find((e: any) => e.id === 'stroke')?.version, 20)
  ctx.session.dispose()
})
