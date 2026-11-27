/**
 * Lazy live collaboration for one board (ADR 008 §2.3).
 *
 * - Solo: only the session list `rooms/{id}/sessions` is subscribed (B56).
 * - Collab (>= 2 sessions): element records and presence are subscribed and
 *   written; torn down again when the list drops back to one.
 * - Element writes are LWW transactions; remote records are deduplicated
 *   against the rendered scene (B40) and handed to the session, which emits
 *   them for a `captureUpdate: NEVER` apply (B41) that never saves (B34).
 * - Presence: throttled cursor (~33 ms), cleared on blur / hidden / 8 s idle
 *   (B47), republished on reconnect and when the tab becomes visible (B45),
 *   no client-clock liveness pruning (B46), own session filtered out (B48).
 * - Spectator cap (v1 parity): sessions after the first MAX_LIVE_EDITORS by
 *   join time only watch (`spectator$`): no element writes, no presence.
 * - `.info/connected`: the first `true` is not a reconnect (B61); later ones
 *   re-join and tell the session to re-read the head from the server (B18, B60).
 */
import type { BoardRole, LiveRoom, Peer, RoomMode, Unsubscribe } from './board-session'
import {
  CURSOR_IDLE_MS,
  MAX_LIVE_EDITORS,
  PRESENCE_THROTTLE_MS,
  MAX_ROOM_ELEMENT_DATA_CHARS,
  type PresenceRecord,
  type RoomElementRecord,
  type RoomSessionRecord,
  type SceneElement,
} from './format'
import { winsOver, type VersionIndex, type VersionStamp } from './merge'
import { parseElementRecord, serializeElement, type RoomTransport } from './room-transport'
import { ValueStore, backoffDelay, systemClock, type Clock, type TimerHandle } from './runtime'

/** Focus / visibility signal. Default listens to window blur/focus and document visibility. */
export interface ActivitySource {
  subscribe(listener: (state: 'active' | 'inactive') => void): Unsubscribe
}

export function browserActivitySource(): ActivitySource {
  return {
    subscribe(listener) {
      if (typeof window === 'undefined' || typeof document === 'undefined') return () => {}
      const onBlur = () => listener('inactive')
      const onFocus = () => listener('active')
      const onVisibility = () => listener(document.visibilityState === 'hidden' ? 'inactive' : 'active')
      window.addEventListener('blur', onBlur)
      window.addEventListener('focus', onFocus)
      document.addEventListener('visibilitychange', onVisibility)
      return () => {
        window.removeEventListener('blur', onBlur)
        window.removeEventListener('focus', onFocus)
        document.removeEventListener('visibilitychange', onVisibility)
      }
    },
  }
}

export interface RoomIdentity {
  uid: string
  name: string
  color: string
  avatarUrl?: string
}

export interface LiveRoomOptions<E extends SceneElement> {
  transport: RoomTransport
  identity: RoomIdentity
  getRole: () => BoardRole
  /** The rendered scene, for deduplication (B40). */
  getElements: () => readonly E[]
  /** Winning remote elements to apply with captureUpdate NEVER. */
  onRemoteElements: (elements: E[]) => void
  onModeChange?: (mode: RoomMode, previous: RoomMode) => void
  /** `reconnect` is false for the first connection after load (B61). */
  onConnectionChange?: (connected: boolean, reconnect: boolean) => void
  clock?: Clock
  activity?: ActivitySource
  throttleMs?: number
  idleMs?: number
  maxRecordBytes?: number
  /** Minimum gap between two live writes of one element (default ELEMENT_WRITE_INTERVAL_MS). */
  elementWriteIntervalMs?: number
  /** Live editor cap (default MAX_LIVE_EDITORS); sessions ranked after it are spectators. */
  maxEditors?: number
}

/**
 * Live writes of one element are throttled to about 15 per second (dev stress 2026-11-27,
 * finding 6: one 240-point stroke was 60 RTDB transactions and 205 KB). The first change of an
 * element is written at once; later ones within the interval are coalesced and the newest is
 * written when the interval ends, so the final state always reaches the room.
 */
export const ELEMENT_WRITE_INTERVAL_MS = 66

/**
 * v1 parity (`computeSessionEditorStatus`): editing sessions ranked by join time (server
 * timestamp), ties by session id; the first `maxEditors` may edit. A session that is not listed
 * yet is not a spectator. Only sessions with `canEdit === true` are ranked (a missing value is a
 * viewer), so viewer sessions can never push editors into spectator mode; a viewer session is
 * never the spectator itself (it is read-only anyway).
 */
