/**
 * Port for the live room (RTDB `rooms/{boardId}`). `firebase-room-transport.ts`
 * implements it; unit tests use an in-memory fake. Pure helpers for the wire
 * format live here too.
 */
import type { Unsubscribe } from './board-session'
import type { PresenceRecord, RoomElementRecord, RoomSessionRecord, SceneElement } from './format'
import type { VersionStamp } from './merge'

export interface RoomTransport {
  /** New per page load / session instance (B49). */
  readonly sessionId: string
  uid(): string | null
  /** Arms `onDisconnect().remove()` before writing the session record (B49). */
  joinSession(record: RoomSessionRecord): Promise<void>
  leaveSession(): Promise<void>
  watchSessions(
    onSessions: (sessions: Record<string, RoomSessionRecord>) => void,
    onError: (error: unknown) => void,
  ): Unsubscribe
  /** `.info/connected`. */
  watchConnected(onConnected: (connected: boolean) => void): Unsubscribe
  /** One read, no listener (B21 recovery on open). */
  readElementsOnce(): Promise<Record<string, RoomElementRecord>>
  watchElements(
    onRecord: (id: string, record: RoomElementRecord) => void,
    onError: (error: unknown) => void,
  ): Unsubscribe
  /**
   * Transaction that only replaces a record with a higher (version, lower nonce
   * on ties). A cold `null` first read writes the candidate and lets the server
   * re-run with the real value — never aborts (B22). Resolves true if committed.
   */
  writeElement(id: string, record: RoomElementRecord): Promise<boolean>
  /** Version-checked removal of a record that does not beat `persisted` (B22). */
  removeElementIfPersisted(id: string, persisted: VersionStamp): Promise<boolean>
  /** `arm` re-arms `onDisconnect().remove()` first (after join or reconnect). */
  publishPresence(record: PresenceRecord, options: { arm: boolean }): Promise<void>
  /** Removes only this session's presence record. */
  removePresence(): Promise<void>
  watchPresence(
    onPresence: (records: Record<string, PresenceRecord>) => void,
    onError: (error: unknown) => void,
  ): Unsubscribe
}

// Every UTF-16 code unit above 0x7f (built from code points so the source stays ASCII).
const NON_ASCII = new RegExp(`[${String.fromCodePoint(0x80)}-${String.fromCodePoint(0xffff)}]`, 'g')

/** ASCII-escaped JSON so RTDB frame slicing can't split surrogate pairs (B33). */
export function serializeElement(element: SceneElement): string {
  return JSON.stringify(element).replace(
    NON_ASCII,
    (unit) => `\\u${unit.codePointAt(0)!.toString(16).padStart(4, '0')}`,
  )
}

/** Parses a record into a complete element, or null if it is not one (B44). */
export function parseElementRecord<E extends SceneElement>(
  id: string,
  record: RoomElementRecord | null | undefined,
): E | null {
  if (!record || typeof record.data !== 'string') return null
  const element = parseJson(record.data)
  return isCompleteElement(element, id) ? (element as E) : null
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function isCompleteElement(value: unknown, id: string): boolean {
  const candidate = value as (Partial<SceneElement> & { type?: unknown }) | null
  if (candidate?.id !== id || typeof candidate.type !== 'string') return false
  return Number.isFinite(candidate.version) && Number.isFinite(candidate.versionNonce)
}

/** Removes `undefined`, NaN and ±Infinity recursively (B53). Arrays are kept as-is minus bad numbers. */
export function cleanPayload<T>(value: T): T {
  if (Array.isArray(value))
    return value
      .filter((item) => item !== undefined && !(typeof item === 'number' && !Number.isFinite(item)))
      .map(cleanPayload) as T
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const out: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (child === undefined) continue
      if (typeof child === 'number' && !Number.isFinite(child)) continue
      out[key] = cleanPayload(child)
    }
    return out as T
  }
  return value
}
