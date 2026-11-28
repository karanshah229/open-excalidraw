/**
 * A board created on this device whose metadata never reached the cloud: its first open hands the
 * metadata to the migration call (`migrateBoardToV2({ create })`, functions/src/v2/create-board.ts),
 * which writes the missing project/board documents and the empty head in one call, instead of the
 * editor waiting for the workspace sync's own transactions first. The workspace sync still runs and
 * merges the same metadata afterwards (the server only creates missing documents).
 *
 * Pure (no Firebase imports) so it is unit-tested; `encode` is the workspace's Firestore encoder.
 */
import type { BoardDocument, Project } from '@agentic-whiteboard/storage'

export interface FirstOpenCreate {
  project: Record<string, unknown>
  board: Record<string, unknown>
}

/**
 * The board document still carries a scene of its own: a board drawn on before v2 (v1 kept the
 * scene in the workspace document). Such a board is not opened before its head exists.
 */
export function hasLocalScene(document: Pick<BoardDocument, 'scene'>): boolean {
  return Boolean(document.scene?.elements?.length)
}

/**
 * The metadata to create, or null when this is not a never-synced board of this user: the board is
 * active, local-only (or its first sync failed) at revision 0, and its project is this user's own
 * live, unshared project (boards of shared projects are created by the server already).
 */
export function firstOpenCreate(
  local: { document: BoardDocument; project: Project | undefined } | null,
  uid: string | null,
  encode: (value: unknown) => unknown,
): FirstOpenCreate | null {
  const document = local?.document
  const project = local?.project as (Project & { deletedAt?: unknown; isShared?: boolean }) | undefined
  if (!uid || !document || !project) return null
  if (project.ownerId !== uid || project.id !== document.projectId || project.deletedAt || project.isShared) return null
  if (!document.active || (document.revision ?? 0) !== 0) return null
  if (document.syncStatus !== 'local-only' && document.syncStatus !== 'sync-failed') return null
  // What the workspace sync writes for this board (`cloudBoard` minus the scene).
  const { scene: _scene, ...metadata } = document
  const board = {
    ...metadata,
    syncStatus: 'synced',
    revision: 0,
    baseRevision: 0,
    syncAttempts: 0,
    nextSyncAt: null,
    lastSyncError: null,
  }
  return {
    project: encode(project) as Record<string, unknown>,
    board: encode(board) as Record<string, unknown>,
  }
}
