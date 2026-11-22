/**
 * Pending-save bookkeeping keyed by board and account (risk H2).
 *
 * The editor component survives `/boards/$boardId` changes, so a pending scene
 * captured for board A must never be rescheduled through board B's save
 * pipeline, or under another account. Free of React and Excalidraw imports so
 * it can be unit tested.
 */
import type { BoardScene } from '@agentic-whiteboard/storage'

export interface PendingSceneOwner {
  boardId: string
  uid: string | undefined
}

export interface PendingSceneRefs {
  pendingSceneRef: { current: BoardScene | null }
  pendingSceneOwnerRef: { current: PendingSceneOwner | null }
}

/** Records `scene` as the pending save for `owner` (null clears it). */
export function setPendingScene(refs: PendingSceneRefs, scene: BoardScene | null, owner: PendingSceneOwner): void {
  refs.pendingSceneRef.current = scene
  refs.pendingSceneOwnerRef.current = scene ? owner : null
}

/**
 * True when the pending scene (if any) belongs to this board and account.
 * A scene captured before auth resolved (uid unknown) still belongs to the
 * account that then signs in on the same board; a scene captured under a known
 * account does not survive a switch to another account or a sign-out.
 */
export function isPendingSceneOwnedBy(refs: PendingSceneRefs, owner: PendingSceneOwner): boolean {
  const current = refs.pendingSceneOwnerRef.current
  if (!refs.pendingSceneRef.current || !current) return true
  if (current.boardId !== owner.boardId) return false
  return current.uid === undefined || current.uid === owner.uid
}

/**
 * Drops a pending scene that was captured for another board or account.
 * Returns true when something was dropped. A pending scene for the same board
 * and account (for example after an access-recovery reload) is kept.
 */
export function dropForeignPendingScene(refs: PendingSceneRefs, owner: PendingSceneOwner): boolean {
  if (isPendingSceneOwnedBy(refs, owner)) return false
  refs.pendingSceneRef.current = null
  refs.pendingSceneOwnerRef.current = null
  return true
}

export interface PendingSaveRefs extends PendingSceneRefs {
  saveTimer: { current: number | undefined }
  remoteSceneSaveTimer: { current: number | undefined }
}

/**
 * Run at the start of every board (re)load: a pending save captured for another
 * board or account is dropped together with its debounce timers, so it can
 * never be rescheduled through this board's save pipeline (risk H2).
 */
export function resetPendingSaveForLoad(
  refs: PendingSaveRefs,
  owner: PendingSceneOwner,
  clearTimer: (handle: number) => void = (handle) => clearTimeout(handle),
): boolean {
  if (!dropForeignPendingScene(refs, owner)) return false
  if (refs.saveTimer.current) clearTimer(refs.saveTimer.current)
  refs.saveTimer.current = undefined
  if (refs.remoteSceneSaveTimer.current) clearTimer(refs.remoteSceneSaveTimer.current)
  refs.remoteSceneSaveTimer.current = undefined
  return true
}
