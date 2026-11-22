/**
 * Lazy per-board migration to the v2 core (ADR 008 §3): `migrateBoardToV2({ boardId, projectId? })`.
 *
 * Migrated: the committed legacy head scene (chunked `boardScenes` revision, or the embedded
 * scene on the board documents for boards that were never chunked), its image bytes (copied to
 * `boards/{id}/files/{fileId}`), and legacy history newer than 30 days thinned to v2 checkpoint
 * granularity (named versions always included). Not migrated: uncheckpointed RTDB deltas, the
 * deletion ledger and other non-scene top-level fields, branches/receipts. Speaker notes: the
 * current legacy note snapshot is copied into `slideNotes/{id}/notes/*` (flattenLegacyNotes,
 * idempotent, also on later calls) and each migrated version links its legacy note snapshot.
 * Any user with read access may migrate. Legacy documents are only read, never changed.
 */
import { randomUUID } from 'node:crypto'
import { getFirestore, Timestamp } from 'firebase-admin/firestore'
import { HttpsError, onCall, type CallableRequest } from 'firebase-functions/v2/https'
import { authorizeScene, type SceneActor } from '../scene-access.js'
import {
  createSceneObject,
  encodeSceneObject,
  FORMAT_VERSION,
  isBoardId,
  pickPersistedAppState,
  SCENE_CONTENT_TYPE,
  sceneObjectPath,
  sha256Hex,
  type SceneObject,
} from './format.js'
import { listLegacyVersionCandidates, loadLegacyRevision, readLegacyBoard, readLegacyFence } from './legacy-reader.js'
import { migrateSceneFiles, type FileMigrationReport } from './migrate-files.js'
import { enforceAppCheck, syncAccessFunctionRegion } from './params.js'
import { flattenLegacyNotes, linkLegacyVersionNotes } from './notes.js'
import { markLegacyRoomMigrated } from './rollout-gate.js'
import { createObject, deleteObjectIfExists } from './storage-io.js'
import { headRef, millis, readHead, versionRef, type AdminSceneHead, type AdminSceneVersion } from './versions.js'

export const MAX_MIGRATED_VERSIONS = 50
const SCENE_FIELDS = new Set(['elements', 'appState', 'files'])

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
}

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

/**
 * Legacy content to a v2 scene object: persisted appState subset (as the client saves it), file
 * metadata only, and numeric version/versionNonce on every element (the v2 contract requires them;
 * Excalidraw always sets them, very old embedded scenes might not).
 */
export function legacyToSceneObject(scene: { elements?: unknown[]; appState?: unknown; files?: unknown }): SceneObject {
  const elements = (Array.isArray(scene.elements) ? scene.elements : []).map((element) => {
    const value = element as Record<string, unknown>
    return {
      ...value,
      version: Number.isFinite(value?.version) ? value.version : 1,
      versionNonce: Number.isFinite(value?.versionNonce) ? value.versionNonce : 0,
    }
  })
  return createSceneObject({
    elements,
    appState: pickPersistedAppState((scene.appState as Record<string, unknown>) ?? {}),
    files: (scene.files as Record<string, unknown>) ?? {},
  })
}

async function uploadScene(boardId: string, revision: number, scene: SceneObject, uploaded: string[]) {
  const bytes = encodeSceneObject(scene)
  const path = sceneObjectPath(boardId, revision, randomUUID())
  await createObject(path, bytes, SCENE_CONTENT_TYPE, { migratedFrom: 'legacy' })
  uploaded.push(path)
  return { path, sha256: sha256Hex(bytes), sizeBytes: bytes.byteLength }
}

/** A legacy writer changed the content while it was being converted (see legacyFence). */
class LegacyChangedError extends Error {}
const MIGRATION_ATTEMPTS = 3

