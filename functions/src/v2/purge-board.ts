/**
 * Purge of one deleted board, and of one deleted project with its boards (purge-deleted.ts has the
 * module overview and the run). Each purge re-reads the authoritative documents, deletes the
 * content, and only then writes the tombstone, after re-checking liveness in the same transaction.
 */
import { logger } from 'firebase-functions'
import { getDatabase } from 'firebase-admin/database'
import { getFirestore, type DocumentSnapshot, type Transaction } from 'firebase-admin/firestore'
import { mirrorCurrentPolicy, syncPolicyView } from '../sharing/policy.js'
import { compareCodeUnits, sceneHeadPath } from './format.js'
import { inBatches } from './iterate.js'
import {
  evaluateBoardDeletion,
  evaluateProjectDeletion,
  PURGE_GRACE_MS,
  resolveBinding,
  type BoardBinding,
  type BoardDeletion,
  type BoardSources,
  type Doc,
} from './purge-decision.js'
import { STORAGE_ACCESS_COLLECTION } from './storage-access.js'
import { deleteObjectIfExists, listObjectsPage } from './storage-io.js'
import { compactionLeaseRef } from './compact.js'
import { deltasCollection, versionsCollection } from './versions.js'

export type PurgeLimits = {
  /** Storage objects deleted per board per run; the rest is deleted on a later run. */
  maxObjectDeletionsPerBoard: number
}
export const DEFAULT_PURGE_LIMITS: PurgeLimits = { maxObjectDeletionsPerBoard: 2000 }

export type BoardPurgeStatus =
  | 'purged'
  | 'already-purged'
  | 'would-purge'
  | 'partial'
  | 'in-grace'
  | 'live'
  | 'skipped'
  | 'restored-during-purge'
  | 'failed'

export type BoardPurgeResult = {
  boardId: string
  status: BoardPurgeStatus
  reason?: string
  scope?: 'board' | 'project'
  deletedAt?: string
  objectsDeleted: number
  versionsDeleted: number
  /** Pending delta documents removed with the head. */
  deltasDeleted: number
  notesDeleted: number
  roomRemoved: boolean
}

export type PurgeOptions = {
  nowMs?: number
  graceMs?: number
  /** false: decide only (dry run), write nothing. */
  apply?: boolean
  limits?: PurgeLimits
  /** The project that listed the board (project purge). */
  hint?: BoardBinding
}

export type ProjectPurgeResult = {
  projectId: string
  status: 'purged' | 'already-purged' | 'would-purge' | 'pending' | 'in-grace' | 'live' | 'skipped'
  reason?: string
  boards: BoardPurgeResult[]
}

const iso = (ms: number) => new Date(ms).toISOString()
const cutoffOf = (options: PurgeOptions, nowMs: number) => nowMs - (options.graceMs ?? PURGE_GRACE_MS)
const emptyBoardResult = (boardId: string, status: BoardPurgeStatus = 'skipped'): BoardPurgeResult => ({
  boardId,
  status,
  objectsDeleted: 0,
  versionsDeleted: 0,
  deltasDeleted: 0,
  notesDeleted: 0,
  roomRemoved: false,
})

async function readBoardSources(boardId: string, hint: BoardBinding | undefined, tx?: Transaction): Promise<BoardSources> {
  const db = getFirestore()
  const get = (path: string): Promise<DocumentSnapshot> => (tx ? tx.get(db.doc(path)) : db.doc(path).get())
  const [share, head] = await Promise.all([get(`boardShares/${boardId}`), get(sceneHeadPath(boardId))])
  const sources: BoardSources = { boardId, share: share.data(), head: head.data(), hint, projectMeta: undefined, boardMeta: undefined, projectShare: undefined }
  const binding = resolveBinding(sources)
  if ('reason' in binding) return sources
  const [projectMeta, boardMeta, projectShare] = await Promise.all([
    get(`users/${binding.ownerId}/projects/${binding.projectId}`),
    get(`users/${binding.ownerId}/projects/${binding.projectId}/boards/${boardId}`),
    get(`projectShares/${binding.projectId}`),
  ])
  return { ...sources, projectMeta: projectMeta.data(), boardMeta: boardMeta.data(), projectShare: projectShare.data() }
}

/** Minimal policy tombstone: binding and deletion only, no emails, names or scene. */
function boardTombstone(boardId: string, binding: BoardBinding, current: Doc, deletedAt: string, nowMs: number) {
  return {
    boardId,
    ownerId: binding.ownerId,
    projectId: binding.projectId,
    generalAccess: 'restricted',
    generalRole: 'viewer',
    invitedEmails: [],
    collaborators: {},
    inheritProjectAccess: false,
    accessRevision: Number(current?.accessRevision ?? 0) + 1,
    pending: false,
    deletedAt,
    purgedAt: iso(nowMs),
  }
}

