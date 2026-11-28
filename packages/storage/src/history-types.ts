// Public types of the local board history (board-history.ts).
import type { BoardDocument } from './index'

export type BoardNotes = Record<string, string>
export type HistoryReceipt = {
  localSnapshotVersionId: string
  canonicalVersionId?: string
  acceptedAt: string
  expiresAt: string
}
export type HistorySaveOptions = {
  notes?: BoardNotes
  expectedFence?: number
  sourceBaseVersionId?: string
  changedFields?: { scene?: boolean; name?: boolean; notes?: string[] }
  fieldBases?: Record<string, unknown>
  reason?: 'create' | 'save' | 'notes' | 'rename' | 'restore'
  /** Only hydration of a previously published cloud head may use this mode. */
  cloudBaseline?: boolean
  /** Record the local version without a publication outbox entry (v2 core: nothing publishes it). */
  skipOutbox?: boolean
}
export type LocalBoardVersion = {
  localVersionId: string
  boardId: string
  name: string
  capturedAt: string
  expiresAt: string
  generation: number
  localGeneration?: number
  branchId: string
  branchSequence: number
  parentLocalVersionId?: string
  sourceBaseVersionId?: string
  contentDigest: string
  uploadStatus: 'pending' | 'published'
  reason: NonNullable<HistorySaveOptions['reason']>
  isCurrent: boolean
  active: boolean
  receipt?: HistoryReceipt
}
export type HistoryOutboxEntry = {
  identity: string
  boardId: string
  localVersionId: string
  mutationId: string
  captureMutationId: string
  headMutationId: string
  sourceBaseVersionId?: string
  generation: number
  expectedFence: number
  branchId: string
  publicationIntent: 'head' | 'history-only'
  changedFields: NonNullable<HistorySaveOptions['changedFields']>
  fieldBases: Record<string, unknown>
  retryState: 'pending' | 'blocked'
  receipt?: HistoryReceipt
  headAcknowledged?: boolean
  lastError?: string
  importPublication?: {
    localBranchId: string; branchSequence: number; sourceBaseVersionId: string;
    parentVersionId: string; commitId: string
  }
}
export type CommittedBoardContent = { document: BoardDocument; notes: BoardNotes; version: LocalBoardVersion }
