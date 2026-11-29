// Unit tests: v2 merge rules, restore transform, tombstones, version tracking, wire format.
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  VersionGuard,
  buildVersionIndex,
  canonicalStringify,
  contentSignature,
  mergeElements,
  pruneTombstones,
  rebaseStaleLocal,
  referencedFileIds,
  replaceSceneTransform,
  unpersistedElements,
  winsOver,
} from '../../apps/whiteboard/src/features/board-core/merge'
import {
  DAY_MS,
  SceneFormatError,
  decodeSceneObject,
  encodeSceneObject,
  packSceneObject,
  fileObjectPath,
  isSceneObjectPathFor,
  sceneHeadPath,
  sceneObjectPath,
  versionPath,
} from '../../apps/whiteboard/src/features/board-core/format'
import {
  cleanPayload,
  parseElementRecord,
  serializeElement,
} from '../../apps/whiteboard/src/features/board-core/room-transport'
import { bytesToDataUrl, dataUrlToBytes } from '../../apps/whiteboard/src/features/board-core/runtime'
import { SceneContentTracker } from '../../apps/whiteboard/src/features/board-core/dirty'
import { el } from './fakes'

void test('LWW: higher version wins, tie goes to lower nonce, inputs not mutated (B15, B39, B42)', () => {
  const local = [el('a', 2, 50), el('b', 3, 10), el('c', 1, 1)]
  const remote = [el('a', 3, 99), el('b', 3, 5), el('d', 1, 1)]
  const before = JSON.stringify(local)
  const merged = mergeElements(local, remote)
  assert.deepEqual(
    merged.map((e) => [e.id, e.version, e.versionNonce]),
    [
      ['a', 3, 99],
      ['b', 3, 5],
      ['c', 1, 1],
      ['d', 1, 1],
    ],
  )
  assert.equal(JSON.stringify(local), before)
  // Commutative winner set
  const reverse = mergeElements(remote, local)
  assert.deepEqual(
    new Map(reverse.map((e) => [e.id, e.versionNonce])),
    new Map(merged.map((e) => [e.id, e.versionNonce])),
  )
  assert.equal(winsOver(el('x', 1, 1), null), true)
  assert.equal(winsOver(el('x', 1, 5), el('x', 1, 5)), false, 'identical stamps do not replace')
})

void test('stale half-finished gesture never beats the final element (B39)', () => {
  const intermediate = el('a', 7, 300, { x: 50 })
  const final = el('a', 8, 900, { x: 100 })
  assert.equal(mergeElements([intermediate], [final])[0].x, 100)
  assert.equal(mergeElements([final], [intermediate])[0].x, 100)
})

void test('tombstone pruning past the horizon; undated tombstones kept', () => {
  const now = Date.now()
  const elements = [
    el('old', 3, 1, { isDeleted: true, updated: now - 31 * DAY_MS }),
    el('recent', 3, 1, { isDeleted: true, updated: now - 29 * DAY_MS }),
    el('undated', 3, 1, { isDeleted: true, updated: undefined }),
    el('active-old', 3, 1, { updated: now - 400 * DAY_MS }),
  ]
  assert.deepEqual(
    pruneTombstones(elements, now).map((e) => e.id),
    ['recent', 'undated', 'active-old'],
  )
})

void test('stale local base past the horizon re-bases instead of resurrecting', () => {
  const now = Date.now()
  const baseTime = now - 40 * DAY_MS
  const local = [
    el('deleted-remotely', 2, 1, { updated: baseTime - 1000 }),
    el('new-local', 1, 1, { updated: now - DAY_MS }),
    el('kept', 1, 1, { updated: baseTime - 5 }),
  ]
  const cloud = [el('kept', 4, 1)]
  assert.deepEqual(
    rebaseStaleLocal(local, cloud, baseTime, now).map((e) => e.id),
    ['new-local', 'kept'],
  )
  // Within the horizon nothing is dropped (cloud still has tombstones).
  assert.equal(rebaseStaleLocal(local, cloud, now - DAY_MS, now).length, 3)
})

void test('restore transform bumps above current and tombstones absent elements (ADR §2.2, B05)', () => {
  let nonce = 1000
  const current = [el('a', 10, 1, { x: 5 }), el('b', 4, 1), el('gone', 2, 1, { isDeleted: true })]
  const version = [el('a', 3, 7, { x: 1 }), el('c', 6, 7)]
  const restored = replaceSceneTransform(current, version, { now: 42, nonce: () => nonce++ })
  const byId = new Map(restored.map((e) => [e.id, e]))
  assert.equal(byId.get('a')!.version, 11)
  assert.equal(byId.get('a')!.x, 1)
  assert.equal(byId.get('c')!.version, 7)
  assert.equal(byId.get('b')!.isDeleted, true)
  assert.equal(byId.get('b')!.version, 5)
  assert.equal(byId.get('gone'), current[2], 'already-deleted elements untouched')
  // The restore wins LWW against the current scene from either side.
  for (const merged of [mergeElements(current, restored), mergeElements(restored, current)]) {
    const m = new Map(merged.map((e) => [e.id, e]))
    assert.equal(m.get('a')!.x, 1)
    assert.equal(m.get('b')!.isDeleted, true)
    assert.ok(m.get('c'))
  }
  // A concurrent edit made after the restore (higher version) still wins (offline work kept).
  const later = el('a', 12, 1, { x: 99 })
  assert.equal(mergeElements(restored, [later]).find((e) => e.id === 'a')!.x, 99)
})

