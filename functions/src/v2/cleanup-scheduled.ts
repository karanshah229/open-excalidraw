/**
 * Daily v2 retention run. Walks `sceneHeads` in document-id order from a stored cursor, does
 * bounded work per board (cleanup-board.ts) within a time budget, and saves the cursor so the
 * next run continues where this one stopped. A failing board is logged and skipped; it never
 * stops the run (the old history cleanup stopped at the first bad board).
 *
 * Each board's cleanup also compacts deltas left pending (the backstop for lost or failed delta
 * triggers and for boards nobody edits again).
 *
 * Deleted boards keep normal retention during their grace period; the purge (purge-deleted.ts)
 * then deletes the head before anything else, so a purged board is never walked again.
 */
import { logger } from 'firebase-functions'
import { onSchedule } from 'firebase-functions/v2/scheduler'
import { FieldPath, getFirestore, Timestamp } from 'firebase-admin/firestore'
import { cleanupBoard, DEFAULT_BOARD_LIMITS, type BoardCleanupLimits, type BoardCleanupResult } from './cleanup-board.js'
import { SCENE_HEADS_COLLECTION } from './format.js'
import { pagedQuery } from './iterate.js'
import { syncAccessFunctionRegion } from './params.js'

export const CLEANUP_CURSOR_DOC = 'system/v2SceneCleanup'

export type CleanupRunOptions = {
  nowMs?: number
  /** Stop starting new boards after this long. */
  timeBudgetMs?: number
  maxBoards?: number
  pageSize?: number
  limits?: BoardCleanupLimits
  cursorDocPath?: string
  /** Test seam: replaces cleanupBoard. */
  cleanBoard?: (boardId: string, nowMs: number, limits: BoardCleanupLimits) => Promise<BoardCleanupResult>
}

export type CleanupRunSummary = {
  boardsVisited: number
  boardsFailed: number
  failures: { boardId: string; error: string }[]
  expiredVersionsDeleted: number
  objectsDeleted: number
  filesDeleted: number
  roomRecordsRemoved: number
  /** Boards whose leftover deltas were folded into a new base. */
  boardsCompacted: number
  /** Board id to start after next time, or null when the walk wrapped around. */
  nextCursor: string | null
}

/**
 * One full cycle of board ids: those after the stored cursor, then (wrapping around) those up to
 * and including it.
 */
async function* boardCycle(startCursor: string | null, pageSize: number): AsyncGenerator<string> {
  const heads = getFirestore().collection(SCENE_HEADS_COLLECTION).orderBy(FieldPath.documentId()).select()
  for await (const doc of pagedQuery(heads, pageSize, startCursor)) yield doc.id
  if (startCursor === null) return
  for await (const doc of pagedQuery(heads.where(FieldPath.documentId(), '<=', startCursor), pageSize)) yield doc.id
}

function addResult(summary: CleanupRunSummary, result: BoardCleanupResult) {
  summary.expiredVersionsDeleted += result.expiredVersionsDeleted
  summary.objectsDeleted += result.expiredObjectsDeleted + result.orphanSceneObjectsDeleted
  summary.filesDeleted += result.orphanFilesDeleted
  if (result.room.state === 'cleaned') summary.roomRecordsRemoved += result.room.removedRecords
  if (result.compaction?.state === 'committed') summary.boardsCompacted++
}

function addFailure(summary: CleanupRunSummary, boardId: string, error: unknown) {
  summary.boardsFailed++
  if (summary.failures.length < 50) summary.failures.push({ boardId, error: String(error) })
  logger.error('v2-cleanup-board-failed', { boardId, error: String(error) })
}

export async function runSceneCleanup(options: CleanupRunOptions = {}): Promise<CleanupRunSummary> {
  const started = Date.now()
  const nowMs = options.nowMs ?? started
  const timeBudgetMs = options.timeBudgetMs ?? 7 * 60_000
  const maxBoards = options.maxBoards ?? 5000
  const limits = options.limits ?? DEFAULT_BOARD_LIMITS
  const clean = options.cleanBoard ?? cleanupBoard
  const cursorRef = getFirestore().doc(options.cursorDocPath ?? CLEANUP_CURSOR_DOC)
  const startCursor: string | null = ((await cursorRef.get()).get('cursor') as string | undefined) ?? null
  const summary: CleanupRunSummary = {
    boardsVisited: 0,
    boardsFailed: 0,
    failures: [],
    expiredVersionsDeleted: 0,
    objectsDeleted: 0,
    filesDeleted: 0,
    roomRecordsRemoved: 0,
    boardsCompacted: 0,
    nextCursor: startCursor,
  }
  let lastProcessed = startCursor
  let completed = true
  for await (const boardId of boardCycle(startCursor, options.pageSize ?? 100)) {
    if (summary.boardsVisited >= maxBoards || Date.now() - started > timeBudgetMs) {
      completed = false
      break
    }
    summary.boardsVisited++
    try {
      addResult(summary, await clean(boardId, nowMs, limits))
    } catch (error) {
      addFailure(summary, boardId, error)
    }
    lastProcessed = boardId
  }
  summary.nextCursor = completed ? null : lastProcessed
  await cursorRef.set({
    cursor: summary.nextCursor,
    lastRunAt: Timestamp.now(),
    lastSummary: { ...summary, failures: summary.failures.slice(0, 10) },
  })
  return summary
}

export const cleanupV2Scenes = onSchedule(
  { schedule: 'every 24 hours', region: syncAccessFunctionRegion, timeoutSeconds: 540, memory: '1GiB' },
  async () => {
    const summary = await runSceneCleanup()
    logger.info('v2-cleanup-run', summary)
  },
)
