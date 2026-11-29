/**
 * The v2 format contract must be identical on server and client:
 *   functions/src/v2/format.ts  <->  apps/whiteboard/src/features/board-core/format.ts
 * Runs without emulators. Skips (with a message) while the client file does not exist yet.
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const serverPath = join(repoRoot, 'functions', 'src', 'v2', 'format.ts')
const clientPath = join(repoRoot, 'apps', 'whiteboard', 'src', 'features', 'board-core', 'format.ts')
// tsx's ESM API (its CJS entry cannot be required from an ESM test under pnpm).
const { tsImport } = await import(
  pathToFileURL(join(repoRoot, 'packages', 'mcp', 'node_modules', 'tsx', 'dist', 'esm', 'api', 'index.mjs')).href
)
const load = (path) => tsImport(pathToFileURL(path).href, import.meta.url)

const server = await load(serverPath)

/** Names both sides must export with identical values. */
const REQUIRED_CONSTANTS = [
  'SCENE_FORMAT_VERSION',
  'CHECKPOINT_INTERVAL_MS',
  'VERSION_TTL_DAYS',
  'TOMBSTONE_HORIZON_DAYS',
  // Delta saves (docs/rework/delta-saves-design.md §2.2): readers apply deltas since phase 2.
  'DELTA_FORMAT_VERSION',
  'MAX_DELTA_BODY_BYTES',
  'HEAD_FORMAT_VERSIONS',
  'HEAD_WRITE_FORMAT_VERSION',
  'SCENE_DELTAS_COLLECTION',
  'DELTA_ID_PATTERN',
  'SCENE_WRITE_REASONS',
  'CLIENT_WRITE_REASONS',
]
/** Compared when the client exports them too. */
const OPTIONAL_CONSTANTS = [
  'DAY_MS',
  'TOMBSTONE_HORIZON_MS',
  'ORPHAN_GRACE_MS',
  'VERSION_TTL_MS',
  'ROOM_RECORD_MAX_BYTES',
  'FILE_MAX_BYTES',
  'KEEP_PREVIOUS_REASONS',
  'PERSISTED_APP_STATE_KEYS',
  'SCENE_CONTENT_TYPE',
]
const BOARD = 'board_ABC-123'
const PATH_CASES = {
  sceneHeadPath: [[BOARD]],
  sceneVersionPath: [[BOARD, 7]],
  sceneVersionsPath: [[BOARD]],
  versionPath: [[BOARD, 7]],
  versionsCollectionPath: [[BOARD]],
  sceneObjectPath: [[BOARD, 3, '0b5f8a1c-2d3e-4f50-8a9b-0c1d2e3f4a5b']],
  sceneObjectPrefix: [[BOARD]],
  fileObjectPath: [[BOARD, 'a1b2c3d4e5']],
  fileObjectPrefix: [[BOARD]],
  roomPath: [[BOARD]],
  roomSessionsPath: [[BOARD]],
  roomElementsPath: [[BOARD]],
  roomPresencePath: [[BOARD]],
  sceneDeltasPath: [[BOARD]],
  sceneDeltaPath: [[BOARD, 'session-1-7']],
}
const REQUIRED_PATHS = [
  'sceneHeadPath',
  'versionPath',
  'versionsCollectionPath',
  'sceneObjectPath',
  'fileObjectPath',
  'sceneDeltasPath',
  'sceneDeltaPath',
]

const sampleScene = (format) =>
  format.createSceneObject({
    elements: [
      { id: 'r1', type: 'rectangle', x: 1, y: 2, width: 3, height: 4, version: 2, versionNonce: 9, isDeleted: false },
      { id: 'i1', type: 'image', fileId: 'file_1', x: 0, y: 0, width: 5, height: 5, version: 1, versionNonce: 1 },
      { id: 't1', type: 'text', text: 'héllo ✓', x: 0, y: 0, width: 5, height: 5, version: 4, versionNonce: 2, isDeleted: true, updated: 1 },
    ],
    appState: { viewBackgroundColor: '#ffffff', gridSize: null },
    files: { file_1: { id: 'file_1', mimeType: 'image/png', created: 1, dataURL: 'data:...', storagePath: 'x' } },
  })

