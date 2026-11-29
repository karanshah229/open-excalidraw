/** The `SyncStatus` a board session reports, from its own state and its cloud store's. */
import type { ReadOnlyReason, SyncStatus } from './board-session'
import type { CloudState } from './cloud-scene-store'

const NOT_LOADED_MESSAGE = 'The board could not be loaded from the cloud yet. Changes are kept on this device.'

/** Before the load finished: loading, or the load error (never "synced"; nothing editable or pending). */
export function notLoadedStatus(readOnly: ReadOnlyReason | null, loadError: Error | null): SyncStatus {
  if (loadError) return { kind: 'error', pending: false, revision: null, readOnly, error: loadError.message }
  return { kind: 'loading', pending: false, revision: null, readOnly }
}

export interface CloudStatusInput {
  cloud: CloudState
  /** The session's own read-only reason (load or reconnect state), not the role's. */
  sessionReadOnly: ReadOnlyReason | null
  /** The reason reported (the session's, else the role's). */
  readOnly: ReadOnlyReason | null
  online: boolean
  /** The device record (or the view) holds edits the cloud does not have yet. */
  localPending: boolean
}

export function cloudSyncStatus(input: CloudStatusInput): SyncStatus {
  const { cloud } = input
  const pending = cloud.pending || input.localPending
  const kind = cloudKind(input, pending)
  // No head downloaded in this session while online: an error with a reason, never "synced".
  const error = kind === 'error' && !cloud.hasBase ? (cloud.error ?? NOT_LOADED_MESSAGE) : cloud.error
  return { kind, pending, revision: cloud.revision, readOnly: input.readOnly, error, retryAt: cloud.retryAt }
}

function cloudKind({ cloud, sessionReadOnly, online }: CloudStatusInput, pending: boolean): SyncStatus['kind'] {
  if (sessionReadOnly === 'blocked' || cloud.phase === 'blocked') return 'blocked'
  if (sessionReadOnly === 'invalid-scene' || cloud.phase === 'conflict') return 'conflict'
  if (sessionReadOnly === 'reconnecting') return 'reconnecting'
  if (!cloud.hasBase) return noBaseKind(cloud, online)
  if (cloud.phase === 'saving' || cloud.phase === 'error') return cloud.phase
  if (cloud.phase === 'offline' || !online || sessionReadOnly === 'not-downloaded') return 'offline'
  return pending ? 'saved-locally' : 'synced'
}

/** No head downloaded in this session: never "synced"; saves wait for the head (B10). */
function noBaseKind(cloud: CloudState, online: boolean): SyncStatus['kind'] {
  if (!online) return 'offline'
  // A board created on this device whose head is still being created: "saving" while the
  // creation is under way, "error" while it is retried.
  if (cloud.creating) return cloud.phase === 'error' ? 'error' : 'saving'
  // Opened offline, or the download keeps failing after a reconnect; recover() retries it.
  return 'error'
}
