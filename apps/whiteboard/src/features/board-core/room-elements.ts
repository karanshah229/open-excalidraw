/**
 * Element records in a live room (ADR 008 §2.3): LWW writes of this tab's changes, throttled per
 * element, and incoming records deduplicated against the rendered scene (B40) before they are
 * handed to the session.
 */
import { MAX_ROOM_ELEMENT_DATA_CHARS, type RoomElementRecord, type SceneElement } from './format'
import { winsOver, type VersionIndex, type VersionStamp } from './merge'
import { parseElementRecord, serializeElement, type RoomTransport } from './room-transport'
import type { Clock, TimerHandle } from './runtime'

/**
 * Live writes of one element are throttled to about 15 per second (dev stress 2026-11-27,
 * finding 6: one 240-point stroke was 60 RTDB transactions and 205 KB). The first change of an
 * element is written at once; later ones within the interval are coalesced and the newest is
 * written when the interval ends, so the final state always reaches the room.
 */
export const ELEMENT_WRITE_INTERVAL_MS = 66

export interface RoomElementsOptions<E extends SceneElement> {
  transport: RoomTransport
  /** Fallback author uid of our records. */
  uid: string
  clock: Clock
  /** The rendered scene, for deduplication (B40). */
  getElements: () => readonly E[]
  /** Winning remote elements to apply with captureUpdate NEVER. */
  onRemoteElements: (elements: E[]) => void
  /** This tab may write elements now (collab, an editor, not a spectator). */
  canBroadcast: () => boolean
  /**
   * The room connection is up. While it is down, changes are held (the newest per element) and
   * written once on `resume()`: the RTDB SDK would otherwise queue every write and replay them all in
   * order on reconnect, one round trip each, so peers saw minutes of stale in-between states for
   * about a minute (chaos stress: a tab offline 6 min, 2026-12-22). Default: always connected.
   */
  isConnected?: () => boolean
  stopped: () => boolean
  maxRecordBytes?: number
  /** Minimum gap between two live writes of one element (default ELEMENT_WRITE_INTERVAL_MS). */
  writeIntervalMs?: number
}

const stampOf = (record: RoomElementRecord): VersionStamp => ({
  version: Number(record.version),
  versionNonce: Number(record.versionNonce),
})

export class RoomElements<E extends SceneElement> {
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
  private readonly interval: number
  private readonly maxRecordBytes: number

  constructor(private readonly options: RoomElementsOptions<E>) {
    this.interval = options.writeIntervalMs ?? ELEMENT_WRITE_INTERVAL_MS
    this.maxRecordBytes = options.maxRecordBytes ?? MAX_ROOM_ELEMENT_DATA_CHARS
  }

  /** Record stamps currently known in the room (for persistence decisions). */
  get stamps(): ReadonlyMap<string, VersionStamp> {
    return this.records
  }

  /** Sends changed elements to peers (collab only), throttled per element. */
  broadcast(elements: readonly E[]): void {
    if (!this.options.canBroadcast()) return
    const now = this.options.clock.now()
    for (const element of elements) this.writeOrHold(element, now)
    this.scheduleThrottled()
  }

  /** Writes the element's newest change now if its interval has passed, else holds it for the throttle. */
  private writeOrHold(element: E, now: number): void {
    const waiting = this.throttled.get(element.id)
    const newest = waiting && !winsOver(element, waiting) ? waiting : element
    if (!this.connected() || !this.due(element.id, now)) {
      this.throttled.set(element.id, newest)
      return
    }
    this.throttled.delete(element.id)
    if (this.writeIfNewer(newest)) this.lastWriteAt.set(element.id, now)
  }

  private connected(): boolean {
    return this.options.isConnected?.() ?? true
  }

  /** The connection is back: write what was held while it was down (the newest change per element). */
  resume(): void {
    if (!this.throttled.size) return
    if (this.options.stopped() || !this.options.canBroadcast()) {
      this.throttled.clear()
      return
    }
    for (const id of this.throttled.keys()) this.lastWriteAt.delete(id)
    this.flushThrottled()
  }

