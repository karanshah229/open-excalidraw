/**
 * Delta compaction (docs/rework/delta-saves-design.md §2.3, §4.2): fold the pending deltas of a
 * board into a new base object and move the head to it.
 *
 * Safety properties:
 * - One compactor per board at a time (server-only lease `compaction/{boardId}`, COMPACTION_LEASE_MS).
 *   The lease only saves work: the head compare-and-swap below is what keeps data safe when two
 *   compactors overlap (an expired lease, a slow run).
 * - The head moves only if its revision is still the one the fold was built on. On a lost race the
 *   compactor deletes its own upload and no delta.
 * - After the commit it deletes exactly the delta ids it read. Deltas created meanwhile stay and
 *   apply on top of the new base; a crash before the deletes leaves deltas that the next compaction
 *   folds again (LWW makes that a no-op).
 * - A delta that cannot be decoded fails the run closed: nothing is written or deleted.
 */
import { randomUUID } from 'node:crypto'
import { logger } from 'firebase-functions'
import { AggregateField, FieldValue, getFirestore, Timestamp } from 'firebase-admin/firestore'
import {
  decodeDeltaBody,
  encodeSceneObject,
  foldedDeltaDigest,
  SCENE_CONTENT_TYPE,
  sceneObjectPath,
  sha256Hex,
} from './format.js'
import { foldDeltas, type FoldableDelta } from './merge.js'
import { createObject, deleteObjectIfExists, loadSceneObject } from './storage-io.js'
import { deltasCollection, headRef, millis, readHead, type AdminSceneHead } from './versions.js'

/** Fold once this many deltas are pending. */
export const COMPACT_PENDING_DELTAS = 64
/** Fold once the pending bodies (their `sizeBytes`) add up to this much. */
export const COMPACT_PENDING_BYTES = 1024 * 1024
/** Fold once the oldest pending delta is this old (keeps the 5-minute version cadence). */
export const COMPACT_OLDEST_AGE_MS = 5 * 60 * 1000
/** How long a compactor holds the board's lease. */
export const COMPACTION_LEASE_MS = 60 * 1000
/** Deltas folded per run, oldest first; the rest wait for the next run (bounds memory and deletes). */
export const COMPACT_MAX_DELTAS_PER_RUN = 500
/** Server-only lease documents (firestore.rules denies clients). */
export const COMPACTION_LEASES_COLLECTION = 'compaction'
/** Firestore allows 500 writes per batch. */
const DELETE_BATCH_SIZE = 500

export const compactionLeaseRef = (boardId: string) => getFirestore().doc(`${COMPACTION_LEASES_COLLECTION}/${boardId}`)

export type CompactionOutcome =
  | { state: 'below-threshold'; pending: number }
  | { state: 'empty' }
  | { state: 'lease-held' }
  | { state: 'no-head' }
  | { state: 'lost'; revision: number }
  | { state: 'committed'; revision: number; folded: number }

export type CompactionOptions = {
  /** Clock for tombstone pruning and the age threshold (tests). */
  nowMs?: number
  /** Skip the thresholds: fold whatever is pending (the daily backstop). */
  force?: boolean
  /** Test seams around the head commit (fault injection). */
  hooks?: {
    beforeCommit?: () => Promise<void>
    afterCommit?: () => Promise<void>
  }
}

/** Whether the pending deltas reach a threshold. Two cheap queries; no delta body is read. */
export async function compactionDue(boardId: string, nowMs: number): Promise<{ due: boolean; pending: number }> {
  const deltas = deltasCollection(boardId)
  const totals = await deltas.aggregate({ pending: AggregateField.count(), bytes: AggregateField.sum('sizeBytes') }).get()
  const pending = totals.data().pending
  if (pending === 0) return { due: false, pending }
  if (pending >= COMPACT_PENDING_DELTAS || (totals.data().bytes ?? 0) >= COMPACT_PENDING_BYTES) return { due: true, pending }
  const oldest = await deltas.orderBy('createdAt').limit(1).select('createdAt').get()
  const createdAtMs = oldest.empty ? Number.NaN : millis(oldest.docs[0].get('createdAt'))
  return { due: Number.isFinite(createdAtMs) && nowMs - createdAtMs >= COMPACT_OLDEST_AGE_MS, pending }
}

/** Takes the lease unless another compactor holds an unexpired one. Real clock: leases are about now. */
async function takeLease(boardId: string, holder: string): Promise<boolean> {
  const ref = compactionLeaseRef(boardId)
  return getFirestore().runTransaction(async (tx) => {
    const current = await tx.get(ref)
    if (current.exists && millis(current.get('expiresAt')) > Date.now()) return false
    tx.set(ref, { holder, expiresAt: Timestamp.fromMillis(Date.now() + COMPACTION_LEASE_MS) })
    return true
  })
}

/** Releases the lease only if it is still ours (an expired one may have been taken over). */
async function releaseLease(boardId: string, holder: string): Promise<void> {
  const ref = compactionLeaseRef(boardId)
  await getFirestore().runTransaction(async (tx) => {
    if ((await tx.get(ref)).get('holder') === holder) tx.delete(ref)
  })
}

type ReadDelta = FoldableDelta & { createdBy: unknown; createdAt: unknown }