void test('persisted-version tracking finds only local versions newer than the head', () => {
  const head = buildVersionIndex([el('a', 2, 5), el('b', 3, 5)])
  const local = [el('a', 2, 5), el('b', 3, 4), el('c', 1, 1), el('a2', 1, 1)]
  assert.deepEqual(
    unpersistedElements(local, head).map((e) => e.id),
    ['b', 'c', 'a2'],
  )
})

void test('VersionGuard bumps deletions / resurrections that kept their version, idempotently (B36, B38)', () => {
  let nonce = 1
  const guard = new VersionGuard(() => nonce++)
  guard.observe([el('a', 5, 100)])
  // Undo resurrection that reuses version 5 with different content
  const first = guard.normalize([el('a', 5, 100, { isDeleted: true })])
  assert.equal(first.bumped.length, 1)
  assert.equal(first.elements[0].version, 6)
  // Re-entrant call with the same (unbumped) element: no second bump
  const again = guard.normalize([el('a', 5, 100, { isDeleted: true })])
  assert.equal(again.bumped.length, 0)
  assert.equal(again.elements[0].version, 5)
  // Same content, metadata-only difference: no bump (B35)
  guard.observe([el('b', 3, 3, { updated: 1 })])
  assert.equal(guard.normalize([el('b', 3, 3, { updated: 2 })]).bumped.length, 0)
  // A normal edit with a higher version passes through
  assert.equal(guard.normalize([el('a', 9, 1)]).bumped.length, 0)
})

void test('content signatures ignore transport fields; canonical JSON sorts keys (B22, B35)', () => {
  assert.equal(
    contentSignature(el('a', 1, 1, { updated: 1 })),
    contentSignature(el('a', 9, 7, { updated: 2, lastModifiedBy: 'x' })),
  )
  assert.notEqual(contentSignature(el('a', 1, 1)), contentSignature(el('a', 1, 1, { x: 3 })))
  assert.equal(
    canonicalStringify({ b: 1, a: { d: 1, c: [2, { f: 1, e: 0 }] } }),
    canonicalStringify({ a: { c: [2, { e: 0, f: 1 }], d: 1 }, b: 1 }),
  )
  const tracker = new SceneContentTracker()
  const base = [el('a', 1, 1)]
  assert.equal(
    tracker.isDirty({ elements: [el('a', 4, 9)], appState: {}, files: {} }, base, {}),
    false,
    'undo back to committed is clean (B66)',
  )
  assert.equal(tracker.isDirty({ elements: [el('a', 4, 9, { x: 1 })], appState: {}, files: {} }, base, {}), true)
  assert.equal(tracker.isDirty({ elements: [el('a', 1, 1)], appState: { theme: 'dark' }, files: {} }, base, {}), true)
  assert.equal(
    tracker.isDirty({ elements: [el('z', 1, 1, { isDeleted: true })], appState: {}, files: {} }, base, {}),
    false,
  )
})

void test('format: paths, gzip codec round trip, validation', async () => {
  assert.equal(sceneHeadPath('b1'), 'sceneHeads/b1')
  assert.equal(versionPath('b1', 3), 'sceneHeads/b1/versions/3')
  assert.equal(sceneObjectPath('b1', 4, 'uuid-0001'), 'boards/b1/scenes/4-uuid-0001.json.gz')
  assert.equal(fileObjectPath('b1', 'f'), 'boards/b1/files/f')
  assert.ok(isSceneObjectPathFor('b1', sceneObjectPath('b1', 4, 'abcd-efgh')))
  assert.equal(isSceneObjectPathFor('b1', sceneObjectPath('b2', 4, 'abcd-efgh')), false)
  assert.throws(() => sceneHeadPath('a/b'))
  const scene = {
    formatVersion: 2 as const,
    elements: [el('a', 1, 1, { text: 'héllo 😀' })],
    appState: { theme: 'dark' },
    files: {},
    fileIds: [],
  }
  const encoded = await packSceneObject(scene)
  assert.equal(encoded.bytes[0], 0x1f)
  assert.equal(encoded.bytes[1], 0x8b)
  assert.match(encoded.sha256, /^[0-9a-f]{64}$/)
  assert.deepEqual(await decodeSceneObject(encoded.bytes), scene)
  await assert.rejects(decodeSceneObject(new Uint8Array([1, 2, 3])), SceneFormatError)
  await assert.rejects(encodeSceneObject({ ...scene, elements: [el('a'), el('a')] }), /duplicate/)
  assert.deepEqual(
    referencedFileIds([el('i', 1, 1, { fileId: 'f2' }), el('j', 1, 1, { fileId: 'f1', isDeleted: true })]),
    ['f1', 'f2'],
  )
})

