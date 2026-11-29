/**
 * Purge of deleted boards and projects (security finding F3, docs/rework/dev-security-2026-11-27.md).
 *
 * Deleting a board (manageBoardAccess `delete`) or a project (manageProject `delete`) is a soft
 * delete: access is revoked at once, the content stays. After a grace period of PURGE_GRACE_DAYS
 * (30 days, the version retention) the purge deletes the content (purge-board.ts):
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
 * Liveness is decided at purge time from the authoritative documents (purge-decision.ts). There is
 * no restore path in the product (the rules and mutatePolicy refuse to undo a deletion); an
 * operator restores by clearing the deletion markers before the grace period ends. The re-check
 * runs again inside the transaction that writes the tombstone.
 *
 * Work is bounded (time budget, board cap, Storage deletions per board per run) and idempotent: a
 * board is marked purged only after everything is gone, so an interrupted purge continues on the
 * next run. The head goes early, which also removes the board from the daily cleanup walk
 * (cleanup-scheduled.ts walks sceneHeads).
 *
 * The scheduled run is opt-in per project (purge-scheduled.ts, V2_PURGE_ENABLED); the operator
 * script scripts/v2/purge-deleted.mjs calls runDeletedPurge directly.
 */
import { getFirestore } from 'firebase-admin/firestore'
import { pagedQuery } from './iterate.js'
import {
  purgeBoardSafely,
  purgeProject,
  type BoardPurgeResult,
  type BoardPurgeStatus,
  type ProjectPurgeResult,
  type PurgeOptions,
} from './purge-board.js'
import { PURGE_GRACE_MS } from './purge-decision.js'

export {
  DEFAULT_PURGE_LIMITS,
  purgeBoard,
  purgeProject,
  type BoardPurgeResult,
  type BoardPurgeStatus,
  type ProjectPurgeResult,
  type PurgeLimits,
  type PurgeOptions,
} from './purge-board.js'
export {
  deletionTimeMs,
  evaluateBoardDeletion,
  PURGE_GRACE_DAYS,
  PURGE_GRACE_MS,
  resolveBinding,
  type BoardBinding,
  type BoardDeletion,
  type BoardSources,
} from './purge-decision.js'

/** The scheduled run's last summary (for operators; nothing depends on it). */
export const PURGE_STATUS_DOC = 'system/v2DeletedPurge'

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
  deltasDeleted: number
  notesDeleted: number
  roomsRemoved: number
  failures: { id: string; error: string }[]
  /** The time budget or board cap ended the run; the rest is handled next time. */
  stoppedEarly: boolean
}

/** Board results that did work (writes, or a decision to write) and so count towards the board cap. */
const WORKED: readonly BoardPurgeStatus[] = ['purged', 'partial', 'would-purge', 'restored-during-purge', 'failed']
const count = <K extends string>(counts: Partial<Record<K, number>>, key: K) => {
  counts[key] = (counts[key] ?? 0) + 1
}

/** One run's state: the budget, the summary, and how each board and project is handled. */
class PurgeRun {
  readonly summary: PurgeRunSummary
  private readonly started = Date.now()
  private readonly purgeOptions: PurgeOptions
  private boardsWorked = 0

  constructor(private readonly options: PurgeRunOptions) {
    const nowMs = options.nowMs ?? this.started
    const graceMs = options.graceMs ?? PURGE_GRACE_MS
    const apply = options.apply !== false
    this.purgeOptions = { nowMs, graceMs, apply, limits: options.limits }
    this.summary = {
      apply,
      cutoff: new Date(nowMs - graceMs).toISOString(),
      boardsChecked: 0,
      boards: {},
      projectsChecked: 0,
      projects: {},
      objectsDeleted: 0,
      versionsDeleted: 0,
      deltasDeleted: 0,
      notesDeleted: 0,
      roomsRemoved: 0,
      failures: [],
      stoppedEarly: false,
    }
  }

  /**
   * True once the time budget or the board cap is used up. Boards that only needed reads (live, in
   * grace, already purged, skipped) do not count towards the cap, so a backlog of those can never
   * starve the purge; the time budget bounds them.
   */
  readonly deadline = (): boolean => {
    const stop =
      this.boardsWorked >= (this.options.maxBoards ?? 500) ||
      Date.now() - this.started > (this.options.timeBudgetMs ?? 7 * 60_000)
    if (stop) this.summary.stoppedEarly = true
    return stop
  }

  private fail(id: string, error: unknown) {
    if (this.summary.failures.length < 50) this.summary.failures.push({ id, error: String(error) })
  }

  readonly recordBoard = (board: BoardPurgeResult): void => {
    const summary = this.summary
    summary.boardsChecked++
    if (WORKED.includes(board.status)) this.boardsWorked++
    if (board.status === 'failed') this.fail(board.boardId, board.reason)
    count(summary.boards, board.status)
    summary.objectsDeleted += board.objectsDeleted
    summary.versionsDeleted += board.versionsDeleted
    summary.deltasDeleted += board.deltasDeleted
    summary.notesDeleted += board.notesDeleted
    if (board.roomRemoved) summary.roomsRemoved++
    this.options.onBoard?.(board)
  }

  async board(boardId: string): Promise<void> {
    this.recordBoard(await purgeBoardSafely(boardId, this.purgeOptions))
  }

  async project(projectId: string): Promise<void> {
    this.summary.projectsChecked++
    try {
      const project = await purgeProject(projectId, { ...this.purgeOptions, deadline: this.deadline, onBoard: this.recordBoard })
      count(this.summary.projects, project.status)
      this.options.onProject?.(project)
    } catch (error) {
      count(this.summary.projects, 'failed')
      this.fail(`project:${projectId}`, error)
    }
  }

  /** Explicit ids (operator runs and tests): boards first, then projects, until the deadline. */
  async listed(boardIds: string[], projectIds: string[]): Promise<void> {
    const work = [...boardIds.map((id) => () => this.board(id)), ...projectIds.map((id) => () => this.project(id))]
    for (const step of work) {
      if (this.deadline()) return
      await step()
    }
  }

  /**
   * Deletions at or before the cutoff in one collection, skipping purged tombstones. Deletion times
   * are ISO strings (sharing/), so a string range finds the old ones. False when the deadline hit.
   */
  async walk(kind: 'board' | 'project', visit: (id: string) => Promise<void>): Promise<boolean> {
    const include = this.options.include ?? (() => true)
    const query = getFirestore()
      .collection(`${kind}Shares`)
      .where('deletedAt', '<=', this.summary.cutoff)
      .orderBy('deletedAt')
      .select('deletedAt', 'purgedAt')
    for await (const doc of pagedQuery(query, this.options.pageSize ?? 200)) {
      if (doc.get('purgedAt') || !include(kind, doc.id)) continue
      if (this.deadline()) return false
      await visit(doc.id)
    }
    return true
  }
}

/**
 * One purge run: deleted boards (`boardShares.deletedAt` at or before the cutoff), then deleted
 * projects (`projectShares.deletedAt`), skipping tombstones already purged. A failing board or
 * project is logged and counted; it never stops the run.
 */
export async function runDeletedPurge(options: PurgeRunOptions = {}): Promise<PurgeRunSummary> {
  const run = new PurgeRun(options)
  if (options.boardIds || options.projectIds) await run.listed(options.boardIds ?? [], options.projectIds ?? [])
  else if (await run.walk('board', (id) => run.board(id))) await run.walk('project', (id) => run.project(id))
  return run.summary
}
