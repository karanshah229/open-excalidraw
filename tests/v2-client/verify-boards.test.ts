// scripts/v2/verify-boards.mjs: the comparison (compare.mjs), the old drawing (v1-scene.mjs, checked
// against the fcddd8b sources it ports) and the new drawing (v2-scene.mjs over the client's
// readHeadScene, pending deltas folded). No emulators: Firestore, RTDB and Storage are in-memory
// stand-ins with the Admin SDK's shape. The emulator run is tests/v2-backend/verify-boards-script.test.mjs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'
import {
  encodeDeltaBody,
  encodeSceneObject,
  fileObjectPath,
} from '../../apps/whiteboard/src/features/board-core/format.ts'
import { compareDrawings, describeDifference, sha256 } from '../../scripts/v2/verify/compare.mjs'
import * as v1 from '../../scripts/v2/verify/v1-scene.mjs'
import { loadClientModules, loadMigratedSnapshot, loadNewBoard } from '../../scripts/v2/verify/v2-scene.mjs'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))

type Element = Record<string, unknown> & { id: string }
const rect = (id: string, extra: Record<string, unknown> = {}): Element => ({
  id,
  type: 'rectangle',
  x: 0,
  y: 0,
  width: 10,
  height: 10,
  index: `a${id}`,
  version: 1,
  versionNonce: 1,
  isDeleted: false,
  updated: 1,
  ...extra,
})
const text = (id: string, value: string, extra: Record<string, unknown> = {}) =>
  rect(id, { type: 'text', text: value, originalText: value, fontFamily: 5, fontSize: 20, ...extra })
const image = (id: string, fileId: string, extra: Record<string, unknown> = {}) =>
  rect(id, { type: 'image', fileId, status: 'saved', ...extra })
const PNG = Buffer.from('89504e470d0a1a0a-fake-png', 'utf8')
const OTHER_PNG = Buffer.from('89504e470d0a1a0a-other-png', 'utf8')

type Drawing = {
  scene: { elements: Element[]; appState: Record<string, unknown>; files: Record<string, any> }
  files: Record<string, Uint8Array | null>
}
const drawing = (
  elements: Element[],
  files: Record<string, Uint8Array | null> = {},
  appState: Record<string, unknown> = {},
): Drawing => ({
  scene: {
    elements,
    appState,
    files: Object.fromEntries(Object.keys(files).map((id) => [id, { id, mimeType: 'image/png' }])),
  },
  files,
})

// ---- comparison ---------------------------------------------------------------------------------

void test('equal drawings compare equal, transport fields and theme ignored', () => {
  const old = drawing([rect('1'), text('2', 'hello')], {}, { viewBackgroundColor: '', theme: 'dark', scrollX: 40 })
  const next = drawing(
    [rect('1', { version: 7, versionNonce: 99, updated: 5, lastModifiedBy: 'u' }), text('2', 'hello', { version: 3 })],
    {},
    { viewBackgroundColor: 'transparent', theme: 'light' },
  )
  const result = compareDrawings(old, next)
  assert.equal(result.equal, true, describeDifference(result))
  assert.deepEqual(result.appState.ignoredOldKeys, ['scrollX'])
})

void test('a moved element and changed text are element differences with their field names', () => {
  const result = compareDrawings(
    drawing([rect('1'), text('2', 'hello')]),
    drawing([rect('1', { x: 30 }), text('2', 'bye')]),
  )
  assert.equal(result.equal, false)
  assert.deepEqual(result.categories, ['elements'])
  assert.deepEqual(result.elements.changed, [
    { id: '1', fields: ['x'] },
    { id: '2', fields: ['originalText', 'text'] },
  ])
  assert.match(describeDifference(result, 12), /elements: 0\/0\/2 .*pixels: 12/)
})

void test('deleted and absent are equal; a deleted-only-on-one-side element is a difference', () => {
  const tombstone = rect('gone', { isDeleted: true })
  assert.equal(compareDrawings(drawing([rect('1'), tombstone]), drawing([rect('1')])).equal, true)
  assert.equal(compareDrawings(drawing([rect('1')]), drawing([rect('1'), tombstone])).equal, true)
  const removed = compareDrawings(drawing([rect('1'), rect('2')]), drawing([rect('1'), rect('2', { isDeleted: true })]))
  assert.deepEqual(removed.elements.removed, ['2'])
  const added = compareDrawings(drawing([rect('1')]), drawing([rect('1'), rect('3')]))
  assert.deepEqual(added.elements.added, ['3'])
})