void test('server format: paths, constants and round trip are self-consistent', async () => {
  assert.equal(server.FORMAT_VERSION, 2)
  assert.equal(server.CHECKPOINT_INTERVAL_MS, 5 * 60 * 1000)
  assert.equal(server.VERSION_TTL_DAYS, 30)
  assert.equal(server.TOMBSTONE_HORIZON_DAYS, 30)
  assert.equal(server.ORPHAN_GRACE_MS, 24 * 60 * 60 * 1000)
  assert.equal(server.sceneHeadPath(BOARD), `sceneHeads/${BOARD}`)
  assert.equal(server.sceneVersionPath(BOARD, 7), `sceneHeads/${BOARD}/versions/7`)
  const objectPath = server.sceneObjectPath(BOARD, 3, '0b5f8a1c-2d3e-4f50-8a9b-0c1d2e3f4a5b')
  assert.equal(objectPath, `boards/${BOARD}/scenes/3-0b5f8a1c-2d3e-4f50-8a9b-0c1d2e3f4a5b.json.gz`)
  assert.deepEqual(server.parseSceneObjectPath(objectPath), { boardId: BOARD, revision: 3, uuid: '0b5f8a1c-2d3e-4f50-8a9b-0c1d2e3f4a5b' })
  assert.equal(server.isSceneObjectPathFor('other', objectPath), false)
  assert.equal(server.parseSceneObjectPath(`boards/${BOARD}/scenes/0-abcdefgh.json.gz`), null, 'revision 0 is invalid')
  assert.equal(server.parseSceneObjectPath(`boards/${BOARD}/scenes/../x.json.gz`), null)
  assert.equal(server.fileObjectPath(BOARD, 'a1b2c3d4e5'), `boards/${BOARD}/files/a1b2c3d4e5`)
  assert.throws(() => server.fileObjectPath(BOARD, '../x'))
  assert.throws(() => server.sceneHeadPath('a/b'))

  const scene = sampleScene(server)
  assert.deepEqual(scene.fileIds, ['file_1'])
  assert.equal('dataURL' in scene.files.file_1, false, 'object stores metadata only')
  assert.equal('storagePath' in scene.files.file_1, false)
  const bytes = server.encodeSceneObject(scene)
  assert.deepEqual(server.decodeSceneObject(bytes), scene)
  assert.match(server.sha256Hex(bytes), /^[0-9a-f]{64}$/)
  assert.throws(() => server.decodeSceneObject(new Uint8Array([1, 2, 3])))
  assert.throws(() => server.validateSceneObject({ ...scene, formatVersion: 1 }))
  assert.throws(() => server.validateSceneObject({ ...scene, elements: [{ id: 'a' }, { id: 'a' }] }))

  const now = Date.UTC(2026, 10, 22)
  assert.equal(server.isExpiredTombstone({ id: 'x', isDeleted: true, updated: now - 31 * 86_400_000 }, now), true)
  assert.equal(server.isExpiredTombstone({ id: 'x', isDeleted: true, updated: now - 29 * 86_400_000 }, now), false)
  assert.equal(server.isExpiredTombstone({ id: 'x', isDeleted: false, updated: 0 }, now), false)
  assert.equal(server.versionExpiresAtMs(1000, true), null)
  assert.equal(server.versionExpiresAtMs(1000, false), 1000 + 30 * 86_400_000)
})

/** The client mirror exports the server constants and path builders, with the same values. */
function assertSameConstantsAndPaths(client) {
  for (const name of REQUIRED_CONSTANTS) {
    assert.ok(name in client, `client format.ts must export ${name}`)
    assert.deepEqual(client[name], server[name], `${name} differs`)
  }
  for (const name of OPTIONAL_CONSTANTS) if (name in client) assert.deepEqual(client[name], server[name], `${name} differs`)
  for (const name of REQUIRED_PATHS) assert.equal(typeof client[name], 'function', `client format.ts must export ${name}()`)
  for (const [name, cases] of Object.entries(PATH_CASES)) {
    if (typeof client[name] !== 'function') continue
    for (const args of cases) assert.equal(client[name](...args), server[name](...args), `${name}(${args}) differs`)
  }
}

