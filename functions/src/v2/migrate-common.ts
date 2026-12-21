/** Types and building blocks shared by the migration paths (migrate.ts, migrate-legacy.ts). */
import { randomUUID } from 'node:crypto'
import { generateKeyBetween, generateNKeysBetween } from 'fractional-indexing'
import { Timestamp, type DocumentData } from 'firebase-admin/firestore'
import type { SceneActor, SceneBinding } from '../scene-access.js'
import {
  createSceneObject,
  encodeSceneObject,
  HEAD_WRITE_FORMAT_VERSION,
  pickPersistedAppState,
  SCENE_CONTENT_TYPE,
  sceneObjectPath,
  sha256Hex,
  type SceneObject,
} from './format.js'
import { flattenLegacyNotes } from './legacy-notes.js'
import type { FileMigrationReport } from './migrate-files.js'
import { createObject, deleteObjectIfExists } from './storage-io.js'
import { millis, type AdminSceneHead } from './versions.js'

export type HeadSummary = {
  ownerId: string
  projectId: string | null
  revision: number
  objectPath: string
  sha256: string
  sizeBytes: number
  elementCount: number
  updatedAtMs: number
}

export type MigrationResult = {
  migrated: boolean
  head: HeadSummary
  source?: 'chunked' | 'embedded' | 'none'
  versionsMigrated?: number
  versionsFailed?: number
  versionsSkippedForTime?: number
  files?: FileMigrationReport
  droppedFields?: string[]
}

export type MigrationOptions = {
  actor: SceneActor
  projectId?: string | null
  /** Admin batch migration only: the operator is trusted, no share checks. */
  skipAuthorization?: boolean
  nowMs?: number
  maxVersions?: number
  /** Stop converting older versions after this long (the head is always migrated). */
  versionBudgetMs?: number
  /**
   * Documents already read (and written) by this call, by path (`undefined` = missing), e.g. by the
   * first-open metadata transaction; they replace the batched first read.
   */
  prefetched?: Map<string, DocumentData | undefined>
  /**
   * Called once the caller is authorized, with the board's binding, and awaited before the call
   * returns. It runs while the head is written (the callable publishes the board's access there).
   */
  onAuthorized?: (binding: SceneBinding) => Promise<unknown>
}

/** Authorizes the caller for a binding (and starts the access publication on the first call). */
export type Authorize = (binding: SceneBinding) => Promise<void>

export type StoredScene = { path: string; sha256: string; sizeBytes: number }

export const emptyFilesReport = (): FileMigrationReport => ({ copied: [], alreadyPresent: [], missing: [], rejected: [] })

export function summarizeHead(head: AdminSceneHead): HeadSummary {
  return {
    ownerId: head.ownerId,
    projectId: head.projectId ?? null,
    revision: head.revision,
    objectPath: head.objectPath,
    sha256: head.sha256,
    sizeBytes: head.sizeBytes,
    elementCount: head.elementCount,
    updatedAtMs: millis(head.updatedAt),
  }
}

const versionOr = (value: unknown, fallback: number) => (Number.isFinite(value) ? value : fallback)

/**
 * Legacy content to a v2 scene object: persisted appState subset (as the client saves it), file
 * metadata only, and numeric version/versionNonce on every element (the v2 contract requires them;
 * Excalidraw always sets them, very old embedded scenes might not).
 */
const isKey = (key: unknown): key is string => {
  if (typeof key !== 'string' || key === '') return false
  try {
    generateKeyBetween(key, null)
    return true
  } catch {
    return false
  }
}

/**
 * Positions of the longest strictly increasing run of keys (code-unit order, as the client sorts),
 * skipping missing ones: the keys that can stay.
 */
function longestIncreasing(keys: (string | null)[]): Set<number> {
  const tails: number[] = [] // tails[k]: position ending the best run of length k + 1
  const previous = new Map<number, number>()
  keys.forEach((key, position) => {
    if (key === null) return
    let low = 0
    let high = tails.length
    while (low < high) {
      const middle = (low + high) >> 1
      if ((keys[tails[middle]] as string) < key) low = middle + 1
      else high = middle
    }
    if (low > 0) previous.set(position, tails[low - 1])
    tails[low] = position
  })
  const kept = new Set<number>()
  for (let position = tails.at(-1); position !== undefined; position = previous.get(position)) kept.add(position)
  return kept
}

