/**
 * v2 `SyncStatus` → the editor's existing status labels and close warning.
 *
 * - Pending cloud changes show "Saving" (debounce or upload in flight).
 * - Offline / reconnecting with pending changes shows "Synced locally"
 *   ("Saved to this device. Syncing to cloud.").
 * - Opening a board never shows "Saving" (B02): nothing is pending on load.
 * - The close warning follows `status.pending` (B67); local-only boards never
 *   warn (contract 44: confirmed anonymous local saves do not warn).
 */
import type { SyncStatus } from '../../../board-core/board-session'
import type { EditorStatus } from '../../editor-status'

export function editorStatusFromSync(status: SyncStatus, options: { projectDeleted?: boolean } = {}): EditorStatus {
  if (options.projectDeleted) return 'Project deleted'
  switch (status.kind) {
    case 'loading':
      return 'Loading board'
    case 'local-only':
      return 'Synced locally'
    case 'saved-locally':
    case 'saving':
      return 'Saving'
    case 'synced':
      return 'Synced'
    case 'offline':
    case 'reconnecting':
      return status.pending ? 'Synced locally' : 'Synced'
    case 'error':
    case 'blocked':
      return 'Sync failed'
    case 'conflict':
      return 'Conflict'
  }
}

export function hasUnsavedV2Changes(
  status: SyncStatus,
  options: { readOnly: boolean; presentation: boolean; accessDenied: boolean },
): boolean {
  if (options.readOnly || options.presentation || options.accessDenied) return false
  // Local-only boards warn only while a device write is still in flight.
  if (status.kind === 'local-only') return status.pending
  // Never downloaded (e.g. "Could not load board"): nothing was edited here, so nothing to warn about.
  if (status.readOnly === 'not-downloaded') return status.pending
  return status.pending || status.kind === 'error' || status.kind === 'conflict'
}

/** Text for the sync popover's error line. */
export function syncErrorText(status: SyncStatus): string | null {
  if (status.kind === 'blocked') return status.error ?? 'Access to this board changed. Changes are kept on this device.'
  if (status.kind === 'error' || status.kind === 'conflict') return status.error ?? null
  return null
}
