/** Firebase RTDB implementation of `RoomTransport`. */
import {
  get,
  onChildAdded,
  onChildChanged,
  onDisconnect,
  onValue,
  ref,
  remove,
  runTransaction,
  serverTimestamp,
  set,
  type Database,
  type DatabaseReference,
} from 'firebase/database'
import type { Unsubscribe } from './board-session'
import {
  roomElementsPath,
  roomPresencePath,
  roomSessionsPath,
  type PresenceRecord,
  type RoomElementRecord,
  type RoomSessionRecord,
} from './format'
import { winsOver } from './merge'
import { cleanPayload, type RoomTransport } from './room-transport'
import { randomId } from './runtime'

export interface FirebaseRoomTransportDeps {
  rtdb: Database
  boardId: string
  uid: () => string | null
  sessionId?: string
}

export type ListenerKind = 'sessions' | 'connected' | 'elements' | 'presence'

/** Exposes live listener counts so tests can assert lazy collaboration (B56). */
export interface InstrumentedRoomTransport extends RoomTransport {
  activeListeners(): Record<ListenerKind, number>
}

/**
 * Arms onDisconnect().remove() before writing (B49). The v2 RTDB rules only let
 * a caller remove a record that already holds its uid, so arming against a
 * missing record is denied; then the record is written first and armed right
 * after (the session id is per instance, so no other connection's cleanup can
 * remove it either way).
 */
async function armThenSet(reference: DatabaseReference, value: unknown): Promise<void> {
  let armed = true
  try {
    await onDisconnect(reference).remove()
  } catch {
    armed = false
  }
  await set(reference, value)
  if (!armed) await onDisconnect(reference).remove()
}

export function createFirebaseRoomTransport(deps: FirebaseRoomTransportDeps): InstrumentedRoomTransport {
  const { rtdb, boardId } = deps
  const sessionId = deps.sessionId ?? randomId()
  const sessionRef = ref(rtdb, `${roomSessionsPath(boardId)}/${sessionId}`)
  const presenceRef = ref(rtdb, `${roomPresencePath(boardId)}/${sessionId}`)
  const counts: Record<ListenerKind, number> = { sessions: 0, connected: 0, elements: 0, presence: 0 }

  const track = (kind: ListenerKind, unsubscribes: Unsubscribe[]): Unsubscribe => {
    counts[kind]++
    let active = true
    return () => {
      if (!active) return
      active = false
      counts[kind]--
      for (const unsubscribe of unsubscribes) unsubscribe()
    }
  }

  return {
    sessionId,
    uid: deps.uid,
    activeListeners: () => ({ ...counts }),

    async joinSession(record: RoomSessionRecord) {
      await armThenSet(sessionRef, cleanPayload({ ...record, joinedAt: serverTimestamp() }))
    },

    async leaveSession() {
      await onDisconnect(sessionRef).cancel()
      await remove(sessionRef)
    },

    watchSessions(onSessions, onError) {
      const unsubscribe = onValue(
        ref(rtdb, roomSessionsPath(boardId)),
        (snapshot) => onSessions((snapshot.val() ?? {}) as Record<string, RoomSessionRecord>),
        onError,
      )
      return track('sessions', [unsubscribe])
    },

    watchConnected(onConnected) {
      const unsubscribe = onValue(ref(rtdb, '.info/connected'), (snapshot) => onConnected(snapshot.val() === true))
      return track('connected', [unsubscribe])
    },

    async readElementsOnce() {
      const snapshot = await get(ref(rtdb, roomElementsPath(boardId)))
      return (snapshot.val() ?? {}) as Record<string, RoomElementRecord>
    },

    watchElements(onRecord, onError) {
      const elementsRef = ref(rtdb, roomElementsPath(boardId))
      const handle = (snapshot: { key: string | null; val(): unknown }) => {
        if (snapshot.key) onRecord(snapshot.key, snapshot.val() as RoomElementRecord)
      }
      return track('elements', [
        onChildAdded(elementsRef, handle, onError),
        onChildChanged(elementsRef, handle, onError),
      ])
    },

    async writeElement(id, record) {
      const candidate = cleanPayload({ ...record, updatedAt: serverTimestamp() })
      const result = await runTransaction(
        ref(rtdb, `${roomElementsPath(boardId)}/${id}`),
        (current: RoomElementRecord | null) => {
          // Cold cache: propose the write; the server re-runs us with the real value (B22).
          if (current === null) return candidate
          if (!winsOver(record, current)) return undefined
          return candidate
        },
        { applyLocally: false },
      )
      return result.committed
    },

    async removeElementIfPersisted(id, persisted) {
      const result = await runTransaction(
        ref(rtdb, `${roomElementsPath(boardId)}/${id}`),
        (current: RoomElementRecord | null) => {
          // Returning null for a cold null is a no-op the server verifies (B22).
          if (current === null) return null
          if (winsOver(current, persisted)) return undefined // newer than the head: keep (B21)
          return null
        },
        { applyLocally: false },
      )
      return result.committed
    },

    async publishPresence(record: PresenceRecord, options) {
      const value = cleanPayload({ ...record, lastSeen: serverTimestamp() })
      if (options.arm) await armThenSet(presenceRef, value)
      else await set(presenceRef, value)
    },

    async removePresence() {
      await onDisconnect(presenceRef).cancel()
      await remove(presenceRef)
    },

    watchPresence(onPresence, onError) {
      const unsubscribe = onValue(
        ref(rtdb, roomPresencePath(boardId)),
        (snapshot) => onPresence((snapshot.val() ?? {}) as Record<string, PresenceRecord>),
        onError,
      )
      return track('presence', [unsubscribe])
    },
  }
}
