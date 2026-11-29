/** Pure helpers of the cloud scene store: composing, comparing and reading scene objects. */
import type { BoardScene, SceneFile } from './board-session'
import type { CloudBackend } from './cloud-backend'
import {
  SCENE_FORMAT_VERSION,
  pickPersistedAppState,
  type PersistedAppState,
  type SceneDeltaBody,
  type SceneElement,
  type SceneFileMetadata,
  type SceneHead,
  type SceneObject,
} from './format'
import { canonicalStringify, mergeElements, pruneTombstones, referencedFileIds } from './merge'
import { decodeSceneObjectOffThread } from './scene-decode'
import { classifyError } from './runtime'

export function emptySceneObject<E extends SceneElement>(): SceneObject<E> {
  return { formatVersion: SCENE_FORMAT_VERSION, elements: [], appState: {}, files: {}, fileIds: [] }
}

/** The pending scene merged onto the persisted base, old tombstones pruned, only referenced file metadata kept. */
export function composeSceneObject<E extends SceneElement>(
  scene: BoardScene<E>,
  base: SceneObject<E>,
  now: number,
): SceneObject<E> {
  const elements = pruneTombstones(mergeElements(scene.elements, base.elements), now)
  const fileIds = referencedFileIds(elements)
  const files: Record<string, SceneFileMetadata> = {}
  for (const id of fileIds) {
    const local = scene.files[id]
    const meta = local ? toMetadata(local) : base.files[id]
    if (meta) files[id] = meta
  }
  const appState: PersistedAppState = {
    ...base.appState,
    ...pickPersistedAppState(scene.appState as Record<string, unknown>),
  }
  return {
    formatVersion: SCENE_FORMAT_VERSION,
    elements,
    appState,
    files,
    fileIds: fileIds.filter((id) => files[id]),
  }
}

/**
 * A delta body (delta saves, docs/rework/delta-saves-design.md §2.2): the elements `changed` selects
 * (this tab's edits newer than the persisted scene), old tombstones pruned as in a full write; the
 * persisted appState keys whose value differs (none when unchanged); the metadata of the files those
 * elements reference. Null when there is nothing to write.
 */
export function composeSceneDelta<E extends SceneElement>(
  scene: BoardScene<E>,
  persisted: SceneObject<E>,
  now: number,
  changed: (element: E) => boolean,
): SceneDeltaBody<E> | null {
  const elements = pruneTombstones(scene.elements.filter(changed), now)
  const picked = pickPersistedAppState(scene.appState as Record<string, unknown>) as Record<string, unknown>
  const base = persisted.appState as Record<string, unknown>
  const keys = Object.keys(picked).filter((key) => canonicalStringify(picked[key]) !== canonicalStringify(base[key]))
  if (!elements.length && !keys.length) return null
  const files: Record<string, SceneFileMetadata> = {}
  for (const id of referencedFileIds(elements)) {
    const local = scene.files[id]
    const meta = local ? toMetadata(local) : persisted.files[id]
    if (meta) files[id] = meta
  }
  const body: SceneDeltaBody<E> = { elements, files, fileIds: Object.keys(files) }
  if (keys.length) body.appState = Object.fromEntries(keys.map((key) => [key, picked[key]])) as PersistedAppState
  return body
}

function toMetadata(file: SceneFile): SceneFileMetadata {
  const meta: SceneFileMetadata = { id: file.id, mimeType: file.mimeType, created: file.created }
  if (typeof file.lastRetrieved === 'number') meta.lastRetrieved = file.lastRetrieved
  return meta
}

/** Same persisted content: identical element stamps, appState and file ids. */
export function sameObjectContent(a: SceneObject, b: SceneObject): boolean {
  if (a.elements.length !== b.elements.length || a.fileIds.length !== b.fileIds.length) return false
  const stamps = new Map(b.elements.map((element) => [element.id, element]))
  for (const element of a.elements) {
    const other = stamps.get(element.id)
    if (!other || other.version !== element.version || other.versionNonce !== element.versionNonce) return false
  }
  if (a.fileIds.some((id, index) => b.fileIds[index] !== id)) return false
  return canonicalStringify(a.appState) === canonicalStringify(b.appState)
}

/** The revision a scene object was written for (`{revision}-{uuid}.json.gz`), or null. */
export function objectRevision(path: string): number | null {
  const match = /\/scenes\/([1-9]\d{0,14})-[^/]+$/.exec(path)
  return match ? Number(match[1]) : null
}

/** Full-jitter backoff: uniform in [0, min(max, base * 2^attempt)]. */
export function fullJitter(attempt: number, baseMs: number, maxMs: number, random: () => number): number {
  return Math.round(random() * Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt)))
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * Downloads the object a head points at. A superseded head's object may already be gone: the
 * checkpoint trigger deletes the previous object about a second after the next save unless it is
 * kept as a version. A reader that read head N just before head N+1 landed then gets "not found";
 * re-read the head and load the newer one instead. A "server" read can itself lag for a moment
 * (the Firestore SDK answers it from an active listener on the same document, measured stale for
 * 75+ ms after a commit on real Firebase), so an unchanged answer is retried after a short wait.
 * Fails only when the head stays on the missing object.
 */
export async function readCurrentObject<E extends SceneElement>(
  backend: CloudBackend,
  boardId: string,
  head: SceneHead,
  wait: (ms: number) => Promise<void> = sleep,
): Promise<{ head: SceneHead; object: SceneObject<E> }> {
  for (let attempt = 0; ; attempt++) {
    try {
      const bytes = await backend.getObject(head.objectPath, head.sha256)
      return { head, object: (await decodeSceneObjectOffThread(bytes)) as SceneObject<E> }
    } catch (error) {
      if (classifyError(error) !== 'not-found' || attempt >= 5) throw error
      head = await nextHead(backend, boardId, head, error, () => wait(200 * (attempt + 1)))
    }
  }
}

/** The head to try next after `head`'s object was not found; waits first when it has not moved. */
async function nextHead(
  backend: CloudBackend,
  boardId: string,
  head: SceneHead,
  notFound: unknown,
  wait: () => Promise<void>,
): Promise<SceneHead> {
  const fresh = await rereadHead(backend, boardId, head)
  if (!fresh) throw notFound
  if (fresh.objectPath === head.objectPath) await wait()
  return fresh
}

/**
 * The head again after its object was not found: first a cheap read; if it still shows the missing
 * object (it can be answered by a lagging listener), a strongly consistent one.
 */
async function rereadHead(backend: CloudBackend, boardId: string, head: SceneHead): Promise<SceneHead | null> {
  const fresh = await backend.readHead(boardId, 'server')
  return fresh?.objectPath === head.objectPath ? backend.readHead(boardId, 'fresh') : fresh
}