export function isSpectatorSession(
  sessions: Record<string, RoomSessionRecord | null | undefined>,
  sessionId: string,
  maxEditors: number,
): boolean {
  if (sessions[sessionId]?.canEdit !== true) return false
  const joinedAt = (record: RoomSessionRecord | null | undefined) =>
    typeof record?.joinedAt === 'number' ? record.joinedAt : Number.POSITIVE_INFINITY
  const ranked = Object.entries(sessions)
    .filter(([, record]) => record?.canEdit === true)
    .sort(([a, left], [b, right]) => joinedAt(left) - joinedAt(right) || a.localeCompare(b))
  return ranked.findIndex(([id]) => id === sessionId) >= maxEditors
}

export class LiveRoomController<E extends SceneElement = SceneElement> implements LiveRoom<E> {
  readonly mode$ = new ValueStore<RoomMode>('off')
  readonly peers$ = new ValueStore<Peer[]>([])
  readonly spectator$ = new ValueStore<boolean>(false)
  private readonly clock: Clock
  private readonly transport: RoomTransport
  private stopped = true
  private unsubscribers: Unsubscribe[] = []
  private collabUnsubscribers: Unsubscribe[] = []
  private hasConnected = false
  private connected = false
  private joinAttempt = 0
  private joinTimer: TimerHandle | null = null
  /** `canEdit` of the last published session record (re-published when the role changes). */
  private joinedCanEdit: boolean | null = null
  private sessionsRetry = 0
  /** Highest record stamp seen per element (room state). */
  private readonly records = new Map<string, VersionStamp>()
  /** Highest stamp this tab wrote per element. */
  private readonly sent = new Map<string, VersionStamp>()
  private incoming = new Map<string, E>()
  private incomingScheduled = false
  /** Live write throttle: when each element was last written, and the newest change waiting. */
  private readonly lastWriteAt = new Map<string, number>()
  private readonly throttled = new Map<string, E>()
  private throttleTimer: TimerHandle | null = null
  /** Oversized elements already reported (one warning per element, not per frame). */
  private readonly oversized = new Set<string>()
  // presence
  private cursor: { x: number; y: number } | null = null
  private selectedIds: readonly string[] = []
  private presenceTimer: TimerHandle | null = null
  private idleTimer: TimerHandle | null = null
  private lastPresenceAt = 0
  private presenceArmed = false

  constructor(private readonly options: LiveRoomOptions<E>) {
    this.clock = options.clock ?? systemClock
    this.transport = options.transport
  }

  get sessionId(): string {
    return this.transport.sessionId
  }

  // ---- lifecycle ----