/** Delta bodies: either side decodes what the other encoded; both refuse bad ids and oversized bodies. */
async function assertDeltaCodec(client, scene) {
  for (const name of ['encodeDeltaBody', 'decodeDeltaBody', 'validateDeltaBody'])
    assert.equal(typeof client[name], 'function', `client format.ts must export ${name}()`)
  const delta = {
    elements: scene.elements.slice(0, 2),
    appState: { viewBackgroundColor: '#000000' },
    files: scene.files,
    fileIds: scene.fileIds,
  }
  assert.deepEqual(server.decodeDeltaBody(new Uint8Array(await client.encodeDeltaBody(delta))), delta, 'server decodes client delta')
  assert.deepEqual(await client.decodeDeltaBody(server.encodeDeltaBody(delta)), delta, 'client decodes server delta')
  const withoutAppState = { elements: [], files: {}, fileIds: [] }
  assert.deepEqual(await client.decodeDeltaBody(server.encodeDeltaBody(withoutAppState)), withoutAppState)
  const oversized = new Uint8Array(server.MAX_DELTA_BODY_BYTES + 1)
  assert.throws(() => server.decodeDeltaBody(oversized))
  await assert.rejects(client.decodeDeltaBody(oversized))
  await assert.rejects(client.decodeDeltaBody(new Uint8Array([1, 2, 3])))
  assert.throws(() => server.sceneDeltaPath(BOARD, 'a/b'))
  assert.throws(() => client.sceneDeltaPath(BOARD, 'a/b'))
}

/** Helpers the client mirror may export agree with the server ones. */
async function assertOptionalHelpers(client, scene) {
  if (typeof client.pickPersistedAppState === 'function') {
    const appState = { theme: 'dark', viewBackgroundColor: '#fff', zoom: { value: 2 }, scrollX: 4, gridModeEnabled: true }
    assert.deepEqual(client.pickPersistedAppState(appState), server.pickPersistedAppState(appState), 'pickPersistedAppState differs')
  }
  if (typeof client.isSceneObjectPathOf === 'function')
    for (const path of [
      `boards/${BOARD}/scenes/3-0b5f8a1c-2d3e.json.gz`,
      `boards/other/scenes/3-0b5f8a1c-2d3e.json.gz`,
      `boards/${BOARD}/files/x`,
    ])
      assert.equal(client.isSceneObjectPathOf(BOARD, path), server.isSceneObjectPathOf(BOARD, path), `isSceneObjectPathOf(${path})`)
  if (typeof client.createSceneObject === 'function')
    assert.deepEqual(await client.createSceneObject(scene), server.createSceneObject(scene), 'createSceneObject differs')
  if (typeof client.collectFileIds === 'function')
    assert.deepEqual(client.collectFileIds(scene.elements, scene.files), server.collectFileIds(scene.elements, scene.files))
  if (typeof client.sha256Hex === 'function') {
    const bytes = server.encodeSceneObject(scene)
    assert.equal(await client.sha256Hex(bytes), server.sha256Hex(bytes), 'sha256Hex differs')
  }
  if (typeof client.foldedDeltaDigest === 'function')
    for (const ids of [[], ['only'], ['s-10', 's-9', 'B-1', 'a_2', 'Z-3']])
      assert.equal(await client.foldedDeltaDigest(ids), server.foldedDeltaDigest(ids), `foldedDeltaDigest(${ids})`)
}

void test('client format mirrors the server contract', async (t) => {
  if (!existsSync(clientPath)) {
    t.skip(`client mirror not written yet: ${clientPath}`)
    return
  }
  const client = await load(clientPath)
  assertSameConstantsAndPaths(client)

  // Cross round trip: either side decodes what the other encoded (encode/decode may be async on the client).
  const encode = client.encodeSceneObject
  const decode = client.decodeSceneObject
  assert.equal(typeof encode, 'function', 'client format.ts must export encodeSceneObject')
  assert.equal(typeof decode, 'function', 'client format.ts must export decodeSceneObject')
  const scene = sampleScene(server)
  const encoded = await encode(scene)
  const fromClient = encoded instanceof Uint8Array ? encoded : encoded.bytes
  assert.deepEqual(server.decodeSceneObject(new Uint8Array(fromClient)), scene, 'server decodes client bytes')
  if (!(encoded instanceof Uint8Array) && 'sha256' in encoded) {
    assert.equal(encoded.sha256, server.sha256Hex(fromClient), 'client digest = server digest of the same bytes')
    assert.equal(encoded.sizeBytes, fromClient.byteLength)
  }
  assert.deepEqual(await decode(server.encodeSceneObject(scene)), scene, 'client decodes server bytes')
  await assertDeltaCodec(client, scene)
  await assertOptionalHelpers(client, scene)
})
