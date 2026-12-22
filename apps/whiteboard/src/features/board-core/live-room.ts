/**
 * Lazy live collaboration for one board (ADR 008 §2.3).
 *
 * - Solo: only the session list `rooms/{id}/sessions` is subscribed (B56).
 * - Collab (>= 2 sessions): element records and presence are subscribed and
 *   written; torn down again when the list drops back to one.
 * - Element writes are LWW transactions; remote records are deduplicated
 *   against the rendered scene (B40) and handed to the session, which emits
 *   them for a `captureUpdate: NEVER` apply (B41) that never saves (B34)
 *   (room-elements.ts).
 * - Presence: throttled cursor, idle and visibility handling (room-presence.ts).
 * - Spectator cap (v1 parity): sessions after the first MAX_LIVE_EDITORS by
 *   join time only watch (`spectator$`): no element writes, no presence.
 * - `.info/connected`: the first `true` is not a reconnect (B61); later ones
 *   re-join and tell the session to re-read the head from the server (B18, B60).
 */
import type { BoardRole, LiveRoom, Peer, RoomMode, Unsubscribe } from './board-session'
import { MAX_LIVE_EDITORS, type RoomElementRecord, type RoomSessionRecord, type SceneElement } from './format'
import type { VersionIndex } from './merge'
import { RoomElements } from './room-elements'
import { RoomPresence } from './room-presence'
import type { RoomTransport } from './room-transport'
import { ValueStore, backoffDelay, systemClock, type Clock, type TimerHandle } from './runtime'

export { ELEMENT_WRITE_INTERVAL_MS } from './room-elements'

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
  readonly peers$: ValueStore<Peer[]>
  readonly spectator$ = new ValueStore<boolean>(false)
  private readonly clock: Clock
  private readonly transport: RoomTransport
  private readonly elements: RoomElements<E>
  private readonly presence: RoomPresence
  private stopped = true
  private readonly unsubscribers: Unsubscribe[] = []
  private readonly collabUnsubscribers: Unsubscribe[] = []
  private hasConnected = false
  private connected = false
  private joinAttempt = 0
  private joinTimer: TimerHandle | null = null
  /** `canEdit` of the last published session record (re-published when the role changes). */
  private joinedCanEdit: boolean | null = null
  private sessionsRetry = 0

  constructor(private readonly options: LiveRoomOptions<E>) {
    this.clock = options.clock ?? systemClock
    this.transport = options.transport
    const inCollab = () => this.mode$.get() === 'collab'
    this.elements = new RoomElements<E>({
      transport: options.transport,
      uid: options.identity.uid,
      clock: this.clock,
      getElements: options.getElements,
      onRemoteElements: options.onRemoteElements,
      canBroadcast: () => inCollab() && options.getRole() !== 'viewer' && !this.spectator$.get(),
      isConnected: () => this.connected,
      stopped: () => this.stopped,
      maxRecordBytes: options.maxRecordBytes,
      writeIntervalMs: options.elementWriteIntervalMs,
    })
    this.presence = new RoomPresence({
      transport: options.transport,
      identity: options.identity,
      clock: this.clock,
      getRole: options.getRole,
      canPublish: () => !this.stopped && inCollab() && !this.spectator$.get(),
      inCollab,
      throttleMs: options.throttleMs,
      idleMs: options.idleMs,
    })
    this.peers$ = this.presence.peers$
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
        if (state === 'inactive') this.presence.clearCursor()
        else if (this.mode$.get() === 'collab') this.presence.schedule(true) // B45: republish on return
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

  /** Reads the room's element records once (for `recoverRecords`); can start before the load needs them. */
  readRecords(): Promise<Record<string, RoomElementRecord>> {
    return this.transport.readElementsOnce()
  }

  /** One-time read of room records (no listener) so live edits newer than the head survive (B21). */
  async recoverRecords(read: Promise<Record<string, RoomElementRecord>> = this.readRecords()): Promise<E[]> {
    return this.elements.recover(await read)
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
    // Spectators publish no presence (v1: no cursor/presence packets), so they show no avatar.
    if (spectator) this.presence.remove(false)
    else if (this.mode$.get() === 'collab') this.presence.schedule(true)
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
    this.presence.rearm()
    this.collabUnsubscribers.push(
      this.transport.watchElements(
        (id, record) => this.elements.receive(id, record),
        (error) => console.warn('[board-core] element listener failed', error),
      ),
      this.transport.watchPresence(
        (records) => this.presence.receive(records),
        (error) => console.warn('[board-core] presence listener failed', error),
      ),
    )
    this.presence.schedule(true)
  }

  private leaveCollab(): void {
    for (const unsubscribe of this.collabUnsubscribers.splice(0)) unsubscribe()
    // Solo again: nothing is streamed; the session persists the merged scene (B58).
    this.elements.stopThrottle()
    this.presence.reset()
    this.presence.remove(this.mode$.get() === 'collab')
  }

  private handleConnected(connected: boolean): void {
    if (this.stopped) return
    if (connected) this.handleConnect()
    else if (this.connected) {
      this.connected = false
      this.options.onConnectionChange?.(false, false)
    }
  }

  private handleConnect(): void {
    const reconnect = this.hasConnected && !this.connected
    this.hasConnected = true
    this.connected = true
    this.elements.resume()
    if (reconnect) {
      // onDisconnect fired server-side: publish our session (and presence) again.
      void this.join()
      this.presence.rearm()
      if (this.mode$.get() === 'collab') this.presence.schedule(true)
    }
    this.options.onConnectionChange?.(true, reconnect)
  }

  // ---- elements ----

  /** Sends changed elements to peers (collab only). */
  broadcast(elements: readonly E[]): void {
    this.elements.broadcast(elements)
  }

  /** Writes elements on entering collab or reconnecting so peers converge (B43, B57). */
  seed(elements: readonly E[]): void {
    this.elements.broadcast(elements)
  }

  /**
   * Removes room records that the persisted head already covers (ADR §2.3 room
   * cleanup). Each removal is a version-checked transaction (B22).
   */
  cleanupPersisted(persisted: VersionIndex): Promise<void> {
    return this.elements.cleanupPersisted(persisted)
  }

  // ---- presence ----

  setCursor(cursor: { x: number; y: number } | null, selectedIds?: readonly string[]): void {
    this.presence.setCursor(cursor, selectedIds)
  }
}