/** Deletes up to `max` objects under `prefix` (re-listing from the start after each page). */
async function deletePrefix(prefix: string, max: number): Promise<{ deleted: number; truncated: boolean }> {
  let attempts = 0
  let deleted = 0
  for (;;) {
    const page = await listObjectsPage(prefix, Math.min(500, Math.max(1, max - attempts)))
    if (!page.objects.length) return { deleted, truncated: false }
    if (attempts >= max) return { deleted, truncated: true }
    await inBatches(page.objects.slice(0, max - attempts), 25, async (object) => {
      if (await deleteObjectIfExists(object.path)) deleted++
      attempts++
    })
  }
}

/** Result fields of a board that is not eligible (keys exactly as reported before the split). */
function notEligible(decision: Exclude<BoardDeletion, { state: 'eligible' }>): Pick<BoardPurgeResult, 'status' | 'reason' | 'deletedAt'> {
  if (decision.state === 'purged') return { status: 'already-purged' }
  if (decision.state === 'in-grace') return { status: 'in-grace', deletedAt: iso(decision.deletedAtMs) }
  return { status: decision.state, reason: decision.reason }
}

/** Steps 1–4: room, head and versions, notes, Storage objects (bounded). Returns whether Storage was cut short. */
async function deleteBoardContent(boardId: string, result: BoardPurgeResult, limits: PurgeLimits): Promise<boolean> {
  const db = getFirestore()
  // 1. Live collaboration records (nobody can join a deleted board).
  const room = getDatabase().ref(`rooms/${boardId}`)
  result.roomRemoved = (await room.get()).exists()
  await room.remove()
  // 2. Head, versions and pending deltas (recursiveDelete removes both subcollections). The head goes
  // first so the daily cleanup stops walking the board; a compaction racing this finds no head and
  // aborts, and new deltas are denied once the head is gone (the rule reads it).
  result.versionsDeleted = (await versionsCollection(boardId).select().get()).size
  result.deltasDeleted = (await deltasCollection(boardId).count().get()).data().count
  await db.recursiveDelete(db.doc(sceneHeadPath(boardId)))
  await compactionLeaseRef(boardId).delete()
  // 3. Speaker notes, receipts and version notes.
  result.notesDeleted = (await db.collection(`slideNotes/${boardId}/notes`).select().get()).size
  await db.recursiveDelete(db.doc(`slideNotes/${boardId}`))
  // 4. Scene objects and image files (bounded per run).
  const storage = await deletePrefix(`boards/${boardId}/`, limits.maxObjectDeletionsPerBoard)
  result.objectsDeleted = storage.deleted
  return storage.truncated
}

/** Step 5: the tombstone, after re-checking liveness in the same transaction. False: restored meanwhile. */
function writeBoardTombstone(boardId: string, hint: BoardBinding, cutoffMs: number, nowMs: number): Promise<boolean> {
  const db = getFirestore()
  return db.runTransaction(async (tx) => {
    const sources = await readBoardSources(boardId, hint, tx)
    const again = evaluateBoardDeletion(sources, cutoffMs)
    if (again.state !== 'eligible') return again.state === 'purged'
    const shareDeletedAt = sources.share?.deletedAt
    const deletedAt = typeof shareDeletedAt === 'string' && shareDeletedAt ? shareDeletedAt : iso(again.deletedAtMs)
    tx.set(db.doc(`boardShares/${boardId}`), boardTombstone(boardId, again.binding, sources.share, deletedAt, nowMs))
    return true
  })
}

/**
 * Step 6: derived access records. Each one missing means "denied" (storage.rules, firestore.rules,
 * database.rules.json). The deployed triggers on the tombstone write may re-derive denied-only
 * copies (no emails, not live), which has the same effect.
 */
async function deleteDerivedAccess(boardId: string): Promise<void> {
  const db = getFirestore()
  await db.doc(`${STORAGE_ACCESS_COLLECTION}/${boardId}`).delete()
  await db.recursiveDelete(db.doc(`boardShareViews/${boardId}`))
  await getDatabase().ref(`boardAccess/${boardId}`).remove()
}

/**
 * Purges one board if, right now, it is deleted and past the grace period. Idempotent; a board cut
 * short by the Storage limit returns `partial` and is finished by a later call.
 */
export async function purgeBoard(boardId: string, options: PurgeOptions = {}): Promise<BoardPurgeResult> {
  const nowMs = options.nowMs ?? Date.now()
  const cutoffMs = cutoffOf(options, nowMs)
  const result = emptyBoardResult(boardId)
  const decision = evaluateBoardDeletion(await readBoardSources(boardId, options.hint), cutoffMs)
  if (decision.state !== 'eligible') return { ...result, ...notEligible(decision) }
  result.scope = decision.scope
  result.deletedAt = iso(decision.deletedAtMs)
  if (options.apply === false) return { ...result, status: 'would-purge' }
  if (await deleteBoardContent(boardId, result, options.limits ?? DEFAULT_PURGE_LIMITS)) return { ...result, status: 'partial' }
  if (!(await writeBoardTombstone(boardId, options.hint ?? decision.binding, cutoffMs, nowMs)))
    return { ...result, status: 'restored-during-purge' }
  await deleteDerivedAccess(boardId)
  return { ...result, status: 'purged' }
}

