/**
 * Daily v2 retention run. Walks `sceneHeads` in document-id order from a stored cursor, does
 * bounded work per board (cleanup-board.ts) within a time budget, and saves the cursor so the
 * next run continues where this one stopped. A failing board is logged and skipped; it never
 * stops the run (the old history cleanup stopped at the first bad board).
 *
 * Deleted boards keep normal retention during their grace period; the purge (purge-deleted.ts)
 * then deletes the head before anything else, so a purged board is never walked again.
 */
import { logger } from 'firebase-functions'
import { onSchedule } from 'firebase-functions/v2/scheduler'
import { FieldPath, getFirestore, Timestamp } from 'firebase-admin/firestore'
import { cleanupBoard, DEFAULT_BOARD_LIMITS, type BoardCleanupLimits, type BoardCleanupResult } from './cleanup-board.js'
import { SCENE_HEADS_COLLECTION } from './format.js'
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
  /** Board id to start after next time, or null when the walk wrapped around. */
  nextCursor: string | null
}

export async function runSceneCleanup(options: CleanupRunOptions = {}): Promise<CleanupRunSummary> {
  const db = getFirestore()
  const started = Date.now()
  const nowMs = options.nowMs ?? started
  const timeBudgetMs = options.timeBudgetMs ?? 7 * 60_000
  const maxBoards = options.maxBoards ?? 5000
  const pageSize = options.pageSize ?? 100
  const limits = options.limits ?? DEFAULT_BOARD_LIMITS
  const clean = options.cleanBoard ?? cleanupBoard
  const cursorRef = db.doc(options.cursorDocPath ?? CLEANUP_CURSOR_DOC)
  const startCursor: string | null = ((await cursorRef.get()).get('cursor') as string | undefined) ?? null
  const summary: CleanupRunSummary = {
    boardsVisited: 0,
    boardsFailed: 0,
    failures: [],
    expiredVersionsDeleted: 0,
    objectsDeleted: 0,
    filesDeleted: 0,
    roomRecordsRemoved: 0,
    nextCursor: startCursor,
  }
  // Phase 'after': boards after the stored cursor; phase 'before': wrap around to the start, up
  // to and including the stored cursor. Completing both phases is one full cycle.
  let phase: 'after' | 'before' = 'after'
  let pageCursor = startCursor
  let lastProcessed = startCursor
  let completed = false
  outer: for (;;) {
    let query = db.collection(SCENE_HEADS_COLLECTION).orderBy(FieldPath.documentId()).select().limit(pageSize)
    if (phase === 'before' && startCursor !== null) query = query.where(FieldPath.documentId(), '<=', startCursor)
    if (pageCursor) query = query.startAfter(pageCursor)
    const page = await query.get()
    for (const doc of page.docs) {
      if (summary.boardsVisited >= maxBoards || Date.now() - started > timeBudgetMs) break outer
      summary.boardsVisited++
      try {
        const result = await clean(doc.id, nowMs, limits)
        summary.expiredVersionsDeleted += result.expiredVersionsDeleted
        summary.objectsDeleted += result.expiredObjectsDeleted + result.orphanSceneObjectsDeleted
        summary.filesDeleted += result.orphanFilesDeleted
        if (result.room.state === 'cleaned') summary.roomRecordsRemoved += result.room.removedRecords
      } catch (error) {
        summary.boardsFailed++
        if (summary.failures.length < 50) summary.failures.push({ boardId: doc.id, error: String(error) })
        logger.error('v2-cleanup-board-failed', { boardId: doc.id, error: String(error) })
      }
      lastProcessed = doc.id
    }
    if (page.size < pageSize) {
      if (phase === 'after' && startCursor !== null) {
        phase = 'before'
        pageCursor = null
        continue
      }
      completed = true
      break
    }
    pageCursor = page.docs[page.docs.length - 1].id
  }
  const cursor = completed ? null : lastProcessed
  summary.nextCursor = cursor
  await cursorRef.set({ cursor, lastRunAt: Timestamp.now(), lastSummary: { ...summary, failures: summary.failures.slice(0, 10) } })
  return summary
}

export const cleanupV2Scenes = onSchedule(
  { schedule: 'every 24 hours', region: syncAccessFunctionRegion, timeoutSeconds: 540, memory: '1GiB' },
  async () => {
    const summary = await runSceneCleanup()
    logger.info('v2-cleanup-run', summary)
  },
)
