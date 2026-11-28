/**
 * Purge of deleted boards and projects (security finding F3, docs/rework/dev-security-2026-11-27.md).
 *
 * Deleting a board (manageBoardAccess `delete`) or a project (manageProject `delete`) is a soft
 * delete: access is revoked at once, the content stays. After a grace period of PURGE_GRACE_DAYS
 * (30 days, the version retention) this module deletes the content:
 * - Storage `boards/{id}/` (scene objects and image files);
 * - `sceneHeads/{id}` with its versions, `slideNotes/{id}` with notes, receipts and version notes;
 * - RTDB `rooms/{id}` and the `boardAccess/{id}` mirror, `storageAccess/{id}`,
 *   `boardShareViews/{id}` with its member records.
 *
 * What stays (tombstones):
 * - `boardShares/{id}`, reduced to the binding (owner, project), `deletedAt` and `purgedAt`, with
 *   no emails, names or legacy scene. It keeps the id bound to its owner: while it exists the rules
 *   refuse a head, Storage access and a policy for the id to anyone else (`v2Access`,
 *   publishBoardPolicy), so a purged id can never be re-bound and refilled. `purgedAt` also makes
 *   every later run skip the board.
 * - `projectShares/{id}`, reduced the same way. It keeps the project id claimed (finding F1:
 *   project-id squatting) and keeps `projectAccess/{id}` blocked; the RTDB rules treat a missing
 *   project mirror as "not blocked", so that mirror is rewritten from the tombstone, never deleted.
 * - The owner's private `users/{o}/projects/{p}` and `.../boards/{b}` documents. Clients may not
 *   delete them and may not update a deleted one, which is what stops the owner's other devices
 *   from re-creating the board; they hold only names and timestamps.
 *
 * Liveness is decided at purge time from the authoritative documents, and all deletion markers
 * present must agree, so a partial operator restore (B73: clearing `deletedAt` on the project, or
 * `active: true` on the board) already keeps the content:
 * - board deleted: private board metadata `active === false` AND its `boardShares` policy (bound to
 *   the same owner and project) has `deletedAt`; the policy's `deletedAt` is the deletion time;
 * - project deleted: private project metadata `deletedAt` AND the owner's own `projectShares`
 *   policy (if any) has `deletedAt`; the later of the two is the deletion time.
 * There is no restore path in the product (the rules and mutatePolicy refuse to undo a deletion);
 * an operator restores by clearing those markers before the grace period ends. The re-check runs
 * again inside the transaction that writes the tombstone.
 *
 * Work is bounded (time budget, board cap, Storage deletions per board per run) and idempotent: a
 * board is marked purged only after everything is gone, so an interrupted purge continues on the
 * next run. The head goes early, which also removes the board from the daily cleanup walk
 * (cleanup-scheduled.ts walks sceneHeads).
 */
import { logger } from 'firebase-functions'
import { getDatabase } from 'firebase-admin/database'
import { getFirestore, type DocumentData, type DocumentSnapshot, type Transaction } from 'firebase-admin/firestore'
import { mirrorCurrentPolicy, syncPolicyView } from '../project-access.js'
import { DAY_MS, isBoardId, sceneHeadPath, VERSION_TTL_DAYS } from './format.js'
import { STORAGE_ACCESS_COLLECTION } from './storage-access.js'
import { deleteObjectIfExists, listObjectsPage } from './storage-io.js'
import { versionsCollection } from './versions.js'

/** Grace period between a soft delete and the purge: the version retention, so an operator can still restore. */
export const PURGE_GRACE_DAYS = VERSION_TTL_DAYS
export const PURGE_GRACE_MS = PURGE_GRACE_DAYS * DAY_MS
/** The scheduled run's last summary (for operators; nothing depends on it). */
export const PURGE_STATUS_DOC = 'system/v2DeletedPurge'

type Doc = DocumentData | undefined
export type BoardBinding = { ownerId: string; projectId: string }

export type PurgeLimits = {
  /** Storage objects deleted per board per run; the rest is deleted on a later run. */
  maxObjectDeletionsPerBoard: number
}
export const DEFAULT_PURGE_LIMITS: PurgeLimits = { maxObjectDeletionsPerBoard: 2000 }