  start(): void {
    if (!this.stopped) return
    this.stopped = false
    this.mode$.set('solo')
    this.unsubscribers.push(this.transport.watchConnected((connected) => this.handleConnected(connected)))
    this.watchSessions()
    void this.join()
    const activity = this.options.activity ?? browserActivitySource()
    this.unsubscribers.push(
      activity.subscribe((state) => {
        if (state === 'inactive') this.clearCursor()
        else if (this.mode$.get() === 'collab') this.schedulePresence(true) // B45: republish on return
      }),
    )
  }

  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    this.leaveCollab()
    for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe()
    if (this.joinTimer != null) this.clock.clearTimeout(this.joinTimer)
    this.mode$.set('off')
    this.spectator$.set(false)
    await this.transport.leaveSession().catch(() => {})
  }

  /** One-time read of room records (no listener) so live edits newer than the head survive (B21). */
  /** Reads the room's element records once (for `recoverRecords`); can start before the load needs them. */
  readRecords(): Promise<Record<string, RoomElementRecord>> {
    return this.transport.readElementsOnce()
  }

  async recoverRecords(read: Promise<Record<string, RoomElementRecord>> = this.readRecords()): Promise<E[]> {
    const records = await read
    const elements: E[] = []
    for (const [id, record] of Object.entries(records)) {
      const element = parseElementRecord<E>(id, record)
      if (!element) continue
      this.noteRecord(id, record)
      elements.push(element)
    }
    return elements
  }

  private async join(): Promise<void> {
    if (this.stopped) return
    const uid = this.transport.uid() ?? this.options.identity.uid
    const canEdit = this.options.getRole() !== 'viewer'
    const record: RoomSessionRecord = { uid, joinedAt: this.clock.now(), canEdit }
    try {
      this.joinedCanEdit = canEdit
      await this.transport.joinSession(record)
      this.joinAttempt = 0
    } catch (error) {
      // Access-mirror lag right after create/share: retry with bounded backoff (B52).
      console.warn('[board-core] room session publish failed; retrying', error)
      const delay = backoffDelay(this.joinAttempt++, 250, 5000, this.clock.random)
      this.joinTimer = this.clock.setTimeout(() => void this.join(), delay)
    }
  }

  /** Live role change (B72): re-publish the session record when `canEdit` changes. */
  roleChanged(): void {
    if (this.stopped) return
    if (this.joinedCanEdit === (this.options.getRole() !== 'viewer')) return
    if (this.joinTimer != null) this.clock.clearTimeout(this.joinTimer)
    this.joinTimer = null
    this.joinAttempt = 0
    void this.join()
  }

  private watchSessions(): void {
    const unsubscribe = this.transport.watchSessions(
      (sessions) => {
        this.sessionsRetry = 0
        this.applySpectator(sessions)
        this.applySessionCount(Object.keys(sessions).length)
      },
      (error) => {
        // A denied listener is cancelled for good: re-attach with backoff (B52).
        console.warn('[board-core] room session listener failed; re-attaching', error)
        const index = this.unsubscribers.indexOf(unsubscribe)
        if (index >= 0) this.unsubscribers.splice(index, 1)
        const delay = backoffDelay(this.sessionsRetry++, 250, 5000, this.clock.random)
        this.clock.setTimeout(() => {
          if (!this.stopped) this.watchSessions()
        }, delay)
      },
    )
    this.unsubscribers.push(unsubscribe)
  }

  private applySpectator(sessions: Record<string, RoomSessionRecord>): void {
    if (this.stopped) return
    const spectator = isSpectatorSession(
      sessions,
      this.transport.sessionId,
      this.options.maxEditors ?? MAX_LIVE_EDITORS,
    )
    if (spectator === this.spectator$.get()) return
    this.spectator$.set(spectator)
    if (spectator) {
      // Spectators publish no presence (v1: no cursor/presence packets), so they show no avatar.
      if (this.presenceArmed) void this.transport.removePresence().catch(() => {})
      this.presenceArmed = false
    } else if (this.mode$.get() === 'collab') this.schedulePresence(true)
  }

  private applySessionCount(count: number): void {
    if (this.stopped) return
    const previous = this.mode$.get()
    const next: RoomMode = count >= 2 ? 'collab' : 'solo'
    if (next === previous) return
    if (next === 'collab') this.enterCollab()
    else this.leaveCollab()
    this.mode$.set(next)
    this.options.onModeChange?.(next, previous)
  }

  private enterCollab(): void {
    this.presenceArmed = false
    this.collabUnsubscribers.push(
      this.transport.watchElements(
        (id, record) => this.receiveRecord(id, record),
        (error) => console.warn('[board-core] element listener failed', error),
      ),
      this.transport.watchPresence(
        (records) => this.receivePresence(records),
        (error) => console.warn('[board-core] presence listener failed', error),
      ),
    )
    this.schedulePresence(true)
  }

  private leaveCollab(): void {
    for (const unsubscribe of this.collabUnsubscribers.splice(0)) unsubscribe()
    // Solo again: nothing is streamed; the session persists the merged scene (B58).
    if (this.throttleTimer != null) this.clock.clearTimeout(this.throttleTimer)
    this.throttleTimer = null
    this.throttled.clear()
    if (this.presenceTimer != null) this.clock.clearTimeout(this.presenceTimer)
    if (this.idleTimer != null) this.clock.clearTimeout(this.idleTimer)
    this.presenceTimer = null
    this.idleTimer = null
    this.peers$.set([])
    if (this.presenceArmed || this.mode$.get() === 'collab') void this.transport.removePresence().catch(() => {})
    this.presenceArmed = false
  }

  private handleConnected(connected: boolean): void {
    if (this.stopped) return
    if (connected) {
      const reconnect = this.hasConnected && !this.connected
      this.hasConnected = true
      this.connected = true
      if (reconnect) {
        // onDisconnect fired server-side: publish our session (and presence) again.
        void this.join()
        this.presenceArmed = false
        if (this.mode$.get() === 'collab') this.schedulePresence(true)
      }
      this.options.onConnectionChange?.(true, reconnect)
    } else if (this.connected) {
      this.connected = false
      this.options.onConnectionChange?.(false, false)
    }
  }

  // ---- elements ----

  /** Sends changed elements to peers (collab only). Returns the elements written. */
  broadcast(elements: readonly E[]): void {
    if (!this.canBroadcast()) return
    const interval = this.options.elementWriteIntervalMs ?? ELEMENT_WRITE_INTERVAL_MS
    const now = this.clock.now()
    for (const element of elements) {
      const waiting = this.throttled.get(element.id)
      const newest = waiting && !winsOver(element, waiting) ? waiting : element
      const last = this.lastWriteAt.get(element.id)
      if (last === undefined || now - last >= interval) {
        this.throttled.delete(element.id)
        if (this.writeIfNewer(newest)) this.lastWriteAt.set(element.id, now)
      } else this.throttled.set(element.id, newest)
    }
    this.scheduleThrottled()
  }

  /** Writes elements on entering collab or reconnecting so peers converge (B43, B57). */
  seed(elements: readonly E[]): void {
    this.broadcast(elements)
  }

  private canBroadcast(): boolean {
    return this.mode$.get() === 'collab' && this.options.getRole() !== 'viewer' && !this.spectator$.get()
  }

  private scheduleThrottled(): void {
    if (this.throttleTimer != null || !this.throttled.size) return
    const interval = this.options.elementWriteIntervalMs ?? ELEMENT_WRITE_INTERVAL_MS
    let due = Number.POSITIVE_INFINITY
    for (const id of this.throttled.keys()) due = Math.min(due, (this.lastWriteAt.get(id) ?? 0) + interval)
    this.throttleTimer = this.clock.setTimeout(
      () => {
        this.throttleTimer = null
        this.flushThrottled()
      },
      Math.max(0, due - this.clock.now()),
    )
  }

  /** Writes the newest waiting change of every element whose interval has passed. */
  private flushThrottled(): void {
    if (this.stopped || !this.canBroadcast()) {
      this.throttled.clear()
      return
    }
    const interval = this.options.elementWriteIntervalMs ?? ELEMENT_WRITE_INTERVAL_MS
    const now = this.clock.now()
    for (const [id, element] of this.throttled) {
      if (now - (this.lastWriteAt.get(id) ?? 0) < interval) continue
      this.throttled.delete(id)
      if (this.writeIfNewer(element)) this.lastWriteAt.set(id, now)
    }
    this.scheduleThrottled()
  }

  /** Returns true when the element was a write candidate (newer than what we sent and the room has). */
  private writeIfNewer(element: E): boolean {
    const sent = this.sent.get(element.id)
    if (sent && !winsOver(element, sent)) return false
    const record = this.records.get(element.id)
    if (record && !winsOver(element, record)) return false
    const data = serializeElement(element)
    if (data.length > (this.options.maxRecordBytes ?? MAX_ROOM_ELEMENT_DATA_CHARS)) {
      // B54: over the RTDB rule's limit the write would be denied, so it is not sent; peers get the
      // element from the next persisted head (they watch the head). Warned once per element.
      if (!this.oversized.has(element.id)) {
        this.oversized.add(element.id)
        console.warn(
          `[board-core] element ${element.id} exceeds the live record limit; it reaches peers on the next save`,
        )
      }
      return true
    }
    const stamp = { version: element.version, versionNonce: element.versionNonce }
    this.sent.set(element.id, stamp)
    const payload: RoomElementRecord = {
      ...stamp,
      data,
      updatedBy: this.transport.uid() ?? this.options.identity.uid,
      updatedAt: this.clock.now(),
    }
    this.transport.writeElement(element.id, payload).then(
      (committed) => {
        if (committed) this.noteStamp(element.id, stamp)
      },
      (error) => {
        if (this.sent.get(element.id) === stamp) this.sent.delete(element.id)
        console.warn(`[board-core] element ${element.id} write failed`, error)
      },
    )
    return true
  }

  private noteRecord(id: string, record: RoomElementRecord): void {
    this.noteStamp(id, { version: Number(record.version), versionNonce: Number(record.versionNonce) })
  }

  private noteStamp(id: string, stamp: VersionStamp): void {
    if (winsOver(stamp, this.records.get(id))) this.records.set(id, stamp)
  }

  private receiveRecord(id: string, record: RoomElementRecord): void {
    const element = parseElementRecord<E>(id, record)
    if (!element) return // partial or corrupt: never materialise (B44)
    this.noteRecord(id, record)
    const queued = this.incoming.get(id)
    if (!queued || winsOver(element, queued)) this.incoming.set(id, element)
    if (this.incomingScheduled) return
    this.incomingScheduled = true
    queueMicrotask(() => this.drainIncoming())
  }

  private drainIncoming(): void {
    this.incomingScheduled = false
    if (this.stopped) return
    const batch = Array.from(this.incoming.values())
    this.incoming.clear()
    const rendered = new Map(this.options.getElements().map((element) => [element.id, element]))
    const winners: E[] = []
    for (const element of batch) {
      const current = rendered.get(element.id)
      if (winsOver(element, current)) winners.push(element)
      else if (current && winsOver(current, element) && this.sent.has(element.id)) {
        // Our newer copy lost a race in the room: re-assert it (B42).
        this.sent.delete(element.id)
        this.writeIfNewer(current)
      }
    }
    if (winners.length) this.options.onRemoteElements(winners)
  }

  /**
   * Removes room records that the persisted head already covers (ADR §2.3 room
   * cleanup). Each removal is a version-checked transaction (B22).
   */
  async cleanupPersisted(persisted: VersionIndex): Promise<void> {
    const removals: Promise<unknown>[] = []
    for (const [id, stamp] of this.records) {
      const head = persisted.get(id)
      if (!head || winsOver(stamp, head)) continue
      removals.push(
        this.transport.removeElementIfPersisted(id, head).then((removed) => {
          if (removed) this.records.delete(id)
        }),
      )
    }
    await Promise.allSettled(removals)
  }

  /** Record stamps currently known in the room (for persistence decisions). */
  roomStamps(): ReadonlyMap<string, VersionStamp> {
    return this.records
  }

  // ---- presence ----

  setCursor(cursor: { x: number; y: number } | null, selectedIds?: readonly string[]): void {
    this.cursor = cursor
    if (selectedIds) this.selectedIds = selectedIds
    if (this.idleTimer != null) this.clock.clearTimeout(this.idleTimer)
    this.idleTimer = null
    if (cursor) this.idleTimer = this.clock.setTimeout(() => this.clearCursor(), this.options.idleMs ?? CURSOR_IDLE_MS)
    this.schedulePresence(false)
  }

  private clearCursor(): void {
    if (this.idleTimer != null) this.clock.clearTimeout(this.idleTimer)
    this.idleTimer = null
    if (this.cursor === null) return
    this.cursor = null
    this.schedulePresence(true)
  }

  private schedulePresence(immediate: boolean): void {
    if (this.mode$.get() !== 'collab' && !immediate) return
    if (this.presenceTimer != null) return
    const throttle = this.options.throttleMs ?? PRESENCE_THROTTLE_MS
    const wait = immediate ? 0 : Math.max(0, this.lastPresenceAt + throttle - this.clock.now())
    this.presenceTimer = this.clock.setTimeout(() => {
      this.presenceTimer = null
      void this.publishPresence()
    }, wait)
  }

  private async publishPresence(): Promise<void> {
    if (this.stopped || this.mode$.get() !== 'collab' || this.spectator$.get()) return
    this.lastPresenceAt = this.clock.now()
    const { identity } = this.options
    const record: PresenceRecord = {
      uid: this.transport.uid() ?? identity.uid,
      name: identity.name,
      color: identity.color,
      avatarUrl: identity.avatarUrl,
      cursor: this.cursor,
      selectedIds: Object.fromEntries(this.selectedIds.map((id) => [id, true as const])),
      role: this.options.getRole(),
      lastSeen: this.clock.now(),
    }
    const arm = !this.presenceArmed
    this.presenceArmed = true
    try {
      await this.transport.publishPresence(record, { arm })
    } catch (error) {
      this.presenceArmed = false
      console.warn('[board-core] presence publish failed', error)
    }
  }

  private receivePresence(records: Record<string, PresenceRecord>): void {
    const peers: Peer[] = []
    for (const [sessionId, record] of Object.entries(records)) {
      if (sessionId === this.transport.sessionId || !record) continue // B48
      peers.push({
        sessionId,
        uid: record.uid,
        name: record.name,
        color: record.color,
        avatarUrl: record.avatarUrl,
        cursor: record.cursor ?? null,
        selectedIds: Object.keys(record.selectedIds ?? {}),
        role: record.role,
      })
    }
    peers.sort((a, b) => a.sessionId.localeCompare(b.sessionId))
    this.peers$.set(peers)
  }
}
