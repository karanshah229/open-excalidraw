/**
 * Read-only access to legacy (v1) chunked scenes for the migration (delete together with the
 * migration code once every environment has run `scripts/v2/migrate-all.mjs --apply`).
 *
 * Layout: `boardScenes/{boardId}` (head: `headRevisionId`, `generation`), a revision document
 * with a paged manifest of chunk references (`revisions/{id}/pages/{slot}`), and content-addressed
 * chunks (`chunks/{chunkId}`) whose payload is a canonical JSON array of scene records. Reads go
 * through the Admin SDK, so no legacy rules are needed.
 */
import { createHash } from 'node:crypto'
import { getFirestore, type DocumentData } from 'firebase-admin/firestore'
import { HttpsError } from 'firebase-functions/v2/https'
import { canonicalStringify } from './format.js'

const LEGACY_SCENE_FORMAT_VERSION = 1
const MAX_CHUNKS = 512
const MAX_PAGES = 6
const RECORD_KINDS = ['header', 'appState', 'element', 'file', 'extra']
const SCENE_KEYS = ['elements', 'appState', 'files']

export type LegacyScene = {
  elements: Record<string, unknown>[]
  appState: Record<string, unknown>
  files?: Record<string, unknown>
  [key: string]: unknown
}
type ChunkReference = { chunkId: string; digest: string }
type SceneRecord = { key: string; kind: 'header' | 'appState' | 'element' | 'file' | 'extra'; value: unknown; order?: number }
type Chunk = { chunkId: string; digest: string; payload: string }

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')
const pageId = (slot: number) => String(slot).padStart(6, '0')
const inRange = (value: unknown, max: number) => Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= max
function invalid(message: string): never {
  throw new HttpsError('failed-precondition', message)
}

const isSceneRecord = (record: unknown): record is SceneRecord =>
  isObject(record) && typeof record.key === 'string' && Object.hasOwn(record, 'value') && RECORD_KINDS.includes(String(record.kind))

function parseRecords(payload: string): SceneRecord[] {
  const records: unknown = JSON.parse(payload)
  if (!Array.isArray(records) || records.length === 0) throw new Error('Invalid empty chunk payload.')
  if (!records.every(isSceneRecord)) throw new Error('Invalid chunk record.')
  return records
}

/** Every record of every chunk, after checking each chunk's digest and that record keys are unique. */
function collectRecords(chunks: Chunk[]): SceneRecord[] {
  const records = chunks.flatMap((chunk) => {
    if (sha256(chunk.payload) !== chunk.digest) throw new Error('Chunk digest mismatch.')
    return parseRecords(chunk.payload)
  })
  if (new Set(records.map((record) => record.key)).size !== records.length) throw new Error('Duplicate scene record.')
  return records
}

function sceneHeader(records: SceneRecord[]): { hasFiles: boolean; appState: Record<string, unknown> } {
  const header = records.find((record) => record.key === '$header')
  const state = records.find((record) => record.key === '$appState')
  if (header?.kind !== 'header' || !isObject(header.value) || typeof header.value.hasFiles !== 'boolean')
    throw new Error('Missing scene header.')
  if (state?.kind !== 'appState' || !isObject(state.value)) throw new Error('Missing scene app state.')
  return { hasFiles: header.value.hasFiles, appState: state.value }
}

/** Element records in their stored order; the order must be complete (0..n-1). */
function orderedElements(records: SceneRecord[]): Record<string, unknown>[] {
  const elements = records
    .filter((record) => record.kind === 'element')
    .map((record) => {
      if (!isObject(record.value) || record.key !== `element:${String(record.value.id)}` || !Number.isSafeInteger(record.order))
        throw new Error('Invalid scene element record.')
      return { order: Number(record.order), value: record.value }
    })
  elements.sort((a, b) => a.order - b.order)
  if (elements.some((element, index) => element.order !== index)) throw new Error('Incomplete scene element order.')
  return elements.map((element) => element.value)
}