/** Millis of an ISO string, Firestore Timestamp, Date or number; null when absent or unparseable. */
export function deletionTimeMs(value: unknown): number | null {
  if (value == null || value === '') return null
  if (typeof value === 'string') {
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? ms : null
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null
  const toMillis = (value as { toMillis?: () => number }).toMillis
  if (typeof toMillis === 'function') {
    const ms = toMillis.call(value)
    return Number.isFinite(ms) ? ms : null
  }
  return null
}

export type BoardSources = {
  boardId: string
  share: Doc
  head: Doc
  /** Binding of the enumeration that found the board (its project), used only without share and head. */
  hint?: BoardBinding
  projectMeta: Doc
  boardMeta: Doc
  projectShare: Doc
}

export type BoardDeletion =
  | { state: 'eligible'; binding: BoardBinding; scope: 'board' | 'project'; deletedAtMs: number }
  | { state: 'purged'; binding: BoardBinding }
  | { state: 'in-grace'; binding: BoardBinding; deletedAtMs: number }
  | { state: 'live' | 'skipped'; reason: string; binding?: BoardBinding }

const bindingOf = (data: Doc): { ownerId: string; projectId: string | null } | null =>
  data && typeof data.ownerId === 'string' && data.ownerId
    ? { ownerId: data.ownerId, projectId: typeof data.projectId === 'string' && data.projectId ? data.projectId : null }
    : null

/** The binding every source agrees on, or why there is none. */
export function resolveBinding(sources: Pick<BoardSources, 'share' | 'head' | 'hint'>): BoardBinding | { reason: string } {
  const share = bindingOf(sources.share)
  const head = bindingOf(sources.head)
  if (share && head && (share.ownerId !== head.ownerId || share.projectId !== head.projectId))
    return { reason: 'binding-mismatch' }
  const binding = share ?? head ?? sources.hint ?? null
  if (!binding) return { reason: 'no-binding' }
  if (!binding.projectId) return { reason: 'no-project' }
  if (sources.hint && (sources.hint.ownerId !== binding.ownerId || sources.hint.projectId !== binding.projectId))
    return { reason: 'not-in-project' }
  return { ownerId: binding.ownerId, projectId: binding.projectId }
}

/**
 * Pure liveness decision (unit-tested through the emulator suite). `cutoffMs` is now minus the
 * grace period: a deletion at or before it may be purged.
 */
export function evaluateBoardDeletion(sources: BoardSources, cutoffMs: number): BoardDeletion {
  if (!isBoardId(sources.boardId)) return { state: 'skipped', reason: 'invalid-board-id' }
  const resolved = resolveBinding(sources)
  if ('reason' in resolved) return { state: 'skipped', reason: resolved.reason }
  const binding = resolved
  const { share, projectMeta, boardMeta, projectShare } = sources
  if (share?.purgedAt) return { state: 'purged', binding }
  if (!projectMeta || !boardMeta) return { state: 'skipped', reason: 'metadata-missing', binding }
  if (projectMeta.ownerId != null && projectMeta.ownerId !== binding.ownerId)
    return { state: 'skipped', reason: 'owner-mismatch', binding }

  const boardDeleted = boardMeta.active === false && Boolean(share?.deletedAt)
  const boardSince = boardDeleted ? deletionTimeMs(share!.deletedAt) : null
  // Only the owner's own project policy counts (project ids are client-chosen).
  const ownProjectShare = projectShare?.ownerId === binding.ownerId ? projectShare : undefined
  const projectDeleted = Boolean(projectMeta.deletedAt) && (!ownProjectShare || Boolean(ownProjectShare.deletedAt))
  const projectTimes = projectDeleted
    ? [deletionTimeMs(projectMeta.deletedAt), ...(ownProjectShare ? [deletionTimeMs(ownProjectShare.deletedAt)] : [])]
    : []
  const projectSince = projectTimes.length && projectTimes.every((ms) => ms !== null) ? Math.max(...(projectTimes as number[])) : null

  if (!boardDeleted && !projectDeleted)
    // One board marker without the other (an interrupted delete or a partial restore) counts as live.
    return { state: 'live', reason: boardMeta.active === false || share?.deletedAt ? 'partially-deleted' : 'not-deleted', binding }
  const candidates: { scope: 'board' | 'project'; ms: number }[] = []
  if (boardSince !== null) candidates.push({ scope: 'board', ms: boardSince })
  if (projectSince !== null) candidates.push({ scope: 'project', ms: projectSince })
  if (!candidates.length) return { state: 'skipped', reason: 'unknown-deletion-time', binding }
  const earliest = candidates.sort((a, b) => a.ms - b.ms)[0]
  if (earliest.ms > cutoffMs) return { state: 'in-grace', binding, deletedAtMs: earliest.ms }
  return { state: 'eligible', binding, scope: earliest.scope, deletedAtMs: earliest.ms }
}

async function readBoardSources(boardId: string, hint: BoardBinding | undefined, tx?: Transaction): Promise<BoardSources> {
  const db = getFirestore()
  const get = (path: string): Promise<DocumentSnapshot> => (tx ? tx.get(db.doc(path)) : db.doc(path).get())
  const [share, head] = await Promise.all([get(`boardShares/${boardId}`), get(sceneHeadPath(boardId))])
  const sources: BoardSources = { boardId, share: share.data(), head: head.data(), hint, projectMeta: undefined, boardMeta: undefined, projectShare: undefined }
  const binding = resolveBinding(sources)
  if (!('reason' in binding)) {
    const [projectMeta, boardMeta, projectShare] = await Promise.all([
      get(`users/${binding.ownerId}/projects/${binding.projectId}`),
      get(`users/${binding.ownerId}/projects/${binding.projectId}/boards/${boardId}`),
      get(`projectShares/${binding.projectId}`),
    ])
    sources.projectMeta = projectMeta.data()
    sources.boardMeta = boardMeta.data()
    sources.projectShare = projectShare.data()
  }
  return sources
}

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

const iso = (ms: number) => new Date(ms).toISOString()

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
    const batch = page.objects.slice(0, max - attempts)
    for (let index = 0; index < batch.length; index += 25) {
      const results = await Promise.all(batch.slice(index, index + 25).map((object) => deleteObjectIfExists(object.path)))
      attempts += results.length
      deleted += results.filter(Boolean).length
    }
  }
}

