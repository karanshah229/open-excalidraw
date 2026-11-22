/**
 * Rollout gate between the legacy (v1) scene core and v2 (ADR 008).
 *
 * Once `sceneHeads/{boardId}` exists the board is owned by v2. Legacy writers (commit/stage
 * callables, restore, import, generation reset, bootstrap) refuse it with `failed-precondition`
 * and `details.reason = 'board-migrated'`, so a client still running the old bundle cannot fork a
 * migrated board. The RTDB flag `boards/{boardId}/migratedToV2` (server-written) lets the legacy
 * RTDB rules reject live element writes for the same boards.
 */
import { getDatabase } from 'firebase-admin/database'
import { getFirestore, type Transaction } from 'firebase-admin/firestore'
import { HttpsError } from 'firebase-functions/v2/https'
import { sceneHeadPath } from './format.js'

export const BOARD_MIGRATED_REASON = 'board-migrated'

export const sceneHeadRef = (boardId: string) => getFirestore().doc(sceneHeadPath(boardId))

export function boardMigratedError(boardId: string): HttpsError {
  return new HttpsError(
    'failed-precondition',
    'This board was upgraded to the new storage format. Reload the app to continue.',
    { reason: BOARD_MIGRATED_REASON, boardId },
  )
}

/** True when the board has a v2 head. Inside a transaction the read joins its read set. */
export async function isBoardMigrated(boardId: string, tx?: Transaction): Promise<boolean> {
  const ref = sceneHeadRef(boardId)
  return (tx ? await tx.get(ref) : await ref.get()).exists
}

export async function assertBoardNotMigrated(boardId: string, tx?: Transaction): Promise<void> {
  if (await isBoardMigrated(boardId, tx)) throw boardMigratedError(boardId)
}

/** RTDB path read by database.rules.json to reject legacy element writes. Clients cannot write it. */
export const legacyRoomMigratedPath = (boardId: string) => `boards/${boardId}/migratedToV2`

/** Idempotent; called after the v2 head exists (and again on every later migrate call). */
export async function markLegacyRoomMigrated(boardId: string): Promise<void> {
  await getDatabase().ref(legacyRoomMigratedPath(boardId)).set(true)
}