  /** Collab left: nothing is streamed any more. */
  stopThrottle(): void {
    if (this.throttleTimer != null) this.options.clock.clearTimeout(this.throttleTimer)
    this.throttleTimer = null
    this.throttled.clear()
  }

  /** The valid elements of a one-time read of the room's records (their stamps are noted). */
  recover(records: Record<string, RoomElementRecord>): E[] {
    const elements: E[] = []
    for (const [id, record] of Object.entries(records)) {
      const element = parseElementRecord<E>(id, record)
      if (!element) continue
      this.noteStamp(id, stampOf(record))
      elements.push(element)
    }
    return elements
  }

  receive(id: string, record: RoomElementRecord): void {
    const element = parseElementRecord<E>(id, record)
    if (!element) return // partial or corrupt: never materialise (B44)
    this.noteStamp(id, stampOf(record))
    const queued = this.incoming.get(id)
    if (!queued || winsOver(element, queued)) this.incoming.set(id, element)
    if (this.incomingScheduled) return
    this.incomingScheduled = true
    queueMicrotask(() => this.drainIncoming())
  }

  /**
   * Removes room records that the persisted head already covers (ADR §2.3 room cleanup). Each
   * removal is a version-checked transaction (B22).
   */
  async cleanupPersisted(persisted: VersionIndex): Promise<void> {
    const removals: Promise<unknown>[] = []
    for (const [id, stamp] of this.records) {
      const head = persisted.get(id)
      if (!head || winsOver(stamp, head)) continue
      removals.push(
        this.options.transport.removeElementIfPersisted(id, head).then((removed) => {
          if (removed) this.records.delete(id)
        }),
      )
    }
    await Promise.allSettled(removals)
  }

  private due(id: string, now: number): boolean {
    const last = this.lastWriteAt.get(id)
    return last === undefined || now - last >= this.interval
  }

  private scheduleThrottled(): void {
    if (this.throttleTimer != null || !this.throttled.size || !this.connected()) return
    let due = Number.POSITIVE_INFINITY
    for (const id of this.throttled.keys()) due = Math.min(due, (this.lastWriteAt.get(id) ?? 0) + this.interval)
    this.throttleTimer = this.options.clock.setTimeout(
      () => {
        this.throttleTimer = null
        this.flushThrottled()
      },
      Math.max(0, due - this.options.clock.now()),
    )
  }

  /** Writes the newest waiting change of every element whose interval has passed. */
  private flushThrottled(): void {
    if (this.options.stopped() || !this.options.canBroadcast()) {
      this.throttled.clear()
      return
    }
    if (!this.connected()) return // held until resume()
    const now = this.options.clock.now()
    for (const [id, element] of this.throttled) {
      if (now - (this.lastWriteAt.get(id) ?? 0) < this.interval) continue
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
    if (data.length > this.maxRecordBytes) {
      this.warnOversized(element.id)
      return true
    }
    const stamp = { version: element.version, versionNonce: element.versionNonce }
    this.sent.set(element.id, stamp)
    const payload: RoomElementRecord = {
      ...stamp,
      data,
      updatedBy: this.options.transport.uid() ?? this.options.uid,
      updatedAt: this.options.clock.now(),
    }
    this.options.transport.writeElement(element.id, payload).then(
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

  /**
   * B54: over the RTDB rule's limit the write would be denied, so it is not sent; peers get the
   * element from the next persisted head (they watch the head). Warned once per element.
   */
  private warnOversized(id: string): void {
    if (this.oversized.has(id)) return
    this.oversized.add(id)
    console.warn(`[board-core] element ${id} exceeds the live record limit; it reaches peers on the next save`)
  }

  private noteStamp(id: string, stamp: VersionStamp): void {
    if (winsOver(stamp, this.records.get(id))) this.records.set(id, stamp)
  }

  private drainIncoming(): void {
    this.incomingScheduled = false
    if (this.options.stopped()) return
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
}
