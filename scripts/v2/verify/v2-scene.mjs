/**
 * The NEW drawing: the scene the v2 client shows when it opens a board, computed by the client's
 * own code (apps/whiteboard/src/features/board-core/scene-reader-core.ts `readHeadScene`: the head's
 * object, decoded by the client's `decodeSceneObject`, folded with every pending delta by
 * scene-deltas.ts `foldDeltas`, images downloaded by cloud-files.ts `downloadSceneFiles`). The TS
 * sources are loaded with tsx (the runner of the client unit tests); the Firebase SDK port
 * (`CloudBackend`) is replaced by read-only Admin SDK reads with the same answers as
 * firebase-cloud-backend.ts (`readHead`, `listDeltas` ordered by `createdAt`, `getObject`).
 */
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex')

/** The client modules, loaded once through tsx. */
export async function loadClientModules(repoRoot) {
  const api = join(repoRoot, 'packages', 'mcp', 'node_modules', 'tsx', 'dist', 'esm', 'api', 'index.mjs')
  const { tsImport } = await import(pathToFileURL(api).href)
  const core = join(repoRoot, 'apps', 'whiteboard', 'src', 'features', 'board-core')
  const load = (name) => tsImport(pathToFileURL(join(core, name)).href, import.meta.url)
  const reader = await load('scene-reader-core.ts')
  const deltas = await load('scene-deltas.ts')
  const format = await load('format.ts')
  const files = await load('cloud-files.ts')
  return {
    readHeadScene: reader.readHeadScene,
    foldDeltas: deltas.foldDeltas,
    decodeSceneObject: format.decodeSceneObject,
    fileObjectPath: format.fileObjectPath,
    downloadSceneFiles: files.downloadSceneFiles,
  }
}

const readOnly = (name) => () => {
  throw new Error(`verify-boards is read-only: ${name} is not available`)
}

/**
 * A read-only `CloudBackend` over the Admin SDK. Every object it downloads is remembered by path
 * (`downloaded`: path → { sha256, bytes }), so file hashes come from the bytes the client used.
 */
export function adminBackend({ db, bucket }) {
  const downloaded = new Map()
  const readHead = async (boardId) => {
    const snapshot = await db.doc(`sceneHeads/${boardId}`).get()
    return snapshot.exists ? snapshot.data() : null
  }
  return {
    downloaded,
    uid: () => 'verify-boards',
    readHead,
    async listDeltas(boardId) {
      const snapshot = await db.collection(`sceneHeads/${boardId}/deltas`).orderBy('createdAt').get()
      return snapshot.docs.map((doc) => {
        const data = doc.data()
        return {
          id: doc.id,
          baseRevision: Number(data.baseRevision ?? 0),
          body: data.body ? new Uint8Array(data.body) : new Uint8Array(),
          sizeBytes: Number(data.sizeBytes ?? 0),
          elementCount: Number(data.elementCount ?? 0),
          createdAt: data.createdAt?.toMillis?.() ?? Date.now(),
          createdBy: String(data.createdBy ?? ''),
        }
      })
    },
    async getObject(path) {
      try {
        const [bytes] = await bucket.file(path).download()
        const view = new Uint8Array(bytes)
        downloaded.set(path, { sha256: sha256Hex(view), bytes: view })
        return view
      } catch (error) {
        if (error?.code === 404)
          throw Object.assign(new Error(`object not found: ${path}`), { code: 'storage/object-not-found' })
        throw error
      }
    },
    watchHead: readOnly('watchHead'),
    watchDeltas: readOnly('watchDeltas'),
    createDelta: readOnly('createDelta'),
    readDelta: readOnly('readDelta'),
    commitHead: readOnly('commitHead'),
    putObject: readOnly('putObject'),
    deleteObject: readOnly('deleteObject'),
    objectExists: readOnly('objectExists'),
    listVersions: readOnly('listVersions'),
    readVersion: readOnly('readVersion'),
  }
}

/**
 * Runs `task` with the client's `[board-core]` warnings (a missing image, an undecodable delta)
 * collected as one-line messages instead of printed with their stacks.
 */
async function collectingWarnings(task) {
  const warnings = []
  const original = console.warn
  console.warn = (...args) => {
    const [first] = args
    if (typeof first === 'string' && first.startsWith('[board-core]')) warnings.push(first)
    else original(...args)
  }
  try {
    return { value: await task(), warnings }
  } finally {
    console.warn = original
  }
}

/** `{ fileId: Buffer-like | null }` for every file id the object lists, from the backend's downloads. */
function fileBytes(client, backend, boardId, fileIds) {
  return Object.fromEntries(
    fileIds.map((id) => [id, backend.downloaded.get(client.fileObjectPath(boardId, id))?.bytes ?? null]),
  )
}

/**
 * The new drawing of one board, or null when it has no `sceneHeads/{id}`. `scene` is what the client
 * shows (elements in the client's order, persisted appState, files with bytes), `fileIds` the ids
 * the object lists, `files` their bytes (null when missing), `deltaCount` the pending deltas folded.
 */
export async function loadNewBoard({ db, bucket, client, boardId }) {
  const backend = adminBackend({ db, bucket })
  const head = await backend.readHead(boardId)
  if (!head) return null
  const deltaCount = (await db.collection(`sceneHeads/${boardId}/deltas`).count().get()).data().count
  const { value: read, warnings } = await collectingWarnings(() => client.readHeadScene(backend, boardId, { head }))
  const fileIds = [...new Set([...Object.keys(read.scene.files), ...read.missingFileIds])]
  return {
    head: read.head,
    deltaCount,
    warnings,
    scene: read.scene,
    fileIds,
    files: fileBytes(client, backend, boardId, fileIds),
  }
}

/**
 * The drawing the migration itself wrote, as the client would show it (no deltas): the head object
 * while the head is still the migration's, else the version the checkpoint trigger kept of it
 * (`reason: 'migrate'`). Null when neither exists any more (swept, or never kept).
 */
export async function loadMigratedSnapshot({ db, bucket, client, boardId, head }) {
  let objectPath = head?.reason === 'migrate' ? head.objectPath : null
  if (!objectPath) {
    const versions = await db.collection(`sceneHeads/${boardId}/versions`).where('reason', '==', 'migrate').get()
    objectPath = versions.docs.map((doc) => doc.data()).sort((a, b) => b.revision - a.revision)[0]?.objectPath ?? null
  }
  if (!objectPath) return null
  const backend = adminBackend({ db, bucket })
  let bytes
  try {
    bytes = await backend.getObject(objectPath)
  } catch (error) {
    if (error?.code === 'storage/object-not-found') return null
    throw error
  }
  const object = client.foldDeltas(await client.decodeSceneObject(bytes), [])
  const { value: files, warnings } = await collectingWarnings(() =>
    client.downloadSceneFiles(backend, boardId, object, () => undefined),
  )
  return {
    objectPath,
    warnings,
    scene: { elements: object.elements, appState: object.appState, files },
    fileIds: object.fileIds,
    files: fileBytes(client, backend, boardId, object.fileIds),
  }
}
