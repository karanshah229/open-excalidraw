/**
 * History checkpoints (ADR 008 §2.2): when `sceneHeads/{boardId}` moves to a new object, decide
 * the fate of the PREVIOUS object — keep it as `versions/{previousRevision}` or delete it.
 *
 * Safety properties (all re-checked on every retry):
 * - Idempotent: the version id is the previous revision, created only if absent; deleting a
 *   missing object is a no-op; a retry after a delete finds the object missing and keeps nothing.
 * - Never deletes the object the head currently points at (fresh head read before deleting).
 * - Never deletes an object referenced by any version document.
 * - Only touches paths that parse as this board's scene objects.
 */
import { logger } from 'firebase-functions'
import { onDocumentWritten } from 'firebase-functions/v2/firestore'
import type { DocumentData } from 'firebase-admin/firestore'
import { getFirestore } from 'firebase-admin/firestore'
import {
  ALWAYS_KEEP_PREVIOUS_REASONS,
  CHECKPOINT_INTERVAL_MS,
  decodeSceneObject,
  isSceneObjectPathFor,
  sha256Hex,
  type VersionKeepReason,
} from './format.js'
import { firestoreFunctionRegion } from './params.js'
import { snapshotVersionNotes } from './notes.js'
import { refreshStorageAccess } from './storage-access.js'
import { deleteObjectIfExists, downloadObject } from './storage-io.js'
import {
  headRef,
  latestVersion,
  millis,
  readHead,
  versionFromHead,
  versionRef,
  versionReferencesObject,
  writeReason,
  type AdminSceneHead,
} from './versions.js'

/**
 * Previous writes kept whatever replaces them: a named checkpoint is never discarded, and the
 * migrated legacy head is the baseline of v2 history.
 */
const KEEP_WHATEVER_REPLACES: Partial<Record<string, VersionKeepReason>> = { named: 'named', migrate: 'migrated' }

/**
 * Pure keep/delete policy for the previous object. Returns why it is kept, or null to delete.
 * A compaction (`compact`) counts as an ordinary edit on either side, so history keeps at most one
 * automatic version per CHECKPOINT_INTERVAL_MS, taken at compaction points (delta saves §4.9).
 */
export function decideKeepPrevious(input: {
  beforeReason: unknown
  afterReason: unknown
  afterUpdatedAtMs: number
  latestVersionCreatedAtMs: number | null
}): VersionKeepReason | null {
  const afterReason = writeReason(input.afterReason)
  if ((ALWAYS_KEEP_PREVIOUS_REASONS as readonly string[]).includes(afterReason))
    return afterReason as VersionKeepReason
  const keptForBefore = KEEP_WHATEVER_REPLACES[writeReason(input.beforeReason)]
  if (keptForBefore) return keptForBefore
  if (input.latestVersionCreatedAtMs === null || !Number.isFinite(input.latestVersionCreatedAtMs)) return 'first'
  // Unknown write time: keeping is the safe direction.
  if (!Number.isFinite(input.afterUpdatedAtMs)) return 'interval'
  return input.afterUpdatedAtMs - input.latestVersionCreatedAtMs >= CHECKPOINT_INTERVAL_MS ? 'interval' : null
}

export type EnsureVersionResult = 'created' | 'exists' | 'missing-object'

/**
 * Create `versions/{head.revision}` for the object `head` points at, if absent.
 * File ids, digest and counts come from the object itself (trusted server read), not the head.
 */
export async function ensureVersion(
  boardId: string,
  head: AdminSceneHead,
  keptBecause: VersionKeepReason,
): Promise<EnsureVersionResult> {
  const ref = versionRef(boardId, head.revision)
  if ((await ref.get()).exists) return 'exists'
  const bytes = await downloadObject(head.objectPath)
  if (!bytes) return 'missing-object'
  let verified: { sha256: string; sizeBytes: number; elementCount: number } | undefined
  let fileIds: string[] | null = null
  try {
    const scene = decodeSceneObject(bytes)
    fileIds = scene.fileIds
    verified = { sha256: sha256Hex(bytes), sizeBytes: bytes.byteLength, elementCount: scene.elements.length }
  } catch (error) {
    // Keep the bytes anyway (a restore attempt can still report the problem); fileIds stay
    // unknown, which makes the image sweep fail closed for this board.
    logger.warn('v2-checkpoint-undecodable-object', { boardId, objectPath: head.objectPath, error: String(error) })
  }
  const version = versionFromHead(head, keptBecause, fileIds, verified)
  // Speaker notes are not part of scene objects: keep the notes of this version beside it (before
  // the version is listed, so a preview never misses them). Best effort: notes never block history.
  try {
    await snapshotVersionNotes(boardId, String(head.revision))
  } catch (error) {
    logger.warn('v2-checkpoint-notes-snapshot-failed', { boardId, revision: head.revision, error: String(error) })
  }
  return getFirestore().runTransaction(async (tx) => {
    if ((await tx.get(ref)).exists) return 'exists' as const
    tx.create(ref, version)
    return 'created' as const
  })
}

