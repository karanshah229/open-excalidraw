/**
 * B18/B60: after a reconnect (or a focus), a board session re-reads the head and its pending deltas
 * from the server before it accepts edits again. One recovery runs at a time; a transient failure
 * retries with backoff, because the SDK can report the network back before its own connection is
 * re-established.
 */
import { backoffDelay, type Clock } from './runtime'

export interface RecoveryHost<C> {
  clock: Clock
  online(): boolean
  stopped(): boolean
  /** A recovery starts; the returned context is handed to `failed`. */
  started(): C
  /** Re-reads the head and the deltas from the server (newer content is merged and emitted). */
  refresh(): Promise<void>
  succeeded(): void
  /** Returns true when the failure is transient (retry later). */
  failed(error: unknown, context: C): boolean
  /** After every attempt, success or not. */
  settled(): void
}

export class SessionRecovery<C> {
  private running: Promise<void> | null = null
  private timer: unknown = null
  private attempt = 0

  constructor(private readonly host: RecoveryHost<C>) {}

  run(): Promise<void> {
    if (this.running || this.host.stopped()) return this.running ?? Promise.resolve()
    const context = this.host.started()
    this.running = (async () => {
      try {
        await this.host.refresh()
        this.attempt = 0
        this.host.succeeded()
      } catch (error) {
        if (this.host.failed(error, context)) this.scheduleRetry()
      } finally {
        this.running = null
        this.host.settled()
      }
    })()
    return this.running
  }

  dispose(): void {
    if (this.timer != null) this.host.clock.clearTimeout(this.timer)
  }

  private scheduleRetry(): void {
    if (this.host.stopped() || this.timer != null) return
    const delay = backoffDelay(this.attempt++, 500, 15_000, this.host.clock.random)
    this.timer = this.host.clock.setTimeout(() => {
      this.timer = null
      if (!this.host.stopped() && this.host.online()) void this.run()
    }, delay)
  }
}
