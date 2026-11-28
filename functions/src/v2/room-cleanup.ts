/**
 * Conditional RTDB cleanup for v2 rooms (ADR 008 §2.3, bug ledger B22).
 *
 * Every conditional transaction here treats an initial `null` as "unknown, ask the server":
 * returning null on a cold cache makes the server compare-and-set fail if a value really exists,
 * and the SDK re-runs the update with the server value. Returning `undefined` (abort) on null —
 * the old bug — skips the server comparison entirely and leaves the record forever.
 */
import { getDatabase, type Reference } from 'firebase-admin/database'
import {
  canonicalStringify,
  roomElementsPath,
  roomPresencePath,
  roomSessionsPath,
  type SceneElement,
} from './format.js'

type RoomRecord = { version?: unknown; versionNonce?: unknown }

/** True when the persisted head already contains this record's change (head wins LWW or ties). */
export function recordPersistedByHead(record: unknown, headElement: SceneElement | undefined): boolean {
  if (!headElement || !record || typeof record !== 'object') return false
  const version = Number((record as RoomRecord).version)
  const nonce = Number((record as RoomRecord).versionNonce)
  const headVersion = Number(headElement.version ?? 0)
  const headNonce = Number(headElement.versionNonce ?? 0)
  if (!Number.isFinite(version) || !Number.isFinite(nonce)) return false
  // LWW: higher version wins; on a tie the lower nonce wins. Removable only if the record would lose or equal.
  return version < headVersion || (version === headVersion && nonce >= headNonce)
}

/**
 * Remove `ref` only while `removable(currentServerValue)` holds. Returns true if the server value
 * is now absent because of this call or was already absent.
 */
export async function removeIf(ref: Reference, removable: (value: unknown) => boolean): Promise<boolean> {
  let sawValue = false
  const result = await ref.transaction(
    (current: unknown) => {
      // B22: a cold cache reports null. Propose null so the server checks the real value.
      if (current === null) return null
      sawValue = true
      return removable(current) ? null : undefined
    },
    undefined,
    false,
  )
  return result.committed ? true : !sawValue
}

/** Remove a record only if it is still canonically equal to what the caller captured. */
export function removeIfUnchanged(ref: Reference, captured: unknown): Promise<boolean> {
  const expected = canonicalStringify(captured)
  return removeIf(ref, (value) => canonicalStringify(value) === expected)
}

export type RoomCleanupResult =
  | { state: 'no-room' }
  | { state: 'active'; sessions: number }
  | { state: 'cleaned'; removedRecords: number; keptRecords: number; removedPresence: number }

type RoomRecords = Record<string, unknown>

/** Removes the element records the head already contains; newer ones stay. */
async function removePersistedRecords(boardId: string, records: RoomRecords, headElements: () => Promise<Map<string, SceneElement>>) {
  const ids = Object.keys(records)
  if (!ids.length) return { removed: 0, kept: 0 }
  const head = await headElements()
  let removed = 0
  for (const elementId of ids) {
    const element = head.get(elementId)
    const ref = getDatabase().ref(`${roomElementsPath(boardId)}/${elementId}`)
    if (await removeIf(ref, (value) => recordPersistedByHead(value, element))) removed++
  }
  return { removed, kept: ids.length - removed }
}

/** Removes presence records that did not change since they were read (no session is live). */
async function removeStalePresence(boardId: string, presence: RoomRecords): Promise<number> {
  let removed = 0
  for (const [sessionId, value] of Object.entries(presence))
    if (await removeIfUnchanged(getDatabase().ref(`${roomPresencePath(boardId)}/${sessionId}`), value)) removed++
  return removed
}

/**
 * Daily cleanup of one abandoned room: no sessions → remove element records the head already
 * contains and stale presence. Records newer than the head (unpersisted edits) are kept for the
 * next client to merge and save.
 */
export async function cleanupRoom(
  boardId: string,
  headElements: () => Promise<Map<string, SceneElement>>,
): Promise<RoomCleanupResult> {
  const db = getDatabase()
  const sessions = Object.keys((await db.ref(roomSessionsPath(boardId)).get()).val() ?? {}).length
  if (sessions > 0) return { state: 'active', sessions }
  const [elementsSnapshot, presenceSnapshot] = await Promise.all([
    db.ref(roomElementsPath(boardId)).get(),
    db.ref(roomPresencePath(boardId)).get(),
  ])
  const records = (elementsSnapshot.val() ?? {}) as RoomRecords
  const presence = (presenceSnapshot.val() ?? {}) as RoomRecords
  if (!Object.keys(records).length && !Object.keys(presence).length) return { state: 'no-room' }
  const { removed, kept } = await removePersistedRecords(boardId, records, headElements)
  return { state: 'cleaned', removedRecords: removed, keptRecords: kept, removedPresence: await removeStalePresence(boardId, presence) }
}