/** `[name, value]` of the records of one kind whose key starts with `prefix`. */
const keyedRecords = (records: SceneRecord[], kind: SceneRecord['kind'], prefix: string): [string, unknown][] =>
  records
    .filter((record) => record.kind === kind && record.key.startsWith(prefix))
    .map((record) => [record.key.slice(prefix.length), record.value])

/** Reassembles a scene from its chunk payloads (checks digests, record identity and element order). */
function assembleScene(chunks: Chunk[]): LegacyScene {
  const records = collectRecords(chunks)
  const { hasFiles, appState } = sceneHeader(records)
  const elements = orderedElements(records)
  const extra = keyedRecords(records, 'extra', 'extra:').filter(([name]) => !SCENE_KEYS.includes(name))
  return {
    ...Object.fromEntries(extra),
    elements,
    appState,
    ...(hasFiles ? { files: Object.fromEntries(keyedRecords(records, 'file', 'file:')) } : {}),
  }
}

async function getMany(paths: string[]) {
  const db = getFirestore()
  const results = []
  for (let start = 0; start < paths.length; start += 40)
    results.push(...(await db.getAll(...paths.slice(start, start + 40).map((path) => db.doc(path)))))
  return results
}

const validRevision = (revision: DocumentData | undefined, generation: unknown): revision is DocumentData =>
  Boolean(revision) &&
  revision!.generation === generation &&
  revision!.sceneFormatVersion === LEGACY_SCENE_FORMAT_VERSION &&
  inRange(revision!.pageCount, MAX_PAGES) &&
  inRange(revision!.chunkCount, MAX_CHUNKS)

/** The manifest's chunk references; the manifest digest must match the revision's. */
async function readManifest(revisionPath: string, revision: DocumentData, generation: unknown): Promise<ChunkReference[]> {
  const pages = await getMany(Array.from({ length: revision.pageCount }, (_, slot) => `${revisionPath}/pages/${pageId(slot)}`))
  const references: ChunkReference[] = pages.flatMap((page) => {
    const pageReferences = page.data()?.references
    if (!Array.isArray(pageReferences)) invalid('Missing manifest page.')
    return pageReferences
  })
  const manifestDigest = sha256(canonicalStringify({ sceneFormatVersion: LEGACY_SCENE_FORMAT_VERSION, generation, references }))
  if (
    references.length !== revision.chunkCount ||
    new Set(references.map((reference) => reference.chunkId)).size !== references.length ||
    references.some((reference) => typeof reference.chunkId !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(reference.chunkId)) ||
    manifestDigest !== revision.candidateDigest
  )
    invalid('Invalid manifest.')
  return references
}

/**
 * Loads one committed legacy revision (`head.headRevisionId` of `head.generation`). Throws
 * `failed-precondition` if the revision, its manifest or a chunk is missing or inconsistent.
 */
export async function loadLegacySceneRevision(boardId: string, head: DocumentData): Promise<LegacyScene> {
  if (typeof head.headRevisionId !== 'string') invalid('The scene has no committed revision.')
  const root = `boardScenes/${boardId}`
  const revisionPath = `${root}/revisions/${head.headRevisionId}`
  const revision = (await getFirestore().doc(revisionPath).get()).data()
  if (!validRevision(revision, head.generation)) invalid('Invalid scene revision.')
  const references = await readManifest(revisionPath, revision, head.generation)
  const snapshots = await getMany(references.map((reference) => `${root}/chunks/${reference.chunkId}`))
  const chunks = snapshots.map((snapshot, slot) => {
    const chunk = snapshot.data()
    if (!chunk || chunk.digest !== references[slot].digest || chunk.generation !== head.generation)
      invalid('Missing scene chunk.')
    return { chunkId: snapshot.id, digest: chunk.digest as string, payload: chunk.payload as string }
  })
  return assembleScene(chunks)
}
