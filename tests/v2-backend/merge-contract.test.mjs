/**
 * The compactor's merge must be the client's merge (delta saves, docs/rework/delta-saves-design.md §2.3):
 *   functions/src/v2/merge.ts  <->  apps/whiteboard/src/features/board-core/merge.ts (+ cloud-object.ts)
 * Randomized inputs with a fixed seed, including tombstones, exact version ties and nonce ties.
 * Runs without emulators (like format-contract.test.mjs).
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const { tsImport } = await import(
  pathToFileURL(join(repoRoot, 'packages', 'mcp', 'node_modules', 'tsx', 'dist', 'esm', 'api', 'index.mjs')).href
)
const load = (...parts) => tsImport(pathToFileURL(join(repoRoot, ...parts)).href, import.meta.url)

const server = await load('functions', 'src', 'v2', 'merge.ts')
const serverFormat = await load('functions', 'src', 'v2', 'format.ts')
const client = await load('apps', 'whiteboard', 'src', 'features', 'board-core', 'merge.ts')
const clientObject = await load('apps', 'whiteboard', 'src', 'features', 'board-core', 'cloud-object.ts')

const DAY = 86_400_000
const NOW = Date.UTC(2026, 10, 29, 12)
const FILE_IDS = ['f_a', 'f_b', 'f_c', 'f_d']

/** mulberry32: small deterministic PRNG, so a failure is reproducible from its seed. */
function rng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const pick = (random, list) => list[Math.floor(random() * list.length)]
const int = (random, max) => Math.floor(random() * max)

/**
 * A random element from a small id pool with small version/nonce ranges (many exact ties).
 * `stampContent`: content is a function of (id, version, nonce), so identical stamps mean identical
 * elements (what real scenes guarantee); otherwise ties may carry different content.
 */
function randomElement(random, { stampContent = false } = {}) {
  const n = int(random, 10)
  const version = 1 + int(random, 4)
  const versionNonce = int(random, 3)
  // With stampContent, a second PRNG seeded by the stamp decides the content.
  const content = stampContent ? rng(n * 100 + version * 10 + versionNonce + 1) : random
  const image = content() < 0.3
  const element = {
    id: `e${n}`,
    type: image ? 'image' : 'rectangle',
    x: int(content, 100),
    y: 0,
    version,
    versionNonce,
    isDeleted: content() < 0.3,
    // Inside and outside the 30-day tombstone horizon; sometimes undated.
    ...(content() < 0.9 ? { updated: NOW - int(content, 45) * DAY } : {}),
  }
  if (image) element.fileId = pick(content, FILE_IDS)
  return element
}
const randomElements = (random, max, options) => Array.from({ length: int(random, max) }, () => randomElement(random, options))

const ITERATIONS = 400

void test('mergeElements, pruneTombstones, referencedFileIds and compareStamps match the client', () => {
  for (let seed = 1; seed <= ITERATIONS; seed++) {
    const random = rng(seed)
    const local = randomElements(random, 12)
    const remote = randomElements(random, 12)
    const message = `seed ${seed}`
    assert.deepEqual(server.mergeElements(local, remote), client.mergeElements(local, remote), `mergeElements ${message}`)
    const merged = client.mergeElements(local, remote)
    assert.deepEqual(server.pruneTombstones(merged, NOW), client.pruneTombstones(merged, NOW), `pruneTombstones ${message}`)
    assert.deepEqual(server.referencedFileIds(merged), client.referencedFileIds(merged), `referencedFileIds ${message}`)
    const [a, b] = [randomElement(random), randomElement(random)]
    assert.equal(Math.sign(server.compareStamps(a, b)), Math.sign(client.compareStamps(a, b)), `compareStamps ${message}`)
    assert.equal(server.winsOver(a, b), client.winsOver(a, b), `winsOver ${message}`)
  }
  // Defaults and edge cases.
  assert.deepEqual(server.mergeElements(), client.mergeElements())
  assert.equal(server.winsOver({ version: 1, versionNonce: 1 }, null), true)
  const tie = [{ id: 'x', version: 2, versionNonce: 5, x: 1 }]
  const tieOther = [{ id: 'x', version: 2, versionNonce: 5, x: 2 }]
  assert.deepEqual(server.mergeElements(tie, tieOther), tie, 'identical stamps keep the first copy')
  assert.deepEqual(server.mergeElements([{ id: 'x', version: 2, versionNonce: 5 }], [{ id: 'x', version: 2, versionNonce: 4 }])[0].versionNonce, 4, 'lower nonce wins a version tie')
})