/**
 * Purges one board if, right now, it is deleted and past the grace period. Idempotent; a board cut
 * short by the Storage limit returns `partial` and is finished by a later call.
 */
export async function purgeBoard(boardId: string, options: PurgeOptions = {}): Promise<BoardPurgeResult> {
  const nowMs = options.nowMs ?? Date.now()
  const cutoffMs = nowMs - (options.graceMs ?? PURGE_GRACE_MS)
  const limits = options.limits ?? DEFAULT_PURGE_LIMITS
  const result: BoardPurgeResult = { boardId, status: 'skipped', objectsDeleted: 0, versionsDeleted: 0, notesDeleted: 0, roomRemoved: false }
  const decision = evaluateBoardDeletion(await readBoardSources(boardId, options.hint), cutoffMs)
  if (decision.state === 'purged') return { ...result, status: 'already-purged' }
  if (decision.state === 'in-grace') return { ...result, status: 'in-grace', deletedAt: iso(decision.deletedAtMs) }
  if (decision.state !== 'eligible') return { ...result, status: decision.state, reason: decision.reason }
  result.scope = decision.scope
  result.deletedAt = iso(decision.deletedAtMs)
  if (options.apply === false) return { ...result, status: 'would-purge' }

  const db = getFirestore()
  const rtdb = getDatabase()
  // 1. Live collaboration records (nobody can join a deleted board).
  const room = rtdb.ref(`rooms/${boardId}`)
  result.roomRemoved = (await room.get()).exists()
  await room.remove()
  // 2. Head and versions. The head goes first so the daily cleanup stops walking the board.
  result.versionsDeleted = (await versionsCollection(boardId).select().get()).size
  await db.recursiveDelete(db.doc(sceneHeadPath(boardId)))
  // 3. Speaker notes, receipts and version notes.
  result.notesDeleted = (await db.collection(`slideNotes/${boardId}/notes`).select().get()).size
  await db.recursiveDelete(db.doc(`slideNotes/${boardId}`))
  // 4. Scene objects and image files (bounded per run).
  const storage = await deletePrefix(`boards/${boardId}/`, limits.maxObjectDeletionsPerBoard)
  result.objectsDeleted = storage.deleted
  if (storage.truncated) return { ...result, status: 'partial' }

  // 5. Tombstone, after re-checking liveness in the same transaction.
  const shareRef = db.doc(`boardShares/${boardId}`)
  const written = await db.runTransaction(async (tx) => {
    const sources = await readBoardSources(boardId, options.hint ?? decision.binding, tx)
    const again = evaluateBoardDeletion(sources, cutoffMs)
    if (again.state === 'purged') return true
    if (again.state !== 'eligible') return false
    const deletedAt = typeof sources.share?.deletedAt === 'string' && sources.share.deletedAt ? sources.share.deletedAt : iso(again.deletedAtMs)
    tx.set(shareRef, boardTombstone(boardId, again.binding, sources.share, deletedAt, nowMs))
    return true
  })
  if (!written) return { ...result, status: 'restored-during-purge' }

  // 6. Derived access records: each one missing means "denied" (storage.rules, firestore.rules,
  // database.rules.json). The deployed triggers on the tombstone write may re-derive denied-only
  // copies (no emails, not live), which has the same effect.
  await db.doc(`${STORAGE_ACCESS_COLLECTION}/${boardId}`).delete()
  await db.recursiveDelete(db.doc(`boardShareViews/${boardId}`))
  await rtdb.ref(`boardAccess/${boardId}`).remove()
  return { ...result, status: 'purged' }
}

