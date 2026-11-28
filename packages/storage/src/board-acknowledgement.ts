// The rule for applying a cloud save acknowledgement to the projected board record
// (RxDbWorkspaceStore.acknowledgeBoardScene).
import type { BoardDocument, BoardScene } from './index'
import { mergeBoardScenes } from './scene-merge'

export type AcknowledgeOptions = {
  expectedCloudRevisionId: string | undefined
  cloudVersionId?: string
  cloudRestoreFence?: number
  cloudNameRevision?: number
  cloudBoardName?: string
}

export type Acknowledgement = {
  revision: number
  scene: BoardScene
  cloudRevisionId: string
  cloudGeneration: number
  options: AcknowledgeOptions | undefined
  /** An unpublished rename keeps the local name. */
  pendingRename: boolean
}

/** Cloud lineage fields: kept when the head moved elsewhere or the board is blocked, else acknowledged. */
function acknowledgedLineage(current: BoardDocument, ack: Acknowledgement, keep: boolean) {
  if (keep)
    return {
      cloudRevisionId: current.cloudRevisionId,
      cloudGeneration: current.cloudGeneration,
      cloudVersionId: current.cloudVersionId,
      cloudRestoreFence: current.cloudRestoreFence,
      cloudNameRevision: current.cloudNameRevision,
    }
  const { options } = ack
  return {
    cloudRevisionId: ack.cloudRevisionId,
    cloudGeneration: ack.cloudGeneration,
    cloudVersionId: options?.cloudVersionId ?? current.cloudVersionId,
    cloudRestoreFence: options?.cloudRestoreFence ?? current.cloudRestoreFence,
    cloudNameRevision: options?.cloudNameRevision ?? current.cloudNameRevision,
  }
}

function acknowledgedScene(current: BoardDocument, ack: Acknowledgement, keep: boolean, laterEdits: boolean) {
  if (keep) return current.scene
  return laterEdits ? mergeBoardScenes(current.scene, ack.scene) : ack.scene
}

function acknowledgedSync(current: BoardDocument, blocked: boolean, laterEdits: boolean) {
  if (blocked)
    return {
      syncStatus: current.syncStatus,
      syncAttempts: current.syncAttempts,
      nextSyncAt: current.nextSyncAt,
      lastSyncError: current.lastSyncError,
    }
  if (laterEdits)
    return {
      syncStatus: 'local-only' as const,
      syncAttempts: current.syncAttempts,
      nextSyncAt: current.nextSyncAt,
      lastSyncError: current.lastSyncError,
    }
  return { syncStatus: 'synced' as const, syncAttempts: 0, nextSyncAt: null, lastSyncError: null }
}

/**
 * Atomic ACK: a slow save must never overwrite edits made while it was uploading, and an
 * acknowledgement for another generation changes nothing.
 */
export function acknowledgedBoard(current: BoardDocument, ack: Acknowledgement): BoardDocument {
  if (current.cloudGeneration !== undefined && current.cloudGeneration !== ack.cloudGeneration) return current
  const { options } = ack
  const laterEdits = current.revision > ack.revision
  const blocked = current.syncStatus === 'sync-blocked' || current.syncStatus === 'conflict'
  const headChanged =
    options !== undefined &&
    current.cloudRevisionId !== options.expectedCloudRevisionId &&
    current.cloudRevisionId !== ack.cloudRevisionId
  const keep = blocked || headChanged
  const keepName = keep || laterEdits || ack.pendingRename
  const lineage = acknowledgedLineage(current, ack, keep)
  const sync = acknowledgedSync(current, blocked, laterEdits)
  return {
    ...current,
    scene: acknowledgedScene(current, ack, keep, laterEdits),
    name: keepName ? current.name : (options?.cloudBoardName ?? current.name),
    cloudRevisionId: lineage.cloudRevisionId,
    cloudGeneration: lineage.cloudGeneration,
    cloudVersionId: lineage.cloudVersionId,
    cloudRestoreFence: lineage.cloudRestoreFence,
    cloudNameRevision: lineage.cloudNameRevision,
    cloudScenePending: false,
    baseRevision: Math.max(current.baseRevision, ack.revision),
    syncStatus: sync.syncStatus,
    syncAttempts: sync.syncAttempts,
    nextSyncAt: sync.nextSyncAt,
    lastSyncError: sync.lastSyncError,
  }
}
