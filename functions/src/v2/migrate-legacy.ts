/**
 * Migration of a board with legacy (v1) content: the committed legacy head scene (chunked or
 * embedded), its image bytes, and recent legacy history thinned to v2 checkpoints (migrate.ts has
 * the overview). One transaction creates the head and the converted versions only if the head is
 * still absent; a concurrent loser deletes its uploads and returns the winner's head.
 */
import { getFirestore, Timestamp } from 'firebase-admin/firestore'
import { HttpsError } from 'firebase-functions/v2/https'
import { FORMAT_VERSION } from './format.js'
import { copyLegacyVersionNotes } from './legacy-notes.js'
import { listLegacyVersionCandidates, loadLegacyRevision, readLegacyBoard, type LegacyVersionCandidate } from './legacy-reader.js'
import { migrateSceneFiles, type FileMigrationReport } from './migrate-files.js'
import {
  discardUploads,
  emptyFilesReport,
  flattenNotes,
  legacyToSceneObject,
  newHead,
  summarizeHead,
  uploadScene,
  type Authorize,
  type MigrationOptions,
  type MigrationResult,
} from './migrate-common.js'
import { headRef, readHead, versionRef, type AdminSceneHead, type AdminSceneVersion } from './versions.js'

export const MAX_MIGRATED_VERSIONS = 50
const SCENE_FIELDS = new Set(['elements', 'appState', 'files'])
const filesOf = (scene: { files?: unknown }) => (scene.files as Record<string, unknown>) ?? {}

type ConversionContext = { boardId: string; ownerId: string; files: FileMigrationReport; uploaded: string[] }
type ConvertedVersions = {
  versions: AdminSceneVersion[]
  noteLinks: [revision: number, notesRevisionId: string][]
  failed: number
  skippedForTime: number
}

async function convertLegacyVersion(
  context: ConversionContext,
  candidate: LegacyVersionCandidate,
  revision: number,
): Promise<AdminSceneVersion> {
  const scene = await loadLegacyRevision(context.boardId, candidate.revisionId, candidate.generation)
  const object = legacyToSceneObject(scene)
  await migrateSceneFiles(context.boardId, context.ownerId, filesOf(scene), context.files)
  const stored = await uploadScene(context.boardId, revision, object, context.uploaded)
  return {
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
  }
}

/**
 * Converts the candidates (newest first) into versions `candidates.length` down to 1, until
 * `deadlineMs`. Best effort: revisions swept by the legacy cleanup (risks R1–R3) cannot be loaded.
 */
async function convertLegacyVersions(
  context: ConversionContext,
  candidates: LegacyVersionCandidate[],
  deadlineMs: number,
): Promise<ConvertedVersions> {
  const converted: ConvertedVersions = { versions: [], noteLinks: [], failed: 0, skippedForTime: 0 }
  for (const [index, candidate] of candidates.entries()) {
    if (Date.now() > deadlineMs) {
      converted.skippedForTime = candidates.length - index
      break
    }
    const revision = candidates.length - index
    try {
      converted.versions.push(await convertLegacyVersion(context, candidate, revision))
      if (candidate.notesRevisionId) converted.noteLinks.push([revision, candidate.notesRevisionId])
    } catch (error) {
      converted.failed++
      console.warn('v2-migrate-version-failed', context.boardId, candidate.revisionId, String(error))
    }
  }
  return converted
}

/** Creates the head and its versions unless a head exists; returns that existing head (the winner). */
function createHeadWithVersions(boardId: string, head: AdminSceneHead, versions: AdminSceneVersion[]): Promise<AdminSceneHead | null> {
  return getFirestore().runTransaction(async (tx) => {
    const current = readHead((await tx.get(headRef(boardId))).data())
    if (current) return current
    tx.create(headRef(boardId), head)
    for (const version of versions) tx.set(versionRef(boardId, version.revision), version)
    return null
  })
}

export async function migrateLegacyBoard(
  boardId: string,
  options: MigrationOptions,
  authorize: Authorize,
  started: number,
): Promise<MigrationResult> {
  const legacy = await readLegacyBoard(boardId, options.actor.uid, options.projectId)
  // Read access is enough: migration only converts existing content, server-side and idempotently.
  await authorize(legacy.binding)
  if (!legacy.binding.projectId && !legacy.head && legacy.source === 'none')
    throw new HttpsError('failed-precondition', 'Board has no metadata to migrate.')

  const context: ConversionContext = { boardId, ownerId: legacy.binding.ownerId, files: emptyFilesReport(), uploaded: [] }
  const legacyScene = legacy.scene ?? { elements: [], appState: {}, files: {} }
  const droppedFields = Object.keys(legacyScene).filter((key) => !SCENE_FIELDS.has(key))
  const headScene = legacyToSceneObject(legacyScene)
  await migrateSceneFiles(boardId, context.ownerId, filesOf(legacyScene), context.files)
  const candidates =
    legacy.source === 'chunked' && legacy.head
      ? await listLegacyVersionCandidates(boardId, legacy.head, options.nowMs ?? started, options.maxVersions ?? MAX_MIGRATED_VERSIONS)
      : []
  // Revisions 1..K are reserved for versions (oldest = 1), the head gets K + 1. Gaps left by
  // versions that fail to load are harmless: version ids only need to be unique and below the head.
  const headRevision = candidates.length + 1
  try {
    const headObject = await uploadScene(boardId, headRevision, headScene, context.uploaded)
    const converted = await convertLegacyVersions(context, candidates, started + (options.versionBudgetMs ?? 150_000))
    const head = newHead(legacy.binding, headRevision, headObject, headScene, options.actor.uid)
    const winner = await createHeadWithVersions(boardId, head, converted.versions)
    await flattenNotes(boardId)
    if (winner) {
      // A concurrent migration won; our objects are unreferenced.
      await discardUploads(context.uploaded)
      return { migrated: false, head: summarizeHead(winner) }
    }
    // Speaker notes of migrated versions (best effort, history previews only).
    await Promise.allSettled(
      converted.noteLinks.map(([revision, notesRevisionId]) => copyLegacyVersionNotes(boardId, String(revision), notesRevisionId)),
    )
    return {
      migrated: true,
      head: summarizeHead(head),
      source: legacy.source,
      versionsMigrated: converted.versions.length,
      versionsFailed: converted.failed,
      versionsSkippedForTime: converted.skippedForTime,
      files: context.files,
      droppedFields,
    }
  } catch (error) {
    await discardUploads(context.uploaded)
    throw error
  }
}