/** purgeBoard that reports an error as a `failed` result (the run logs it and moves on). */
async function purgeBoardSafely(boardId: string, options: PurgeOptions): Promise<BoardPurgeResult> {
  try {
    return await purgeBoard(boardId, options)
  } catch (error) {
    logger.error('v2-purge-board-failed', { boardId, error: String(error) })
    return { boardId, status: 'failed', reason: String(error), objectsDeleted: 0, versionsDeleted: 0, notesDeleted: 0, roomRemoved: false }
  }
}

export type ProjectPurgeResult = {
  projectId: string
  status: 'purged' | 'already-purged' | 'would-purge' | 'pending' | 'in-grace' | 'live' | 'skipped'
  reason?: string
  boards: BoardPurgeResult[]
}

type ProjectDeletion =
  | { state: 'eligible'; ownerId: string; deletedAtMs: number }
  | { state: 'purged' | 'live' | 'skipped' | 'in-grace'; reason: string; ownerId?: string }

function evaluateProjectDeletion(projectId: string, share: Doc, meta: Doc, cutoffMs: number): ProjectDeletion {
  const ownerId = typeof share?.ownerId === 'string' ? share.ownerId : ''
  if (!ownerId || !/^[\w-]{1,128}$/.test(projectId)) return { state: 'skipped', reason: 'no-owner' }
  if (share?.purgedAt) return { state: 'purged', reason: 'purged', ownerId }
  if (!meta) return { state: 'skipped', reason: 'metadata-missing', ownerId }
  if (!meta.deletedAt || !share?.deletedAt) return { state: 'live', reason: 'not-deleted', ownerId }
  const times = [deletionTimeMs(meta.deletedAt), deletionTimeMs(share.deletedAt)]
  if (times.some((ms) => ms === null)) return { state: 'skipped', reason: 'unknown-deletion-time', ownerId }
  const since = Math.max(...(times as number[]))
  if (since > cutoffMs) return { state: 'in-grace', reason: 'in-grace', ownerId }
  return { state: 'eligible', ownerId, deletedAtMs: since }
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
  return [...ids].sort()
}