const metadata = (id) => ({ id, mimeType: 'image/png', created: 1 })

void test('folding one delta equals the client composing the same save onto the base', () => {
  for (let seed = 1; seed <= ITERATIONS; seed++) {
    const random = rng(10_000 + seed)
    const base = serverFormat.createSceneObject({
      elements: client.mergeElements(randomElements(random, 12, { stampContent: true })),
      appState: { theme: 'light', viewBackgroundColor: '#fff' },
      files: Object.fromEntries(FILE_IDS.filter(() => random() < 0.7).map((id) => [id, metadata(id)])),
    })
    const elements = client.mergeElements(randomElements(random, 8, { stampContent: true }))
    const fileIds = FILE_IDS.filter(() => random() < 0.5)
    const appState = random() < 0.5 ? { theme: 'dark', zoom: { value: 2 } } : undefined
    const body = { elements, appState, files: Object.fromEntries(fileIds.map((id) => [id, metadata(id)])), fileIds }
    // The client scene carries bytes; composeSceneObject keeps metadata only.
    const files = Object.fromEntries(fileIds.map((id) => [id, { ...metadata(id), dataURL: 'data:image/png;base64,AA==' }]))
    const expected = clientObject.composeSceneObject({ elements, appState: appState ?? {}, files }, base, NOW)
    const folded = server.foldDeltas(base, [{ id: 'd1', createdAtMs: NOW, body }], NOW)
    assert.deepEqual(folded, expected, `seed ${seed}`)
  }
})

/** Element stamps by id: what an LWW merge decides, independent of array order. */
const stamps = (elements) =>
  Object.fromEntries(elements.map((element) => [element.id, `${element.version}:${element.versionNonce}`]).sort(([a], [b]) => (a < b ? -1 : 1)))

void test('folding many deltas in any order equals the client merging every save (LWW)', () => {
  for (let seed = 1; seed <= ITERATIONS; seed++) {
    const random = rng(20_000 + seed)
    const base = serverFormat.createSceneObject({ elements: client.mergeElements(randomElements(random, 10, { stampContent: true })) })
    const deltas = Array.from({ length: 1 + int(random, 6) }, (_, index) => {
      const elements = client.mergeElements(randomElements(random, 6, { stampContent: true }))
      return { id: `d${index}`, createdAtMs: NOW - int(random, 5) * 1000, body: { elements, files: {}, fileIds: [] } }
    })
    let expected = base.elements
    for (const delta of deltas) expected = client.mergeElements(delta.body.elements, expected)
    expected = client.pruneTombstones(expected, NOW)
    const shuffled = [...deltas].sort(() => random() - 0.5)
    assert.deepEqual(stamps(server.foldDeltas(base, shuffled, NOW).elements), stamps(expected), `seed ${seed}`)
  }
})

void test('orderByFractionalIndex matches the client; a fold of keyed elements is in index order', () => {
  for (let seed = 1; seed <= ITERATIONS; seed++) {
    const random = rng(30_000 + seed)
    // Keys from a small pool (ties broken by id); sometimes one element has none (order kept).
    const keyed = (elements) =>
      client.mergeElements(elements).map((element) => ({ ...element, index: `a${int(random, 5)}` }))
    const elements = keyed(randomElements(random, 12))
    if (elements.length && random() < 0.2) delete elements[int(random, elements.length)].index
    assert.deepEqual(server.orderByFractionalIndex(elements), client.orderByFractionalIndex(elements), `seed ${seed}`)
    const base = serverFormat.createSceneObject({ elements: keyed(randomElements(random, 10, { stampContent: true })) })
    const delta = { id: 'd1', createdAtMs: NOW, body: { elements: keyed(randomElements(random, 6, { stampContent: true })), files: {}, fileIds: [] } }
    const folded = server.foldDeltas(base, [delta], NOW).elements
    assert.ok(client.inFractionalIndexOrder(folded), `fold in index order, seed ${seed}`)
  }
  const out = [{ id: 'b', index: 'a2' }, { id: 'a', index: 'a2' }, { id: 'c', index: 'a1' }]
  assert.deepEqual(server.orderByFractionalIndex(out).map((element) => element.id), ['c', 'a', 'b'])
  const unkeyed = [{ id: 'b', index: 'a2' }, { id: 'a' }]
  assert.deepEqual(server.orderByFractionalIndex(unkeyed), unkeyed, 'an unkeyed element: merge order kept')
})

