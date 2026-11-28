/**
 * Local write cadence (dev stress 2026-11-27, finding 4). `writeLocalEdit` reads, merges and writes
 * the whole scene in one IndexedDB transaction; run on every `onChange` (about every frame while
 * drawing) it was a large share of the main-thread cost on big boards. Writes are coalesced:
 *
 * - 200 ms after the last edit (a single edit is on disk almost at once);
 * - while edits keep coming, at most once per interval: 1 s, or three times the previous write's
 *   duration when that is longer (large boards), capped at 5 s;
 * - `flush()` writes now: pagehide, in-app navigation, dispose, restore.
 *
 * Every write stores the latest scene, so nothing is skipped, only merged into the next write. A
 * crash (not a reload or close, which flush) loses at most the edits of the current interval.
 */
import { systemClock, type Clock, type TimerHandle } from './runtime'

export const LOCAL_WRITE_DEBOUNCE_MS = 200
export const LOCAL_WRITE_MIN_INTERVAL_MS = 1_000
export const LOCAL_WRITE_MAX_INTERVAL_MS = 5_000

export interface LocalWriteSchedulerOptions {
  /** Writes the latest state (called at most once at a time). Errors are the caller's to report. */
  write: () => Promise<void>
  /** After each write, once the scheduler's own state (busy) reflects it. */
  onSettled?: () => void
  clock?: Clock
  debounceMs?: number
  minIntervalMs?: number
  maxIntervalMs?: number
}

/** Coalesces local writes (see LOCAL_WRITE_MIN_INTERVAL_MS); single-flight. */
export class LocalWriteScheduler {
  private readonly clock: Clock
  private readonly debounceMs: number
  private readonly minIntervalMs: number
  private readonly maxIntervalMs: number
  private queued = false
  private running: Promise<void> | null = null
  private timer: TimerHandle | null = null
  private firstQueuedAt: number | null = null
  private lastQueuedAt = 0
  private lastStartedAt: number | null = null
  private lastDurationMs = 0
  private flushing = false
  private closed = false
  private idleWaiters: Array<() => void> = []

  constructor(private readonly options: LocalWriteSchedulerOptions) {
    this.clock = options.clock ?? systemClock
    this.debounceMs = options.debounceMs ?? LOCAL_WRITE_DEBOUNCE_MS
    this.minIntervalMs = options.minIntervalMs ?? LOCAL_WRITE_MIN_INTERVAL_MS
    this.maxIntervalMs = options.maxIntervalMs ?? LOCAL_WRITE_MAX_INTERVAL_MS
  }

  /** A write is queued or running (local-only boards show this as pending). */
  get busy(): boolean {
    return this.queued || this.running !== null
  }

  /** The latest state changed: write it soon. */
  request(): void {
    if (this.closed) return
    const now = this.clock.now()
    this.queued = true
    this.lastQueuedAt = now
    this.firstQueuedAt ??= now
    if (!this.running) this.schedule()
  }

  /** Writes anything queued now; resolves when no write is queued or running. */
  flush(): Promise<void> {
    if (!this.busy) return Promise.resolve()
    this.flushing = true
    const idle = new Promise<void>((resolve) => this.idleWaiters.push(resolve))
    if (!this.running) this.start()
    return idle
  }

  /** No new requests are accepted; a queued or running write still completes (call flush first). */
  close(): void {
    this.closed = true
  }

  private interval(): number {
    return Math.min(this.maxIntervalMs, Math.max(this.minIntervalMs, 3 * this.lastDurationMs))
  }

  private schedule(): void {
    const now = this.clock.now()
    const interval = this.interval()
    let at = Math.min(this.lastQueuedAt + this.debounceMs, (this.firstQueuedAt ?? now) + interval)
    if (this.lastStartedAt !== null) at = Math.max(at, this.lastStartedAt + interval)
    this.clearTimer()
    this.timer = this.clock.setTimeout(
      () => {
        this.timer = null
        if (!this.running && this.queued) this.start()
      },
      Math.max(0, at - now),
    )
  }

  private clearTimer(): void {
    if (this.timer != null) this.clock.clearTimeout(this.timer)
    this.timer = null
  }

  private start(): void {
    this.clearTimer()
    this.queued = false
    this.firstQueuedAt = null
    const startedAt = this.clock.now()
    this.lastStartedAt = startedAt
    this.running = this.options
      .write()
      .catch(() => {})
      .finally(() => this.finished(startedAt))
  }

  private finished(startedAt: number): void {
    this.lastDurationMs = this.clock.now() - startedAt
    this.running = null
    if (this.queued && this.flushing) this.start()
    else if (this.queued) this.schedule()
    else {
      this.flushing = false
      for (const resolve of this.idleWaiters.splice(0)) resolve()
    }
    this.options.onSettled?.()
  }
}