export type CheckpointOutcome = {
  named?: EnsureVersionResult
  previous:
    | 'none'
    | 'head-deleted'
    | 'unchanged'
    | 'invalid-path'
    | 'already-version'
    | 'kept'
    | 'kept-missing-object'
    | 'protected-current-head'
    | 'protected-by-version'
    | 'deleted'
    | 'already-deleted'
  keptBecause?: VersionKeepReason
}

type PreviousOutcome = Pick<CheckpointOutcome, 'previous' | 'keptBecause'>

/** Keep the previous object as a version, or delete it after re-checking against fresh state. */
async function settlePrevious(boardId: string, before: AdminSceneHead, after: AdminSceneHead): Promise<PreviousOutcome> {
  if (before.objectPath === after.objectPath) return { previous: 'unchanged' }
  if (!isSceneObjectPathFor(boardId, before.objectPath)) return { previous: 'invalid-path' }
  if ((await versionRef(boardId, before.revision).get()).exists) return { previous: 'already-version' }
  const latest = await latestVersion(boardId)
  const keep = decideKeepPrevious({
    beforeReason: before.reason,
    afterReason: after.reason,
    afterUpdatedAtMs: millis(after.updatedAt),
    latestVersionCreatedAtMs: latest ? millis(latest.createdAt) : null,
  })
  if (keep) return { previous: KEPT[await ensureVersion(boardId, before, keep)], keptBecause: keep }
  // Delete path: never trusting the (possibly stale) event.
  const current = readHead((await headRef(boardId).get()).data())
  if (current?.objectPath === before.objectPath) return { previous: 'protected-current-head' }
  if (await versionReferencesObject(boardId, before.objectPath)) return { previous: 'protected-by-version' }
  return { previous: (await deleteObjectIfExists(before.objectPath)) ? 'deleted' : 'already-deleted' }
}

const KEPT: Record<EnsureVersionResult, CheckpointOutcome['previous']> = {
  created: 'kept',
  exists: 'already-version',
  'missing-object': 'kept-missing-object',
}

/** Core of the trigger; exported for tests and for replaying missed events. */
export async function processHeadWrite(
  boardId: string,
  beforeData: DocumentData | undefined,
  afterData: DocumentData | undefined,
): Promise<CheckpointOutcome> {
  const before = readHead(beforeData)
  const after = readHead(afterData)
  const outcome: Partial<CheckpointOutcome> = {}
  // A named write is listed immediately, not only once something replaces it.
  if (after?.reason === 'named' && isSceneObjectPathFor(boardId, after.objectPath))
    outcome.named = await ensureVersion(boardId, after, 'named')
  // A deleted head leaves its objects to the daily sweep (they become unreferenced).
  let previous: PreviousOutcome = { previous: 'head-deleted' }
  if (!before) previous = { previous: 'none' }
  else if (after) previous = await settlePrevious(boardId, before, after)
  return { ...outcome, ...previous }
}

export const checkpointSceneHead = onDocumentWritten(
  {
    document: 'sceneHeads/{boardId}',
    region: firestoreFunctionRegion,
    timeoutSeconds: 120,
    memory: '1GiB',
    // Safe because processHeadWrite is idempotent; transient Storage/Firestore errors retry.
    retry: true,
  },
  async (event) => {
    const boardId = event.params.boardId
    const outcome = await processHeadWrite(boardId, event.data?.before?.data(), event.data?.after?.data())
    logger.info('v2-checkpoint', { boardId, ...outcome })
    // A head created by a client (Make a copy, an owner's first save) binds the board: make sure
    // Storage access exists for it (storage-access.ts). Later head writes do not change access.
    if (!event.data?.before?.exists && event.data?.after?.exists) await refreshStorageAccess(boardId)
  },
)
