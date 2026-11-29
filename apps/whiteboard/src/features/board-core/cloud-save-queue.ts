/**
 * The cloud scene store's save queue: the newest unsaved scene with everyone waiting for it to be
 * durable (B07), and the cadence that decides when the next debounced save may start (B06).
 */
import type { BoardScene } from './board-session'
import type { SaveReason, SceneElement } from './format'

/**
 * Save cadence while editing (dev stress 2026-11-27, finding 5). Drawing calls `enqueue` about every
 * frame, so a plain trailing debounce never fires during a continuous stroke, and chaining saves
 * back-to-back wrote one whole-scene object per round trip (38-46 per minute for one person).
 *
 * - Debounce 450 ms (SAVE_DEBOUNCE_MS): a single edit after a pause still saves almost at once.
 * - Maximum wait 3 s: an edit stream with no 450 ms pause still commits about every 3 s, so the
 *   cloud copy is never more than a few seconds behind (IndexedDB holds every edit sooner).
 * - Minimum interval 2 s between the starts of two debounced saves, and at least twice the
 *   previous save's duration (capped at 15 s): a save on dev takes about 1-2 s (upload + CAS), so
 *   the loop spends at most about half its time saving, and large boards whose saves take longer
 *   (packing and uploading 5-9 MB) back off on their own. A delta save (one Firestore create,
 *   about 0.4 s) stays at the 2 s floor with the same formula.
 * `flush()` (pagehide, collaboration, restore, named checkpoints) ignores both and saves now.
 */
export const SAVE_MAX_WAIT_MS = 3_000
export const SAVE_MIN_INTERVAL_MS = 2_000
export const SAVE_MAX_INTERVAL_MS = 15_000

export interface SaveRequest {
  reason?: SaveReason
  label?: string | null
  /** Write a revision even if content equals the head (named checkpoints). */
  force?: boolean
  /** A new base object and head even when delta saves are on (a whole scene, e.g. Make a copy). */
  fullWrite?: boolean
}

export interface PendingSave<E extends SceneElement> {
  seq: number
  scene: BoardScene<E>
  reason: SaveReason
  label: string | null
  /** Write a revision even if content equals the head (named checkpoints). */
  force: boolean
  fullWrite: boolean
  resolvers: Array<{ resolve: () => void; reject: (error: unknown) => void }>
}

// `migrate` and `compact` are server-only reasons (never queued by a client); listed for completeness.
const REASON_PRIORITY: Record<SaveReason, number> = { edit: 0, compact: 0, migrate: 1, import: 2, restore: 3, named: 4 }

/** The newest unsaved scene and everyone waiting for it to be durable. */
export class PendingSaves<E extends SceneElement> {
  private current: PendingSave<E> | null = null
  private seq = 0

  get snapshot(): PendingSave<E> | null {
    return this.current
  }

  /** Queues `scene` (it replaces an older pending scene); resolves once a save covering it is durable. */
  add(scene: BoardScene<E>, request: SaveRequest): Promise<void> {
    const promise = new Promise<void>((resolve, reject) => {
      this.current = nextPending(this.current, ++this.seq, scene, request, { resolve, reject })
    })
    promise.catch(() => {}) // callers may ignore the durability promise
    return promise
  }

  /** Drops the pending save, its waiters resolved (the content is back at the persisted state, B66). */
  discard(): boolean {
    const pending = this.current
    if (!pending) return false
    this.current = null
    for (const r of pending.resolvers) r.resolve()
    return true
  }

  rejectAll(error: unknown): void {
    const pending = this.current
    this.current = null
    for (const r of pending?.resolvers ?? []) r.reject(error)
  }

  /** `snapshot` is durable. True when it was the newest; a newer pending edit stays pending (B07). */
  acknowledge(snapshot: PendingSave<E>): boolean {
    const fullyAcked = this.current?.seq === snapshot.seq
    if (fullyAcked) this.current = null
    for (const r of snapshot.resolvers) r.resolve()
    // The resolvers were moved to the newer snapshot; drop the ones resolved here.
    if (this.current) this.current.resolvers = this.current.resolvers.filter((r) => !snapshot.resolvers.includes(r))
    return fullyAcked
  }
}

/** The pending save after a new edit: the newest scene, the stronger reason, every waiting promise. */
function nextPending<E extends SceneElement>(
  previous: PendingSave<E> | null,
  seq: number,
  scene: BoardScene<E>,
  request: SaveRequest,
  resolver: PendingSave<E>['resolvers'][number],
): PendingSave<E> {
  const reason = request.reason ?? 'edit'
  const keepPrevious = previous !== null && REASON_PRIORITY[previous.reason] > REASON_PRIORITY[reason]
  return {
    seq,
    scene,
    reason: keepPrevious ? previous.reason : reason,
    label: request.label ?? (keepPrevious ? previous.label : null),
    force: Boolean(request.force || previous?.force),
    fullWrite: Boolean(request.fullWrite || previous?.fullWrite),
    resolvers: [...(previous?.resolvers ?? []), resolver],
  }
}

/** When the next debounced save may start: trailing debounce, maximum wait, minimum interval. */
export class SaveCadence {
  private lastEditAt = 0
  /** When the oldest edit not yet taken by a save was enqueued (maximum wait). */
  private pendingSince: number | null = null
  private lastSaveStartedAt: number | null = null
  private lastSaveMs = 0

  constructor(
    private readonly debounceMs: number,
    private readonly maxWaitMs: number,
    private readonly minIntervalMs: number,
  ) {}

  edited(now: number): void {
    this.lastEditAt = now
    this.pendingSince ??= now
  }

  /** Nothing is pending any more without a save (discarded). */
  cleared(): void {
    this.pendingSince = null
  }

  /** Edits from now on start a new maximum wait. */
  saveStarted(now: number): void {
    this.lastSaveStartedAt = now
    this.pendingSince = null
  }

  saveEnded(durationMs: number): void {
    this.lastSaveMs = durationMs
  }

  nextSaveAt(now: number): number {
    const at = Math.min(this.lastEditAt + this.debounceMs, (this.pendingSince ?? now) + this.maxWaitMs)
    return this.lastSaveStartedAt === null ? at : Math.max(at, this.lastSaveStartedAt + this.interval())
  }

  private interval(): number {
    return Math.min(SAVE_MAX_INTERVAL_MS, Math.max(this.minIntervalMs, 2 * this.lastSaveMs))
  }
}