/** The oldest pending deltas, decoded. Throws (fails closed) on one that cannot be decoded. */
async function readPendingDeltas(boardId: string): Promise<ReadDelta[]> {
  const snapshot = await deltasCollection(boardId).orderBy('createdAt').limit(COMPACT_MAX_DELTAS_PER_RUN).get()
  return snapshot.docs.map((doc) => {
    const body = doc.get('body') as unknown
    if (!(body instanceof Uint8Array)) throw new Error(`Delta ${doc.id} of ${boardId} has no byte body.`)
    try {
      const createdAt: unknown = doc.get('createdAt')
      return { id: doc.id, createdAtMs: millis(createdAt), body: decodeDeltaBody(body), createdBy: doc.get('createdBy'), createdAt }
    } catch (error) {
      throw new Error(`Delta ${doc.id} of ${boardId} cannot be decoded: ${String(error)}`, { cause: error })
    }
  })
}

type Upload = { path: string; sha256: string; sizeBytes: number; elementCount: number }

/** Folds and uploads the new base (create-only, the metadata clients put on their uploads). */
async function uploadFolded(boardId: string, head: AdminSceneHead, deltas: ReadDelta[], nowMs: number): Promise<Upload> {
  const base = await loadSceneObject(head.objectPath)
  // The head's own object must exist; folding onto nothing would drop the base content.
  if (!base) throw new Error(`Head object of ${boardId} is missing; compaction skipped.`)
  const scene = foldDeltas(base.scene, deltas, nowMs)
  const bytes = encodeSceneObject(scene)
  const path = sceneObjectPath(boardId, head.revision + 1, randomUUID())
  // No uploaderUid: no client may delete a compacted base (storage.rules).
  await createObject(path, bytes, SCENE_CONTENT_TYPE, {
    ownerId: head.ownerId,
    projectId: head.projectId ?? '',
    compactedFrom: String(head.revision),
  })
  return { path, sha256: sha256Hex(bytes), sizeBytes: bytes.byteLength, elementCount: scene.elements.length }
}

/** CAS on the revision the fold was built on. False: the head moved (or is gone) meanwhile. */
function commitHead(boardId: string, head: AdminSceneHead, upload: Upload, deltas: ReadDelta[]): Promise<boolean> {
  const newest = deltas[deltas.length - 1]
  const ref = headRef(boardId)
  return getFirestore().runTransaction(async (tx) => {
    const current = readHead((await tx.get(ref)).data())
    if (!current || current.revision !== head.revision || current.objectPath !== head.objectPath) return false
    tx.update(ref, {
      revision: head.revision + 1,
      objectPath: upload.path,
      sha256: upload.sha256,
      sizeBytes: upload.sizeBytes,
      elementCount: upload.elementCount,
      updatedAt: FieldValue.serverTimestamp(),
      // History shows the author of the newest folded edit, not a system account.
      updatedBy: typeof newest.createdBy === 'string' ? newest.createdBy : head.updatedBy,
      reason: 'compact',
      label: null,
      foldedCount: deltas.length,
      foldedThrough: newest.createdAt ?? null,
      // Which deltas exactly: a tab that holds them builds this base itself instead of downloading it.
      foldedDigest: foldedDeltaDigest(deltas.map((delta) => delta.id)),
    })
    return true
  })
}

async function deleteDeltas(boardId: string, ids: string[]): Promise<void> {
  const deltas = deltasCollection(boardId)
  for (let index = 0; index < ids.length; index += DELETE_BATCH_SIZE) {
    const batch = getFirestore().batch()
    for (const id of ids.slice(index, index + DELETE_BATCH_SIZE)) batch.delete(deltas.doc(id))
    await batch.commit()
  }
}

/** Read, fold, upload, commit, delete. Called with the lease held. */
async function foldUnderLease(boardId: string, nowMs: number, options: CompactionOptions): Promise<CompactionOutcome> {
  const head = readHead((await headRef(boardId).get()).data())
  if (!head) return { state: 'no-head' }
  const deltas = await readPendingDeltas(boardId)
  if (!deltas.length) return { state: 'empty' }
  const upload = await uploadFolded(boardId, head, deltas, nowMs)
  await options.hooks?.beforeCommit?.()
  // An error from the commit itself may hide a successful commit, so the upload is kept then
  // (referenced if it did commit; the daily orphan sweep removes it if not).
  if (!(await commitHead(boardId, head, upload, deltas))) {
    await deleteObjectIfExists(upload.path)
    return { state: 'lost', revision: head.revision }
  }
  await options.hooks?.afterCommit?.()
  await deleteDeltas(boardId, deltas.map((delta) => delta.id))
  return { state: 'committed', revision: head.revision + 1, folded: deltas.length }
}

/** Compacts `boardId` if a threshold is reached (or `force`), under the board's lease. */
export async function compactBoard(boardId: string, options: CompactionOptions = {}): Promise<CompactionOutcome> {
  const nowMs = options.nowMs ?? Date.now()
  if (options.force) {
    // The daily backstop visits every board: no lease write for the many without deltas.
    if ((await deltasCollection(boardId).limit(1).select().get()).empty) return { state: 'empty' }
  } else {
    const { due, pending } = await compactionDue(boardId, nowMs)
    if (!due) return pending === 0 ? { state: 'empty' } : { state: 'below-threshold', pending }
  }
  const holder = randomUUID()
  if (!(await takeLease(boardId, holder))) return { state: 'lease-held' }
  try {
    return await foldUnderLease(boardId, nowMs, options)
  } finally {
    await releaseLease(boardId, holder).catch((error) =>
      logger.warn('v2-compaction-lease-release-failed', { boardId, error: String(error) }),
    )
  }
}
