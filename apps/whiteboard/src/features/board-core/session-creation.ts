/**
 * The first open of a board created on this device, before its head exists. The opener knows the
 * board's origin (never synced, the caller's own, revision 0: first-open.ts), so the session opens
 * this device's copy at once and the head is created in the background (the migration call that
 * writes the board's metadata and empty head). Saves wait for that head (`CloudSceneStore.awaitHead`):
 * nothing is committed before a head read or written by the server is the store's base (B10).
 *
 * This runs the creation: one attempt at a time, retried with backoff while it fails, and at once on
 * reconnect and focus (`run`). A denial is not retried automatically; the next reconcile tries again.
 */
import type { InitialCloudHead } from './cloud-scene-store'
import type { SceneElement } from './format'
import { BoardContextChangedError, backoffDelay, errorMessage, type Clock, type TimerHandle } from './runtime'

/** The head, `'denied'` when the server refused, or null when it cannot be made yet (offline, metadata still syncing). */
export type CreationResult<E extends SceneElement = SceneElement> = InitialCloudHead<E> | 'denied' | null

/** Where the head comes from (the editor's opener; tests use fakes). */
export interface BoardCreation<E extends SceneElement = SceneElement> {
  /** Makes sure the board has a head and returns it (with its object when known). Throws on transient failures. */
  ensureHead(): Promise<CreationResult<E>>
}

export interface SessionCreationHost<E extends SceneElement> {
  clock: Clock
  online(): boolean
  stopped(): boolean
  /** The head exists: make it the store's base and save what waited. Throws when it could not be adopted. */
  created(initial: InitialCloudHead<E>): Promise<void>
  /** An attempt failed. `retryAt`: the next automatic attempt (null for a denial: none). */
  failed(failure: { message: string; denied: boolean; retryAt: number | null }): void
}

export const CREATION_RETRY_BASE_MS = 1000
export const CREATION_RETRY_MAX_MS = 30_000

export class SessionCreation<E extends SceneElement> {
  private done = false
  private running: Promise<void> | null = null
  private timer: TimerHandle | null = null
  private attempt = 0

  constructor(
    private readonly source: BoardCreation<E>,
    private readonly host: SessionCreationHost<E>,
  ) {}

  /** The head was created and adopted. */
  get created(): boolean {
    return this.done
  }

  /** One attempt now (none while offline: reconnect calls this again). Resolves when it settled. */
  run(): Promise<void> {
    if (this.done || this.host.stopped()) return Promise.resolve()
    if (this.running) return this.running
    if (!this.host.online()) return Promise.resolve()
    this.clearTimer()
    this.running = this.attemptOnce().finally(() => {
      this.running = null
    })
    return this.running
  }

  dispose(): void {
    this.clearTimer()
  }

  private async attemptOnce(): Promise<void> {
    let failure: unknown = null
    try {
      const result = await this.source.ensureHead()
      if (this.host.stopped()) return
      if (result === 'denied') {
        this.host.failed({ message: 'The board could not be created in the cloud (access denied).', denied: true, retryAt: null })
        return
      }
      if (result) {
        await this.host.created(result)
        this.done = true
        this.attempt = 0
        return
      }
    } catch (error) {
      if (error instanceof BoardContextChangedError || this.host.stopped()) return
      failure = error
    }
    this.scheduleRetry(failure)
  }

  private scheduleRetry(failure: unknown): void {
    const { clock } = this.host
    const delay = backoffDelay(this.attempt++, CREATION_RETRY_BASE_MS, CREATION_RETRY_MAX_MS, clock.random)
    const message = failure ? errorMessage(failure) : 'The board is not in the cloud yet. Changes are kept on this device.'
    console.warn('[board-core] creating the board head failed; retrying', message)
    this.host.failed({ message, denied: false, retryAt: clock.now() + delay })
    this.clearTimer()
    this.timer = clock.setTimeout(() => {
      this.timer = null
      void this.run()
    }, delay)
  }

  private clearTimer(): void {
    if (this.timer == null) return
    this.host.clock.clearTimeout(this.timer)
    this.timer = null
  }
}
