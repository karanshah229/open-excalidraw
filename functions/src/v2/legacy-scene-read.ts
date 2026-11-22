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

export type LegacyScene = {
  elements: Record<string, unknown>[]
  appState: Record<string, unknown>
  files?: Record<string, unknown>
  [key: string]: unknown
}
type ChunkReference = { chunkId: string; digest: string }
type SceneRecord = { key: string; kind: 'header' | 'appState' | 'element' | 'file' | 'extra'; value: unknown; order?: number }

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')
const pageId = (slot: number) => String(slot).padStart(6, '0')
function invalid(message: string): never {
  throw new HttpsError('failed-precondition', message)
}

function parseRecords(payload: string): SceneRecord[] {
  const records: unknown = JSON.parse(payload)
  if (!Array.isArray(records) || records.length === 0) throw new Error('Invalid empty chunk payload.')
  for (const record of records)
    if (
      !isObject(record) ||
      typeof record.key !== 'string' ||
      !Object.hasOwn(record, 'value') ||
      !['header', 'appState', 'element', 'file', 'extra'].includes(String(record.kind))
    )
      throw new Error('Invalid chunk record.')
  return records as SceneRecord[]
}

/** Reassembles a scene from its chunk payloads (checks digests, record identity and element order). */
function assembleScene(chunks: { chunkId: string; digest: string; payload: string }[]): LegacyScene {
  const records: SceneRecord[] = []
  const keys = new Set<string>()
  for (const chunk of chunks) {
    if (sha256(chunk.payload) !== chunk.digest) throw new Error('Chunk digest mismatch.')
    for (const record of parseRecords(chunk.payload)) {
      if (keys.has(record.key)) throw new Error('Duplicate scene record.')
      keys.add(record.key)
      records.push(record)
    }
  }
  const header = records.find((record) => record.key === '$header')
  const state = records.find((record) => record.key === '$appState')
  if (header?.kind !== 'header' || !isObject(header.value) || typeof header.value.hasFiles !== 'boolean')
    throw new Error('Missing scene header.')
  if (state?.kind !== 'appState' || !isObject(state.value)) throw new Error('Missing scene app state.')
  const elements: { order: number; value: Record<string, unknown> }[] = []
  const files: [string, unknown][] = []
  const extra: [string, unknown][] = []
  for (const record of records) {
    if (record.kind === 'element') {
      if (!isObject(record.value) || record.key !== `element:${String(record.value.id)}` || !Number.isSafeInteger(record.order))
        throw new Error('Invalid scene element record.')
      elements.push({ order: Number(record.order), value: record.value })
    } else if (record.kind === 'file' && record.key.startsWith('file:') && header.value.hasFiles) {
      files.push([record.key.slice(5), record.value])
    } else if (record.kind === 'extra' && record.key.startsWith('extra:')) {
      const name = record.key.slice(6)
      if (!['elements', 'appState', 'files'].includes(name)) extra.push([name, record.value])
    }
  }
  elements.sort((a, b) => a.order - b.order)
  if (elements.some((element, index) => element.order !== index)) throw new Error('Incomplete scene element order.')
  return {
    ...Object.fromEntries(extra),
    elements: elements.map((element) => element.value),
    appState: state.value,
    ...(header.value.hasFiles ? { files: Object.fromEntries(files) } : {}),
  }
}

async function getMany(paths: string[]) {
  const db = getFirestore()
  const results = []
  for (let start = 0; start < paths.length; start += 40)
    results.push(...(await db.getAll(...paths.slice(start, start + 40).map((path) => db.doc(path)))))
  return results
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
  if (
    !revision ||
    revision.generation !== head.generation ||
    revision.sceneFormatVersion !== LEGACY_SCENE_FORMAT_VERSION ||
    !Number.isSafeInteger(revision.pageCount) ||
    revision.pageCount < 1 ||
    revision.pageCount > MAX_PAGES ||
    !Number.isSafeInteger(revision.chunkCount) ||
    revision.chunkCount < 1 ||
    revision.chunkCount > MAX_CHUNKS
  )
    invalid('Invalid scene revision.')
  const pages = await getMany(Array.from({ length: revision.pageCount }, (_, slot) => `${revisionPath}/pages/${pageId(slot)}`))
  const references: ChunkReference[] = pages.flatMap((page) => {
    const pageReferences = page.data()?.references
    if (!Array.isArray(pageReferences)) invalid('Missing manifest page.')
    return pageReferences
  })
  const manifestDigest = sha256(
    canonicalStringify({ sceneFormatVersion: LEGACY_SCENE_FORMAT_VERSION, generation: head.generation, references }),
  )
  if (
    references.length !== revision.chunkCount ||
    new Set(references.map((reference) => reference.chunkId)).size !== references.length ||
    references.some((reference) => typeof reference.chunkId !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(reference.chunkId)) ||
    manifestDigest !== revision.candidateDigest
  )
    invalid('Invalid manifest.')
  const snapshots = await getMany(references.map((reference) => `${root}/chunks/${reference.chunkId}`))
  const chunks = snapshots.map((snapshot, slot) => {
    const chunk = snapshot.data()
    if (!chunk || chunk.digest !== references[slot].digest || chunk.generation !== head.generation)
      invalid('Missing scene chunk.')
    return { chunkId: snapshot.id, digest: chunk.digest as string, payload: chunk.payload as string }
  })
  return assembleScene(chunks)
}