/**
 * Purges every board of a deleted project (each board re-checked on its own), then reduces the
 * project policy to a tombstone. `deadline` stops starting new boards; the project then stays
 * `pending` and continues on the next run.
 */
export async function purgeProject(
  projectId: string,
  options: PurgeOptions & { deadline?: () => boolean; onBoard?: (result: BoardPurgeResult) => void } = {},
): Promise<ProjectPurgeResult> {
  const db = getFirestore()
  const nowMs = options.nowMs ?? Date.now()
  const cutoffMs = nowMs - (options.graceMs ?? PURGE_GRACE_MS)
  const shareRef = db.doc(`projectShares/${projectId}`)
  const share = (await shareRef.get()).data()
  const ownerId = typeof share?.ownerId === 'string' ? share.ownerId : ''
  const meta = ownerId ? (await db.doc(`users/${ownerId}/projects/${projectId}`).get()).data() : undefined
  const decision = evaluateProjectDeletion(projectId, share, meta, cutoffMs)
  const result: ProjectPurgeResult = { projectId, status: 'skipped', boards: [] }
  if (decision.state === 'purged') return { ...result, status: 'already-purged' }
  if (decision.state !== 'eligible') return { ...result, status: decision.state, reason: decision.reason }

  let complete = true
  for (const boardId of await projectBoardIds(ownerId, projectId)) {
    if (options.deadline?.()) {
      complete = false
      break
    }
    const board = await purgeBoardSafely(boardId, { ...options, hint: { ownerId, projectId } })
    result.boards.push(board)
    options.onBoard?.(board)
    // A board that belongs elsewhere is not this project's content; anything else unfinished keeps
    // the project pending.
    const done = ['purged', 'already-purged', 'would-purge'].includes(board.status) || board.reason === 'not-in-project'
    if (!done) complete = false
  }
  if (options.apply === false) return { ...result, status: complete ? 'would-purge' : 'pending' }
  if (!complete) return { ...result, status: 'pending' }

  const written = await db.runTransaction(async (tx) => {
    const current = (await tx.get(shareRef)).data()
    const currentMeta = (await tx.get(db.doc(`users/${ownerId}/projects/${projectId}`))).data()
    const again = evaluateProjectDeletion(projectId, current, currentMeta, cutoffMs)
    if (again.state === 'purged') return true
    if (again.state !== 'eligible') return false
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
  if (!written) return { ...result, status: 'live', reason: 'restored-during-purge' }
  // Rewrite (never delete) the project view and RTDB mirror from the tombstone: member records go,
  // and the mirror stays "blocked" (a missing projectAccess would count as not blocked).
  await syncPolicyView('project', projectId)
  await mirrorCurrentPolicy('project', projectId)
  return { ...result, status: 'purged' }
}

export type PurgeRunOptions = Omit<PurgeOptions, 'hint'> & {
  /** Stop starting new boards after this long. */
  timeBudgetMs?: number
  /** Boards (including a project's boards) handled per run. */
  maxBoards?: number
  pageSize?: number
  /** Only these boards / projects (no queries). Operator runs and tests. */
  boardIds?: string[]
  projectIds?: string[]
  /** Test seam: only act on query results this accepts. */
  include?: (kind: 'board' | 'project', id: string) => boolean
  onBoard?: (result: BoardPurgeResult) => void
  onProject?: (result: ProjectPurgeResult) => void
}

export type PurgeRunSummary = {
  apply: boolean
  cutoff: string
  boardsChecked: number
  boards: Partial<Record<BoardPurgeStatus | 'failed', number>>
  projectsChecked: number
  projects: Partial<Record<ProjectPurgeResult['status'] | 'failed', number>>
  objectsDeleted: number
  versionsDeleted: number
  notesDeleted: number
  roomsRemoved: number
  failures: { id: string; error: string }[]
  /** The time budget or board cap ended the run; the rest is handled next time. */
  stoppedEarly: boolean
}

/**
 * One purge run: deleted boards (`boardShares.deletedAt` at or before the cutoff), then deleted
 * projects (`projectShares.deletedAt`), skipping tombstones already purged. A failing board or
 * project is logged and counted; it never stops the run.
 */
export async function runDeletedPurge(options: PurgeRunOptions = {}): Promise<PurgeRunSummary> {
  const db = getFirestore()
  const started = Date.now()
  const nowMs = options.nowMs ?? started
  const graceMs = options.graceMs ?? PURGE_GRACE_MS
  const cutoffMs = nowMs - graceMs
  const apply = options.apply !== false
  const timeBudgetMs = options.timeBudgetMs ?? 7 * 60_000
  const maxBoards = options.maxBoards ?? 500
  const pageSize = options.pageSize ?? 200
  const include = options.include ?? (() => true)
  const summary: PurgeRunSummary = {
    apply,
    cutoff: iso(cutoffMs),
    boardsChecked: 0,
    boards: {},
    projectsChecked: 0,
    projects: {},
    objectsDeleted: 0,
    versionsDeleted: 0,
    notesDeleted: 0,
    roomsRemoved: 0,
    failures: [],
    stoppedEarly: false,
  }
  // Boards that only needed reads (live, in grace, already purged, skipped) do not count towards
  // the cap, so a backlog of those can never starve the purge; the time budget bounds them.
  let boardsWorked = 0
  const deadline = () => {
    const stop = boardsWorked >= maxBoards || Date.now() - started > timeBudgetMs
    if (stop) summary.stoppedEarly = true
    return stop
  }
  const fail = (id: string, error: unknown) => {
    if (summary.failures.length < 50) summary.failures.push({ id, error: String(error) })
  }
  const recordBoard = (board: BoardPurgeResult) => {
    summary.boardsChecked++
    if (['purged', 'partial', 'would-purge', 'restored-during-purge', 'failed'].includes(board.status)) boardsWorked++
    if (board.status === 'failed') fail(board.boardId, board.reason)
    summary.boards[board.status] = (summary.boards[board.status] ?? 0) + 1
    summary.objectsDeleted += board.objectsDeleted
    summary.versionsDeleted += board.versionsDeleted
    summary.notesDeleted += board.notesDeleted
    if (board.roomRemoved) summary.roomsRemoved++
    options.onBoard?.(board)
  }
  const purgeOptions: PurgeOptions = { nowMs, graceMs, apply, limits: options.limits }

  const oneBoard = async (boardId: string) => recordBoard(await purgeBoardSafely(boardId, purgeOptions))
  const oneProject = async (projectId: string) => {
    summary.projectsChecked++
    try {
      const project = await purgeProject(projectId, {
        ...purgeOptions,
        deadline,
        onBoard: recordBoard,
      })
      summary.projects[project.status] = (summary.projects[project.status] ?? 0) + 1
      options.onProject?.(project)
    } catch (error) {
      summary.projects.failed = (summary.projects.failed ?? 0) + 1
      fail(`project:${projectId}`, error)
    }
  }

  if (options.boardIds || options.projectIds) {
    for (const boardId of options.boardIds ?? []) {
      if (deadline()) break
      await oneBoard(boardId)
    }
    for (const projectId of options.projectIds ?? []) {
      if (deadline()) break
      await oneProject(projectId)
    }
    return summary
  }

  // Deletion times are ISO strings (project-access.ts), so a string range finds the old ones.
  const walk = async (collection: 'boardShares' | 'projectShares', visit: (id: string) => Promise<void>) => {
    let last: DocumentSnapshot | null = null
    for (;;) {
      let query = db
        .collection(collection)
        .where('deletedAt', '<=', summary.cutoff)
        .orderBy('deletedAt')
        .select('deletedAt', 'purgedAt')
        .limit(pageSize)
      if (last) query = query.startAfter(last)
      const page = await query.get()
      for (const doc of page.docs) {
        if (doc.get('purgedAt') || !include(collection === 'boardShares' ? 'board' : 'project', doc.id)) continue
        if (deadline()) return false
        await visit(doc.id)
      }
      if (page.size < pageSize) return true
      last = page.docs[page.docs.length - 1]
    }
  }
  if (await walk('boardShares', oneBoard)) await walk('projectShares', oneProject)
  return summary
}