export async function migrateBoard(boardId: string, options: MigrationOptions): Promise<MigrationResult> {
  if (!isBoardId(boardId)) throw new HttpsError('invalid-argument', 'Invalid board identifier.')
  if (options.projectId != null && !isBoardId(options.projectId))
    throw new HttpsError('invalid-argument', 'Invalid project identifier.')
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await migrateOnce(boardId, options)
      // Rollout gate: legacy RTDB rules reject element writes once this flag is set. Repeated on
      // every call (also for boards that were already migrated) so a failed set heals itself.
      await markLegacyRoomMigrated(boardId)
      return result
    } catch (error) {
      if (!(error instanceof LegacyChangedError)) throw error
      if (attempt >= MIGRATION_ATTEMPTS)
        throw new HttpsError('aborted', 'The board changed during migration. Retry shortly.', {
          reason: 'legacy-changed',
          retryAfterMs: 1000,
        })
    }
  }
}

async function migrateOnce(boardId: string, options: MigrationOptions): Promise<MigrationResult> {
  const started = Date.now()
  const nowMs = options.nowMs ?? started
  const existing = readHead((await headRef(boardId).get()).data())
  if (existing) {
    if (!options.skipAuthorization)
      await authorizeScene(
        boardId,
        { ownerId: existing.ownerId, projectId: existing.projectId ?? null },
        options.actor,
        undefined,
        false,
      )
    await flattenNotes(boardId)
    return { migrated: false, head: summarizeHead(existing) }
  }

  const legacy = await readLegacyBoard(boardId, options.actor.uid, options.projectId)
  // Read access is enough: migration only converts existing content, server-side and idempotently.
  if (!options.skipAuthorization) await authorizeScene(boardId, legacy.binding, options.actor, undefined, false)
  if (legacy.head?.restoreOperationId)
    throw new HttpsError('unavailable', 'A legacy restore is in progress. Retry shortly.', { retryAfterMs: 5000 })
  if (!legacy.binding.projectId && !legacy.head && legacy.source === 'none')
    throw new HttpsError('failed-precondition', 'Board has no metadata to migrate.')

  const files: FileMigrationReport = { copied: [], alreadyPresent: [], missing: [], rejected: [] }
  const legacyScene = legacy.scene ?? { elements: [], appState: {}, files: {} }
  const droppedFields = Object.keys(legacyScene).filter((key) => !SCENE_FIELDS.has(key))
  const headScene = legacyToSceneObject(legacyScene)
  await migrateSceneFiles(boardId, legacy.binding.ownerId, (legacyScene.files as Record<string, unknown>) ?? {}, files)

  const candidates =
    legacy.source === 'chunked' && legacy.head
      ? await listLegacyVersionCandidates(boardId, legacy.head, nowMs, options.maxVersions ?? MAX_MIGRATED_VERSIONS)
      : []
  // Revisions 1..K are reserved for versions (oldest = 1), the head gets K + 1. Gaps left by
  // versions that fail to load are harmless: version ids only need to be unique and below the head.
  const headRevision = candidates.length + 1
  const uploaded: string[] = []
  try {
    const headObject = await uploadScene(boardId, headRevision, headScene, uploaded)
    const versions: AdminSceneVersion[] = []
    const noteLinks: [revision: number, notesRevisionId: string][] = []
    let versionsFailed = 0
    let versionsSkippedForTime = 0
    const budget = options.versionBudgetMs ?? 150_000
    for (let index = 0; index < candidates.length; index++) {
      const candidate = candidates[index]
      if (Date.now() - started > budget) {
        versionsSkippedForTime = candidates.length - index
        break
      }
      try {
        const scene = await loadLegacyRevision(boardId, candidate.revisionId, candidate.generation)
        const object = legacyToSceneObject(scene)
        await migrateSceneFiles(boardId, legacy.binding.ownerId, (scene.files as Record<string, unknown>) ?? {}, files)
        const revision = candidates.length - index
        const stored = await uploadScene(boardId, revision, object, uploaded)
        versions.push({
          formatVersion: FORMAT_VERSION,
          revision,
          objectPath: stored.path,
          sha256: stored.sha256,
          sizeBytes: stored.sizeBytes,
          elementCount: object.elements.length,
          fileIds: object.fileIds,
          createdAt: Timestamp.fromMillis(candidate.createdAtMs),
          createdBy: candidate.createdBy,
          reason: candidate.named ? 'named' : 'edit',
          keptBecause: 'migrated',
          label: candidate.label,
          expiresAt: candidate.expiresAtMs === null ? null : Timestamp.fromMillis(candidate.expiresAtMs),
        })
        if (candidate.notesRevisionId) noteLinks.push([revision, candidate.notesRevisionId])
      } catch (error) {
        // Best effort: revisions swept by the legacy cleanup (risks R1–R3) cannot be loaded.
        versionsFailed++
        console.warn('v2-migrate-version-failed', boardId, candidate.revisionId, String(error))
      }
    }

    const head: AdminSceneHead = {
      formatVersion: FORMAT_VERSION,
      ownerId: legacy.binding.ownerId,
      projectId: legacy.binding.projectId,
      revision: headRevision,
      objectPath: headObject.path,
      sha256: headObject.sha256,
      sizeBytes: headObject.sizeBytes,
      elementCount: headScene.elements.length,
      updatedAt: Timestamp.now(),
      updatedBy: options.actor.uid,
      reason: 'migrate',
      label: null,
    }
    const winner = await getFirestore().runTransaction(async (tx) => {
      const current = readHead((await tx.get(headRef(boardId))).data())
      if (current) return current
      // Legacy writers check sceneHeads inside their own transactions; reading their documents
      // here makes the switch atomic: either their write is in what we converted, or we retry.
      if ((await readLegacyFence(tx, boardId, legacy.binding)) !== legacy.fence) throw new LegacyChangedError()
      tx.create(headRef(boardId), head)
      for (const version of versions) tx.set(versionRef(boardId, version.revision), version)
      return null
    })
    await flattenNotes(boardId)
    if (winner) {
      // A concurrent migration won; our objects are unreferenced.
      await Promise.allSettled(uploaded.map((path) => deleteObjectIfExists(path)))
      return { migrated: false, head: summarizeHead(winner) }
    }
    // Speaker notes of migrated versions: point at the legacy snapshots (best effort, previews only).
    await Promise.allSettled(
      noteLinks.map(([revision, notesRevisionId]) => linkLegacyVersionNotes(boardId, String(revision), notesRevisionId)),
    )
    return {
      migrated: true,
      head: summarizeHead(head),
      source: legacy.source,
      versionsMigrated: versions.length,
      versionsFailed,
      versionsSkippedForTime,
      files,
      droppedFields,
    }
  } catch (error) {
    await Promise.allSettled(uploaded.map((path) => deleteObjectIfExists(path)))
    throw error
  }
}

/** Best effort: the legacy snapshot still backs reads (notes.ts resolveV2Note) if this fails. */
async function flattenNotes(boardId: string) {
  await flattenLegacyNotes(boardId).catch((error) => console.warn('v2-migrate-notes-failed', boardId, String(error)))
}

function actorOf(request: CallableRequest): SceneActor {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in to migrate this board.')
  return {
    uid: request.auth.uid,
    email:
      request.auth.token.email_verified === true ? String(request.auth.token.email ?? '').toLowerCase() : undefined,
  }
}

export const migrateBoardToV2 = onCall(
  { region: syncAccessFunctionRegion, enforceAppCheck: enforceAppCheck.value(), timeoutSeconds: 300, memory: '1GiB' },
  async (request) => {
    const data = (request.data ?? {}) as { boardId?: unknown; projectId?: unknown }
    if (!isBoardId(data.boardId)) throw new HttpsError('invalid-argument', 'Invalid board identifier.')
    const projectId = data.projectId == null ? null : String(data.projectId)
    return migrateBoard(data.boardId, { actor: actorOf(request), projectId })
  },
)
