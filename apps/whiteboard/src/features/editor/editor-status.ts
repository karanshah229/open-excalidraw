import type { BoardSyncStatus } from '@agentic-whiteboard/storage'

/** Header status text shown by the sync-status and board-info dropdowns. */
export type EditorStatus =
  | 'Loading board'
  | 'Saving'
  | 'Synced locally'
  | 'Synced'
  | 'Sync failed'
  | 'Conflict'
  | 'Local save failed'
  | 'Project deleted'

/** Thrown (and swallowed) when the board, account or epoch changed under an async task. */
export class BoardContextChangedError extends Error {}

export const statusLabel = (status: BoardSyncStatus): EditorStatus => {
  if (status === 'local-only') return 'Synced locally'
  if (status === 'synced') return 'Synced'
  if (status === 'conflict') return 'Conflict'
  if (status === 'sync-blocked') return 'Project deleted'
  return 'Sync failed'
}