void test('fold details: newest appState wins, file metadata only for referenced files, old tombstones pruned', () => {
  const base = serverFormat.createSceneObject({
    elements: [
      { id: 'img', type: 'image', fileId: 'f_a', version: 1, versionNonce: 1 },
      { id: 'gone', type: 'rectangle', version: 3, versionNonce: 1, isDeleted: true, updated: NOW - 31 * DAY },
      { id: 'recent', type: 'rectangle', version: 3, versionNonce: 1, isDeleted: true, updated: NOW - DAY },
    ],
    appState: { theme: 'light', viewBackgroundColor: '#fff' },
    files: { f_a: metadata('f_a'), f_unused: metadata('f_unused') },
  })
  const delta = (id, createdAtMs, body) => ({ id, createdAtMs, body: { files: {}, fileIds: [], elements: [], ...body } })
  const folded = server.foldDeltas(
    base,
    [
      delta('late', NOW + 2, { appState: { theme: 'dark' } }),
      delta('early', NOW + 1, { appState: { theme: 'light', viewBackgroundColor: '#000', scrollX: 9 } }),
      delta('img2', NOW, { elements: [{ id: 'img2', type: 'image', fileId: 'f_b', version: 1, versionNonce: 1 }], files: { f_b: { ...metadata('f_b'), dataURL: 'x' } }, fileIds: ['f_b'] }),
    ],
    NOW,
  )
  assert.deepEqual(folded.appState, { theme: 'dark', viewBackgroundColor: '#000' }, 'createdAt order; persisted keys only')
  assert.deepEqual(folded.fileIds, ['f_a', 'f_b'])
  assert.deepEqual(Object.keys(folded.files).sort(), ['f_a', 'f_b'], 'unreferenced metadata dropped')
  assert.equal('dataURL' in folded.files.f_b, false, 'metadata only')
  assert.deepEqual(folded.elements.map((element) => element.id).sort(), ['img', 'img2', 'recent'])
  assert.doesNotThrow(() => serverFormat.encodeSceneObject(folded), 'a fold is a valid scene object')
})

void test('delta body codec: round trip, size cap, validation', () => {
  const body = { elements: [{ id: 'a', version: 1, versionNonce: 1 }], appState: { theme: 'dark' }, files: {}, fileIds: [] }
  const bytes = serverFormat.encodeDeltaBody(body)
  assert.deepEqual(serverFormat.decodeDeltaBody(bytes), body)
  assert.equal(serverFormat.MAX_DELTA_BODY_BYTES, 262144, 'firestore.rules uses the same number')
  assert.throws(() => serverFormat.decodeDeltaBody(new Uint8Array(serverFormat.MAX_DELTA_BODY_BYTES + 1)), /size limit/)
  assert.throws(() => serverFormat.decodeDeltaBody(new Uint8Array([1, 2, 3])))
  assert.throws(() => serverFormat.encodeDeltaBody({ ...body, elements: [{ id: 'a' }] }), /version/)
  assert.throws(() => serverFormat.encodeDeltaBody({ ...body, fileIds: ['../x'] }))
  assert.equal(serverFormat.sceneDeltaPath('b1', 'sess-1'), 'sceneHeads/b1/deltas/sess-1')
  assert.throws(() => serverFormat.sceneDeltaPath('b1', 'a/b'))
  assert.deepEqual([...serverFormat.HEAD_FORMAT_VERSIONS], [2, 3])
  assert.equal(serverFormat.HEAD_WRITE_FORMAT_VERSION, 3, 'firestore.rules accepts only this head format on writes')
  assert.ok(serverFormat.SCENE_WRITE_REASONS.includes('compact'))
  assert.ok(!serverFormat.CLIENT_WRITE_REASONS.includes('compact'), 'compact is server-only')
})