void test('stacking order and the drawn background are compared', () => {
  const order = compareDrawings(drawing([rect('1'), rect('2'), rect('3')]), drawing([rect('2'), rect('1'), rect('3')]))
  assert.deepEqual(order.categories, ['order'])
  assert.deepEqual(order.order, { position: 0, common: 3 })
  const background = compareDrawings(
    drawing([rect('1')], {}, { viewBackgroundColor: '#fff' }),
    drawing([rect('1')], {}, {}),
  )
  assert.deepEqual(background.appState.changed, ['viewBackgroundColor'])
})

void test('images: missing on the new side, different bytes, missing on both sides (a warning only)', () => {
  const missing = compareDrawings(drawing([image('i', 'f1')], { f1: PNG }), drawing([image('i', 'f1')], { f1: null }))
  assert.deepEqual(missing.categories, ['files'])
  assert.deepEqual(missing.files.missingNew, ['f1'])
  assert.equal(missing.files.hashes.f1.old, sha256(PNG))

  const bytes = compareDrawings(
    drawing([image('i', 'f1')], { f1: PNG }),
    drawing([image('i', 'f1')], { f1: OTHER_PNG }),
  )
  assert.deepEqual(bytes.files.bytesDiffer, ['f1'])

  const both = compareDrawings(drawing([image('i', 'f1')], { f1: null }), drawing([image('i', 'f1')], {}))
  assert.equal(both.equal, true)
  assert.deepEqual(both.files.missingBoth, ['f1'])

  // An image only a deleted element uses draws nothing: its bytes are not compared.
  const unused = compareDrawings(
    drawing([image('i', 'f1', { isDeleted: true })], { f1: PNG }),
    drawing([], { f1: null }),
  )
  assert.equal(unused.equal, true)
  assert.equal(unused.files.unusedOld, 1)
})

void test("v1's Firestore nested-array wrapper is counted", () => {
  const wrapped = rect('l', {
    type: 'line',
    points: [{ _agenticWhiteboardNestedArray: [0, 0] }, { _agenticWhiteboardNestedArray: [5, 5] }],
  })
  const result = compareDrawings(drawing([wrapped]), drawing([wrapped]))
  assert.equal(result.equal, true)
  assert.deepEqual(result.nestedArrayWrappers, { old: 1, new: 1 })
})

// ---- in-memory Admin SDK stand-ins ------------------------------------------------------------

type Docs = Map<string, Record<string, unknown>>

function fakeDb(docs: Docs) {
  const snapshot = (path: string) => ({
    id: path.split('/').pop()!,
    exists: docs.has(path),
    data: () => docs.get(path),
    get: (field: string) => docs.get(path)?.[field],
    ref: { path },
  })
  const children = (path: string) =>
    [...docs.keys()].filter((key) => key.startsWith(`${path}/`) && !key.slice(path.length + 1).includes('/')).sort()
  const query = (path: string, filters: [string, unknown][] = [], order?: string): any => {
    const list = () =>
      children(path)
        .filter((key) => filters.every(([field, value]) => docs.get(key)![field] === value))
        .sort((a, b) => (order ? Number(docs.get(a)![order]) - Number(docs.get(b)![order]) : 0))
    return {
      where: (field: string, _op: string, value: unknown) => query(path, [...filters, [field, value]], order),
      orderBy: (field: string) => query(path, filters, field),
      get: async () => ({ docs: list().map(snapshot) }),
      count: () => ({ get: async () => ({ data: () => ({ count: list().length }) }) }),
    }
  }
  return {
    doc: (path: string) => ({ path, get: async () => snapshot(path) }),
    getAll: async (...refs: { path: string }[]) => refs.map((ref) => snapshot(ref.path)),
    collection: (path: string) => query(path),
  }
}
function fakeBucket(objects: Map<string, Uint8Array>) {
  return {
    file: (path: string) => ({
      download: async () => {
        if (!objects.has(path)) throw Object.assign(new Error('No such object'), { code: 404 })
        return [Buffer.from(objects.get(path)!)]
      },
    }),
  }
}
const fakeRtdb = (value: unknown) => ({ ref: () => ({ get: async () => ({ val: () => value }) }) })
const millis = (ms: number) => ({ toMillis: () => ms })

// ---- the fcddd8b sources the old drawing ports ---------------------------------------------------

let originals: { codec: any; ledger: any; reconcile: any; workspace: any } | null | undefined
/**
 * fcddd8b's scene-codec.ts, scene-deletion-ledger.ts, reconcile.ts and the Firestore value codec of
 * workspace-api.ts (that file's pure block, `NESTED_ARRAY_KEY` to `queueSync`), transpiled; null
 * without git history.
 */