/** purgeBoard that reports an error as a `failed` result (the run logs it and moves on). */
export async function purgeBoardSafely(boardId: string, options: PurgeOptions): Promise<BoardPurgeResult> {
  try {
    return await purgeBoard(boardId, options)
  } catch (error) {
    logger.error('v2-purge-board-failed', { boardId, error: String(error) })
    return { ...emptyBoardResult(boardId, 'failed'), reason: String(error) }
  }
}

/** Ids of the owner's boards in the project: private metadata plus policies naming the project. */
async function projectBoardIds(ownerId: string, projectId: string): Promise<string[]> {
  const db = getFirestore()
  const [boards, shares] = await Promise.all([
    db.collection(`users/${ownerId}/projects/${projectId}/boards`).select().get(),
    db.collection('boardShares').where('projectId', '==', projectId).select('ownerId').get(),
  ])
  const ids = new Set(boards.docs.map((doc) => doc.id))
  for (const doc of shares.docs) if (doc.get('ownerId') === ownerId) ids.add(doc.id)
  return [...ids].sort(compareCodeUnits)
}

type ProjectPurgeOptions = PurgeOptions & { deadline?: () => boolean; onBoard?: (result: BoardPurgeResult) => void }

/** A board that belongs elsewhere is not this project's content; anything else unfinished keeps the project pending. */
const boardDone = (board: BoardPurgeResult) =>
  ['purged', 'already-purged', 'would-purge'].includes(board.status) || board.reason === 'not-in-project'

/** Purges the project's boards into `boards`. False when one is unfinished or the deadline stopped the loop. */
async function purgeProjectBoards(
  binding: BoardBinding,
  options: ProjectPurgeOptions,
  boards: BoardPurgeResult[],
): Promise<boolean> {
  let complete = true
  for (const boardId of await projectBoardIds(binding.ownerId, binding.projectId)) {
    if (options.deadline?.()) return false
    const board = await purgeBoardSafely(boardId, { ...options, hint: binding })
    boards.push(board)
    options.onBoard?.(board)
    if (!boardDone(board)) complete = false
  }
  return complete
}

/** The project tombstone, after re-checking liveness in the same transaction. False: restored meanwhile. */
function writeProjectTombstone(projectId: string, ownerId: string, cutoffMs: number, nowMs: number): Promise<boolean> {
  const db = getFirestore()
  const shareRef = db.doc(`projectShares/${projectId}`)
  return db.runTransaction(async (tx) => {
    const current = (await tx.get(shareRef)).data()
    const currentMeta = (await tx.get(db.doc(`users/${ownerId}/projects/${projectId}`))).data()
    const again = evaluateProjectDeletion(projectId, current, currentMeta, cutoffMs)
    if (again.state !== 'eligible') return again.state === 'purged'
    tx.set(shareRef, {
      projectId,
      ownerId,
      generalAccess: 'restricted',
      generalRole: 'viewer',
      invitedEmails: [],
      collaborators: {},
      accessRevision: Number(current?.accessRevision ?? 0) + 1,
      pending: false,
      deletedAt: String(current!.deletedAt),
      purgedAt: iso(nowMs),
    })
    return true
  })
}

/**
 * Purges every board of a deleted project (each board re-checked on its own), then reduces the
 * project policy to a tombstone. `deadline` stops starting new boards; the project then stays
 * `pending` and continues on the next run.
 */
export async function purgeProject(projectId: string, options: ProjectPurgeOptions = {}): Promise<ProjectPurgeResult> {
  const db = getFirestore()
  const nowMs = options.nowMs ?? Date.now()
  const cutoffMs = cutoffOf(options, nowMs)
  const share = (await db.doc(`projectShares/${projectId}`).get()).data()
  const ownerId = typeof share?.ownerId === 'string' ? share.ownerId : ''
  const meta = ownerId ? (await db.doc(`users/${ownerId}/projects/${projectId}`).get()).data() : undefined
  const decision = evaluateProjectDeletion(projectId, share, meta, cutoffMs)
  const result: ProjectPurgeResult = { projectId, status: 'skipped', boards: [] }
  if (decision.state === 'purged') return { ...result, status: 'already-purged' }
  if (decision.state !== 'eligible') return { ...result, status: decision.state, reason: decision.reason }

  const complete = await purgeProjectBoards({ ownerId, projectId }, options, result.boards)
  if (options.apply === false) return { ...result, status: complete ? 'would-purge' : 'pending' }
  if (!complete) return { ...result, status: 'pending' }
  if (!(await writeProjectTombstone(projectId, ownerId, cutoffMs, nowMs)))
    return { ...result, status: 'live', reason: 'restored-during-purge' }
  // Rewrite (never delete) the project view and RTDB mirror from the tombstone: member records go,
  // and the mirror stays "blocked" (a missing projectAccess would count as not blocked).
  await syncPolicyView('project', projectId)
  await mirrorCurrentPolicy('project', projectId)
  return { ...result, status: 'purged' }
}
