/**
 * Starts the live room's first read early. The session's load reads the room's element records once
 * (abandoned-room recovery, B21) with `get()`, a Realtime Database round trip after the session
 * exists. A value listener attached while access is still being resolved makes that `get()` answer
 * from the listener's data (the SDK serves `get()` from an active listener's complete server value),
 * so the round trip is off the critical path. The data is the same server state the session would
 * read; nothing is written. A read the rules deny just ends the listener.
 *
 * The listener is released shortly after the session has loaded, when the board closes, or after
 * `maxMs`.
 */
import { onValue, ref } from 'firebase/database'
import { getFirebaseRtdb } from '../../../../lib/firebase'
import { roomElementsPath } from '../../../board-core/format'

interface Prefetch {
  stop(): void
  denied: boolean
}

const prefetches = new Map<string, Prefetch>()

export function prefetchRoomElements(boardId: string, maxMs = 20_000): void {
  const current = prefetches.get(boardId)
  if (current && !current.denied) return
  current?.stop()
  const db = getFirebaseRtdb()
  if (!db) return
  const entry: Prefetch = { stop: () => {}, denied: false }
  try {
    const unsubscribe = onValue(
      ref(db, roomElementsPath(boardId)),
      () => {},
      () => {
        // Denied (no access mirror yet, e.g. a board whose policy the first-open call publishes):
        // a later prefetch for this board starts a new listener.
        entry.denied = true
      },
    )
    entry.stop = () => {
      clearTimeout(timer)
      unsubscribe()
      if (prefetches.get(boardId) === entry) prefetches.delete(boardId)
    }
  } catch {
    return
  }
  const timer = setTimeout(() => entry.stop(), maxMs)
  prefetches.set(boardId, entry)
}

/**
 * `afterMs`: keep the listener a little longer, so the room's own listeners on the same path attach
 * while it is still active and reuse its synced data instead of downloading the records again.
 */
export function releaseRoomPrefetch(boardId: string, afterMs = 0): void {
  const entry = prefetches.get(boardId)
  if (!entry) return
  if (afterMs > 0) setTimeout(() => entry.stop(), afterMs)
  else entry.stop()
}
