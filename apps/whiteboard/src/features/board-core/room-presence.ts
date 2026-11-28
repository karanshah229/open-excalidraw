/**
 * Presence in a live room (ADR 008 §2.3): this tab's throttled cursor and selection (~33 ms),
 * cleared on blur / hidden / 8 s idle (B47), republished on reconnect and when the tab becomes
 * visible (B45); peers listed without client-clock liveness pruning (B46), own session filtered
 * out (B48). Spectators publish nothing.
 */
import type { BoardRole, Peer } from './board-session'
import { CURSOR_IDLE_MS, PRESENCE_THROTTLE_MS, type PresenceRecord } from './format'
import type { RoomTransport } from './room-transport'
import { ValueStore, type Clock, type TimerHandle } from './runtime'

export interface RoomPresenceOptions {
  transport: RoomTransport
  identity: { uid: string; name: string; color: string; avatarUrl?: string }
  clock: Clock
  getRole: () => BoardRole
  /** Presence is published only while true (collab, not stopped, not a spectator). */
  canPublish: () => boolean
  /** The room is in collab mode (throttled updates are scheduled only then). */
  inCollab: () => boolean
  throttleMs?: number
  idleMs?: number
}

export class RoomPresence {
  readonly peers$ = new ValueStore<Peer[]>([])
  private readonly throttleMs: number
  private readonly idleMs: number
  private cursor: { x: number; y: number } | null = null
  private selectedIds: readonly string[] = []
  private presenceTimer: TimerHandle | null = null
  private idleTimer: TimerHandle | null = null
  private lastPresenceAt = 0
  /** The server removes our record on disconnect (armed with the first publish). */
  private armed = false

  constructor(private readonly options: RoomPresenceOptions) {
    this.throttleMs = options.throttleMs ?? PRESENCE_THROTTLE_MS
    this.idleMs = options.idleMs ?? CURSOR_IDLE_MS
  }

  setCursor(cursor: { x: number; y: number } | null, selectedIds?: readonly string[]): void {
    this.cursor = cursor
    if (selectedIds) this.selectedIds = selectedIds
    this.clearIdleTimer()
    if (cursor) this.idleTimer = this.options.clock.setTimeout(() => this.clearCursor(), this.idleMs)
    this.schedule(false)
  }

  clearCursor(): void {
    this.clearIdleTimer()
    if (this.cursor === null) return
    this.cursor = null
    this.schedule(true)
  }

  /** Publishes soon: now when `immediate`, else after the throttle interval (collab only). */
  schedule(immediate: boolean): void {
    if (!this.options.inCollab() && !immediate) return
    if (this.presenceTimer != null) return
    const wait = immediate ? 0 : Math.max(0, this.lastPresenceAt + this.throttleMs - this.options.clock.now())
    this.presenceTimer = this.options.clock.setTimeout(() => {
      this.presenceTimer = null
      void this.publish()
    }, wait)
  }

  /** The next publish arms the server-side removal again (a new connection or room session). */
  rearm(): void {
    this.armed = false
  }

  /** Removes our record (spectator, or collab left); `force` also when it was never armed. */
  remove(force: boolean): void {
    if (this.armed || force) this.options.transport.removePresence().catch(() => {})
    this.armed = false
  }

  /** Collab left: no timers, no peers. */
  reset(): void {
    if (this.presenceTimer != null) this.options.clock.clearTimeout(this.presenceTimer)
    this.presenceTimer = null
    this.clearIdleTimer()
    this.peers$.set([])
  }

  receive(records: Record<string, PresenceRecord>): void {
    const peers: Peer[] = []
    for (const [sessionId, record] of Object.entries(records)) {
      if (sessionId === this.options.transport.sessionId || !record) continue // B48
      peers.push(toPeer(sessionId, record))
    }
    peers.sort((a, b) => a.sessionId.localeCompare(b.sessionId))
    this.peers$.set(peers)
  }

  private clearIdleTimer(): void {
    if (this.idleTimer != null) this.options.clock.clearTimeout(this.idleTimer)
    this.idleTimer = null
  }

  private async publish(): Promise<void> {
    if (!this.options.canPublish()) return
    const { clock, identity, transport } = this.options
    this.lastPresenceAt = clock.now()
    const record: PresenceRecord = {
      uid: transport.uid() ?? identity.uid,
      name: identity.name,
      color: identity.color,
      avatarUrl: identity.avatarUrl,
      cursor: this.cursor,
      selectedIds: Object.fromEntries(this.selectedIds.map((id) => [id, true as const])),
      role: this.options.getRole(),
      lastSeen: clock.now(),
    }
    const arm = !this.armed
    this.armed = true
    try {
      await transport.publishPresence(record, { arm })
    } catch (error) {
      this.armed = false
      console.warn('[board-core] presence publish failed', error)
    }
  }
}

function toPeer(sessionId: string, record: PresenceRecord): Peer {
  return {
    sessionId,
    uid: record.uid,
    name: record.name,
    color: record.color,
    avatarUrl: record.avatarUrl,
    cursor: record.cursor ?? null,
    selectedIds: Object.keys(record.selectedIds ?? {}),
    role: record.role,
  }
}
