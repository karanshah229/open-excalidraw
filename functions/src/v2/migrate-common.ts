/** Types and building blocks shared by the migration paths (migrate.ts, migrate-legacy.ts). */
import { randomUUID } from 'node:crypto'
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
export function legacyToSceneObject(scene: { elements?: unknown[]; appState?: unknown; files?: unknown }): SceneObject {
  const elements = (Array.isArray(scene.elements) ? scene.elements : []).map((element) => {
    const value = element as Record<string, unknown>
    return { ...value, version: versionOr(value?.version, 1), versionNonce: versionOr(value?.versionNonce, 0) }
  })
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