/**
 * v1 drew a board in list order (Excalidraw's restore keeps the order and repairs the indices); the
 * new client sorts by fractional `index` when every element has one (`orderByFractionalIndex`),
 * else keeps the list order. A v1 list whose indices are all set but out of order or duplicated
 * (verify-boards on dev, 2026-12-22) would be restacked, so keep the longest run of valid keys
 * already in list order and give the others keys between their neighbours. Any other list is
 * returned unchanged (the client draws it in list order, as v1 did).
 */
export function indicesInListOrder<E extends Record<string, unknown>>(elements: E[]): E[] {
  const indexed = elements.every((element) => typeof element.index === 'string')
  const ordered = elements.every((element, position) => position === 0 || (elements[position - 1].index as string) < (element.index as string))
  if (!indexed || ordered) return elements
  const keys = elements.map((element) => (isKey(element.index) ? element.index : null))
  const kept = longestIncreasing(keys)
  const out = [...elements]
  for (let start = 0; start < out.length; ) {
    if (kept.has(start)) {
      start++
      continue
    }
    let end = start
    while (end < out.length && !kept.has(end)) end++
    const fresh = generateNKeysBetween(start > 0 ? (out[start - 1].index as string) : null, end < out.length ? (keys[end] as string) : null, end - start)
    for (let position = start; position < end; position++) out[position] = { ...out[position], index: fresh[position - start] }
    start = end
  }
  return out
}

export function legacyToSceneObject(scene: { elements?: unknown[]; appState?: unknown; files?: unknown }): SceneObject {
  const elements = indicesInListOrder(
    (Array.isArray(scene.elements) ? scene.elements : []).map((element) => {
      const value = element as Record<string, unknown>
      return { ...value, version: versionOr(value?.version, 1), versionNonce: versionOr(value?.versionNonce, 0) }
    }),
  )
  return createSceneObject({
    elements,
    appState: pickPersistedAppState((scene.appState as Record<string, unknown>) ?? {}),
    files: (scene.files as Record<string, unknown>) ?? {},
  })
}

/** Uploads one scene object (create-only) and records its path in `uploaded` for clean-up. */
export async function uploadScene(boardId: string, revision: number, scene: SceneObject, uploaded: string[]): Promise<StoredScene> {
  const bytes = encodeSceneObject(scene)
  const path = sceneObjectPath(boardId, revision, randomUUID())
  await createObject(path, bytes, SCENE_CONTENT_TYPE, { migratedFrom: 'legacy' })
  uploaded.push(path)
  return { path, sha256: sha256Hex(bytes), sizeBytes: bytes.byteLength }
}

/** Removes this call's uploads (a concurrent migration won, or this one failed). */
export async function discardUploads(uploaded: string[]): Promise<void> {
  await Promise.allSettled(uploaded.map((path) => deleteObjectIfExists(path)))
}

export function newHead(binding: SceneBinding, revision: number, object: StoredScene, scene: SceneObject, uid: string): AdminSceneHead {
  return {
    formatVersion: HEAD_WRITE_FORMAT_VERSION,
    ownerId: binding.ownerId,
    projectId: binding.projectId,
    revision,
    objectPath: object.path,
    sha256: object.sha256,
    sizeBytes: object.sizeBytes,
    elementCount: scene.elements.length,
    updatedAt: Timestamp.now(),
    updatedBy: uid,
    reason: 'migrate',
    label: null,
  }
}

/** Best effort: every later migrate call (each v2 open of the board) retries a failed flatten. */
export async function flattenNotes(boardId: string): Promise<void> {
  await flattenLegacyNotes(boardId).catch((error) => console.warn('v2-migrate-notes-failed', boardId, String(error)))
}
