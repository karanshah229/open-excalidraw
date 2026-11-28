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
import type { BoardRole, SyncStatus } from '../../../board-core/board-session'
import type { EditorStatus } from '../../editor-status'
import type { V2Access, V2Role } from './board-access'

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

/** What the access answer means for the session and the editor. */
export function accessFlags(access: V2Access | null) {
  const allowed = access?.kind === 'allowed' ? access : null
  const isPresentation = allowed?.role === 'presentation'
  return {
    allowed,
    accessDenied: access?.kind === 'denied',
    boardNotFound: access?.kind === 'not-found',
    isPresentation,
    sessionRole: sessionRoleFor(allowed?.role),
    isLocalOnly: allowed?.mode === 'local-only',
    isShared: Boolean(allowed?.isShared),
    projectDeleted: Boolean(allowed?.projectDeleted),
    collaboration: Boolean(allowed?.isShared && allowed.mode === 'cloud' && !allowed.projectDeleted),
    enabled: Boolean(allowed && !isPresentation),
  }
}

function sessionRoleFor(role: V2Role | undefined): BoardRole {
  return role === 'owner' || role === 'editor' ? role : 'viewer'
}

/** Whether the canvas is editable now, and whether leaving would lose edits (B67). */
export function editingFlags(
  status: SyncStatus,
  context: {
    allowed: boolean
    sessionRole: BoardRole
    projectDeleted: boolean
    loaded: boolean
    restorationBlocked: boolean
    isSpectator: boolean
    isPresentation: boolean
    accessDenied: boolean
  },
) {
  const statusReadOnly = status.readOnly !== null && status.readOnly !== 'reconnecting'
  const isReadOnly =
    !context.allowed || context.sessionRole === 'viewer' || context.projectDeleted || (context.loaded && statusReadOnly)
  const isRefreshingAfterReconnect = status.kind === 'reconnecting'
  // The collab banner is informational (see board-canvas.tsx): edits continue while it shows.
  const canEdit = !isReadOnly && !context.restorationBlocked && !isRefreshingAfterReconnect && !context.isSpectator
  const hasUnsavedChanges = hasUnsavedV2Changes(status, {
    readOnly: isReadOnly && !(status.pending && status.readOnly === 'blocked'),
    presentation: context.isPresentation,
    accessDenied: context.accessDenied,
  })
  return { isReadOnly, isRefreshingAfterReconnect, canEdit, hasUnsavedChanges }
}