void test('wire format: ASCII-escaped JSON keeps Unicode (B33); complete elements only (B44); clean payloads (B53)', () => {
  const element = el('u', 1, 1, { text: '日本語 😀 \u{1F600}' })
  const data = serializeElement(element)
  assert.ok(
    [...data].every((char) => char.charCodeAt(0) < 0x80),
    'ASCII only',
  )
  assert.deepEqual(
    parseElementRecord('u', { version: 1, versionNonce: 1, data, updatedBy: 'x', updatedAt: 0 }),
    element,
  )
  assert.equal(
    parseElementRecord('u', { version: 1, versionNonce: 1, data: '{"id":"u"}', updatedBy: 'x', updatedAt: 0 }),
    null,
  )
  assert.equal(parseElementRecord('other', { version: 1, versionNonce: 1, data, updatedBy: 'x', updatedAt: 0 }), null)
  assert.deepEqual(
    cleanPayload({ a: undefined, b: NaN, c: Infinity, d: 1, e: { f: undefined, g: 'x' }, h: [1, NaN, 2] }),
    { d: 1, e: { g: 'x' }, h: [1, 2] },
  )
  const bytes = new Uint8Array([0, 1, 2, 250, 255])
  assert.deepEqual(dataUrlToBytes(bytesToDataUrl(bytes, 'image/png')), { bytes, mimeType: 'image/png' })
})

void test('VersionGuard.normalize costs what changed, not the scene size (dev stress finding 4)', () => {
  // Elements whose content reads are counted: a content signature reads every field.
  let reads = 0
  const counted = (id: string) => {
    const element: any = el(id, 1, 1)
    Object.defineProperty(element, 'x', { enumerable: true, get: () => (reads++, 0) })
    return element
  }
  const scene = Array.from({ length: 2000 }, (_, i) => counted(`e${i}`))
  const guard = new VersionGuard(() => 7)
  guard.observe(scene.map((element) => ({ ...element, x: 0 }))) // the session's own copies
  guard.normalize(scene) // first onChange: compares content once per element
  reads = 0
  for (let frame = 0; frame < 20; frame++) {
    const moved = el('stroke', frame + 1, frame + 1, { x: frame })
    assert.equal(guard.normalize([...scene, moved]).bumped.length, 0)
  }
  assert.equal(reads, 0, 'unchanged elements are not re-signed on every onChange')
  // Same stamp, different content is still a deletion/resurrection that kept its version (B36).
  const { bumped } = guard.normalize([{ ...el('e5', 1, 1, { x: 0 }), isDeleted: true }])
  assert.equal(bumped.length, 1)
  assert.equal(bumped[0].version, 2)
})

void test('off-thread scene decode: chunked result equals decodeSceneObject; scene errors stay SceneFormatError', async () => {
  const { encodeSceneObject, decodeSceneObject: decode, SceneFormatError } = await import(
    '../../apps/whiteboard/src/features/board-core/format'
  )
  const decoder = await import('../../apps/whiteboard/src/features/board-core/scene-decode')
  // Run the real worker module in-process: `self` is a fake worker scope.
  const scope: any = {}
  ;(globalThis as any).self = scope
  await import('../../apps/whiteboard/src/features/board-core/scene-decode.worker')
  delete (globalThis as any).self
  let terminated = 0
  class InProcessWorker {
    onmessage: ((event: { data: unknown }) => void) | null = null
    onerror: unknown = null
    postMessage(data: unknown) {
      scope.postMessage = (message: unknown) => setTimeout(() => this.onmessage?.({ data: message }))
      void scope.onmessage({ data })
    }
    terminate() {
      terminated++
    }
  }
  decoder.setSceneDecodeWorkerFactory(() => new InProcessWorker() as unknown as Worker)
  try {
    const elements = Array.from({ length: 5000 }, (_, i) =>
      el(`e${i}`, 1, 1, { points: Array.from({ length: 30 }, (_, k) => [k * Math.random(), k]) }),
    )
    const bytes = await encodeSceneObject({ formatVersion: 2, elements, appState: { theme: 'dark' }, files: {}, fileIds: [] })
    assert.ok(bytes.byteLength >= decoder.OFF_THREAD_DECODE_MIN_BYTES, `${bytes.byteLength} bytes is off-thread size`)
    assert.deepEqual(await decoder.decodeSceneObjectOffThread(bytes), await decode(bytes))
    assert.equal(terminated, 1)
    const broken = new Uint8Array(decoder.OFF_THREAD_DECODE_MIN_BYTES + 10)
    await assert.rejects(decoder.decodeSceneObjectOffThread(broken), (error: Error) => error instanceof SceneFormatError)
  } finally {
    decoder.setSceneDecodeWorkerFactory(null)
  }
})