async function v1Originals() {
  if (originals !== undefined) return originals
  const show = (path: string) =>
    execFileSync('git', ['show', `${v1.V1_COMMIT}:${path}`], { cwd: repoRoot, encoding: 'utf8' })
  let sources
  try {
    sources = {
      codec: show('functions/src/scene-codec.ts'),
      ledger: show('functions/src/scene-deletion-ledger.ts'),
      reconcile: show('apps/whiteboard/src/features/collaboration/reconcile.ts').replaceAll(
        '../../../../../functions/src/scene-deletion-ledger',
        './ledger.mjs',
      ),
      workspace: (() => {
        const source = show('apps/whiteboard/src/features/workspace/workspace-api.ts')
        return source.slice(source.indexOf('const NESTED_ARRAY_KEY'), source.indexOf('function queueSync'))
      })(),
    }
  } catch {
    originals = null
    return originals
  }
  const dir = mkdtempSync(join(tmpdir(), 'verify-v1-'))
  test.after(() => rmSync(dir, { recursive: true, force: true }))
  const load = async (name: 'codec' | 'ledger' | 'reconcile' | 'workspace') => {
    const js = ts.transpileModule(sources[name], {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText
    writeFileSync(join(dir, `${name}.mjs`), js)
    return import(pathToFileURL(join(dir, `${name}.mjs`)).href)
  }
  originals = {
    codec: await load('codec'),
    ledger: await load('ledger'),
    reconcile: await load('reconcile'),
    workspace: await load('workspace'),
  }
  return originals
}

const sampleScene = () => ({
  elements: [rect('b'), text('a', 'hi'), image('c', 'f1'), rect('d', { isDeleted: true, version: 4 })],
  appState: { viewBackgroundColor: '#ffeeee', gridModeEnabled: true, zoom: { value: 1 } },
  files: { f1: { id: 'f1', mimeType: 'image/png', storagePath: 'boards/B1/assets/f1', created: 1 } },
  deletionLedger: [
    { id: 'z', version: 9, versionNonce: 1, firstObservedDeletedAt: '2026-01-01T00:00:00.000Z', compacted: true },
  ],
})

void test('the v1 port assembles, merges and applies room records exactly as fcddd8b did', async (t) => {
  const original = await v1Originals()
  if (!original) return t.skip(`git object ${v1.V1_COMMIT} not available`)
  const scene = sampleScene()
  const chunks = await original.codec.packScene(scene, [], 4600)
  assert.ok(chunks.length > 1, 'several chunks')
  assert.deepEqual(v1.assembleScene(chunks), await original.codec.assembleScene(chunks))
  assert.equal(v1.canonicalStringify(scene), original.codec.canonicalStringify(scene))
  const references = chunks.map(({ chunkId, digest }: any) => ({ chunkId, digest }))
  assert.equal(v1.manifestDigest(references, 3), await original.codec.manifestDigest(references, 3))

  const left = [rect('1', { version: 2 }), rect('2', { isDeleted: true, version: 5, versionNonce: 3 }), rect('3')]
  const right = [rect('1', { version: 2, versionNonce: 0, x: 9 }), rect('4')]
  const leftLedger = [
    { id: '2', version: 5, versionNonce: 3, firstObservedDeletedAt: '2026-01-02T00:00:00.000Z', compacted: false },
  ]
  const rightLedger = [
    { id: '3', version: 2, versionNonce: 1, firstObservedDeletedAt: '2026-01-01T00:00:00.000Z', compacted: true },
  ]
  assert.deepEqual(
    v1.reconcileElementsAndDeletionLedger(left, right, leftLedger, rightLedger),
    original.ledger.reconcileElementsAndDeletionLedger(left, right, leftLedger, rightLedger),
  )

  const records = [
    { id: '1', data: JSON.stringify({ id: '1', x: 50, version: 3, versionNonce: 1 }) },
    { id: '9', data: JSON.stringify(rect('9')) },
    { id: '8', data: JSON.stringify({ id: '8', x: 1 }) },
    { id: '3', data: '{not json' },
  ]
  assert.deepEqual(
    v1.mergeDeltaRecordsOntoBase(left, records),
    original.reconcile.mergeDeltaRecordsOntoBase(left, records),
  )
})

void test('old drawing: a chunked board is its committed revision, plus the room records that win', async (t) => {
  const original = await v1Originals()
  if (!original) return t.skip(`git object ${v1.V1_COMMIT} not available`)
  const boardId = 'B1'
  const scene = sampleScene()
  const chunks = await original.codec.packScene(scene, [], 4600)
  const references = chunks.map(({ chunkId, digest }: any) => ({ chunkId, digest }))
  const docs: Docs = new Map<string, Record<string, unknown>>([
    [`boardScenes/${boardId}`, { ownerId: 'o', projectId: 'p', headRevisionId: 'r1', generation: 2 }],
    [
      `boardScenes/${boardId}/revisions/r1`,
      {
        generation: 2,
        sceneFormatVersion: 1,
        pageCount: 1,
        chunkCount: chunks.length,
        candidateDigest: await original.codec.manifestDigest(references, 2),
      },
    ],
    [`boardScenes/${boardId}/revisions/r1/pages/000000`, { references }],
    ...chunks.map(
      (chunk: any) =>
        [`boardScenes/${boardId}/chunks/${chunk.chunkId}`, { ...chunk, generation: 2 }] as [
          string,
          Record<string, unknown>,
        ],
    ),
  ])
  const room = {
    elements: { b: { id: 'b', data: JSON.stringify(rect('b', { x: 999, version: 50 })) } }, // generation 1 only: ignored
    generations: {
      2: { elements: { a: { id: 'a', data: JSON.stringify({ id: 'a', text: 'live', version: 2, versionNonce: 1 }) } } },
    },
  }
  const objects = new Map([['boards/B1/assets/f1', new Uint8Array(PNG)]])
  const old = await v1.loadOldBoard({
    db: fakeDb(docs),
    rtdb: fakeRtdb(room),
    bucket: fakeBucket(objects),
    boardId,
    discovered: {},
  })
  assert.equal(old.source, 'chunked')
  assert.deepEqual(old.committed, await original.codec.assembleScene(chunks))
  assert.deepEqual(old.roomChangedIds, ['a'])
  assert.equal(old.withRoom.elements.find((element: Element) => element.id === 'a').text, 'live')
  assert.equal(sha256(old.files.f1), sha256(PNG))

  // A corrupt chunk is what v1 refused to open.
  const [first] = chunks
  docs.set(`boardScenes/${boardId}/chunks/${first.chunkId}`, { ...first, payload: `${first.payload} `, generation: 2 })
  await assert.rejects(
    v1.loadOldBoard({ db: fakeDb(docs), rtdb: null, bucket: fakeBucket(objects), boardId }),
    v1.V1LoadError,
  )
})

void test('old drawing: a never-chunked board is the v1 bootstrap merge of its embedded scenes', async () => {
  const docs: Docs = new Map<string, Record<string, unknown>>([
    [
      'boardShares/B2',
      {
        ownerId: 'o',
        projectId: 'p',
        scene: { elements: [rect('1', { version: 3, x: 3 })], appState: { viewBackgroundColor: '#000' }, files: {} },
      },
    ],
    [
      'users/o/projects/p/boards/B2',
      {
        scene: {
          elements: [rect('1', { version: 2 }), rect('2')],
          appState: {},
          files: { f: { id: 'f', mimeType: 'image/png', dataURL: `data:image/png;base64,${PNG.toString('base64')}` } },
        },
      },
    ],
  ])
  const old = await v1.loadOldBoard({
    db: fakeDb(docs),
    rtdb: fakeRtdb(null),
    bucket: fakeBucket(new Map()),
    boardId: 'B2',
  })
  assert.equal(old.source, 'embedded')
  assert.deepEqual(
    old.committed.elements.map((element: Element) => [element.id, element.x]),
    [
      ['1', 3],
      ['2', 0],
    ],
  )
  assert.equal(old.committed.appState.viewBackgroundColor, '#000')
  assert.equal(sha256(old.files.f), sha256(PNG))
  const none = await v1.loadOldBoard({
    db: fakeDb(new Map()),
    rtdb: null,
    bucket: fakeBucket(new Map()),
    boardId: 'B3',
    discovered: { ownerId: 'o', projectId: 'p' },
  })
  assert.equal(none.source, 'none')
})

// ---- new drawing: the client's readHeadScene, deltas folded ---------------------------------------

void test('new drawing folds pending deltas exactly as the client does, and finds the migrated object', async () => {
  const client = await loadClientModules(repoRoot)
  const boardId = 'B4'
  const base = {
    formatVersion: 2 as const,
    elements: [rect('1'), rect('2'), image('3', 'f1')] as any[],
    appState: { viewBackgroundColor: '#123456' },
    files: { f1: { id: 'f1', mimeType: 'image/png', created: 1 } },
    fileIds: ['f1'],
  }
  const objectBytes = await encodeSceneObject(base)
  const objects = new Map<string, Uint8Array>([
    [`boards/${boardId}/scenes/1-migrated-object.json.gz`, objectBytes],
    [fileObjectPath(boardId, 'f1'), new Uint8Array(PNG)],
  ])
  const head = {
    formatVersion: 3,
    ownerId: 'o',
    projectId: 'p',
    revision: 1,
    objectPath: `boards/${boardId}/scenes/1-migrated-object.json.gz`,
    sha256: createHash('sha256').update(objectBytes).digest('hex'),
    sizeBytes: objectBytes.byteLength,
    elementCount: 3,
    updatedAt: millis(1),
    updatedBy: 'o',
    reason: 'migrate',
    label: null,
  }
  const delta = async (elements: Element[]) =>
    new Uint8Array(await encodeDeltaBody({ elements: elements as any, files: {}, fileIds: [] }))
  const docs: Docs = new Map<string, Record<string, unknown>>([
    [`sceneHeads/${boardId}`, head],
    [
      `sceneHeads/${boardId}/deltas/s-2`,
      { baseRevision: 1, body: await delta([rect('1', { x: 40, version: 3 })]), createdAt: millis(20), createdBy: 'o' },
    ],
    [
      `sceneHeads/${boardId}/deltas/s-1`,
      {
        baseRevision: 1,
        body: await delta([rect('1', { x: 20, version: 2 }), rect('2', { isDeleted: true, version: 2 })]),
        createdAt: millis(10),
        createdBy: 'o',
      },
    ],
  ])
  const db = fakeDb(docs)
  const bucket = fakeBucket(objects)
  const next = await loadNewBoard({ db, bucket, client, boardId })
  assert.ok(next)
  assert.equal(next.deltaCount, 2)
  const oldEdited = drawing([rect('1', { x: 40 }), image('3', 'f1')], { f1: PNG }, { viewBackgroundColor: '#123456' })
  const result = compareDrawings(oldEdited, next)
  assert.equal(result.equal, true, describeDifference(result))
  assert.equal(next.scene.files.f1.mimeType, 'image/png')

  // Without the deltas (the object the migration wrote) the same old drawing differs.
  const snapshot = await loadMigratedSnapshot({ db, bucket, client, boardId, head: next.head })
  assert.ok(snapshot)
  const atMigration = compareDrawings(oldEdited, snapshot)
  assert.deepEqual(atMigration.elements.changed, [{ id: '1', fields: ['x'] }])
  assert.deepEqual(atMigration.elements.removed, [])
  assert.deepEqual(atMigration.elements.added, ['2'])

  // A missing image is reported, not hidden.
  objects.delete(fileObjectPath(boardId, 'f1'))
  const withoutImage = await loadNewBoard({ db, bucket, client, boardId })
  assert.deepEqual(compareDrawings(oldEdited, withoutImage!).files.missingNew, ['f1'])
  assert.equal(await loadNewBoard({ db, bucket, client, boardId: 'nothing' }), null)
})

void test('embedded scenes are unwrapped as the v1 workspace read them (line points)', async (t) => {
  const original = await v1Originals()
  if (!original) return t.skip(`git object ${v1.V1_COMMIT} not available`)
  const line = rect('l', {
    type: 'line',
    points: [
      [0, 0],
      [30, 40],
    ],
  })
  const stored = original.workspace.firestoreValue({ elements: [line, rect('r')], appState: {}, files: {} })
  assert.deepEqual(stored.elements[0].points[1], { _agenticWhiteboardNestedArray: [30, 40] }, 'v1 wrote the wrapper')
  assert.deepEqual(v1.workspaceValue(stored), original.workspace.workspaceValue(stored))
  const docs: Docs = new Map<string, Record<string, unknown>>([['users/o/projects/p/boards/B5', { scene: stored }]])
  const old = await v1.loadOldBoard({
    db: fakeDb(docs),
    rtdb: null,
    bucket: fakeBucket(new Map()),
    boardId: 'B5',
    discovered: { ownerId: 'o', projectId: 'p' },
  })
  assert.deepEqual(old.committed.elements[0].points, [
    [0, 0],
    [30, 40],
  ])
  // A migration that copies the wrapper is a difference in the points.
  const result = compareDrawings({ scene: old.withRoom, files: {} }, drawing(stored.elements))
  assert.deepEqual(result.elements.changed, [{ id: 'l', fields: ['points'] }])
  assert.deepEqual(result.nestedArrayWrappers, { old: 0, new: 1 })
})
