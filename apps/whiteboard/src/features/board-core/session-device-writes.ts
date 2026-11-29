/**
 * The device (IndexedDB) writes of one board session, kept in order: the session's view after
 * local or room edits (coalesced by LocalWriteScheduler) and accepted cloud scenes (B11, coalesced:
 * only the newest waiting head is written, after a delay).
 *
 * Each store rewrites the whole record (about a second of main thread at 50,000 elements), so
 * cloud scenes are not written on the open path or once per head under collaboration. Deltas from
 * other tabs arrive every second or so: while they keep coming, cloud scenes are written at most
 * once per interval, like view writes (1 s, or three times the last write when longer, capped at
 * 5 s). View writes, flush and dispose write a waiting cloud scene first.
 */
import type { BoardScene } from './board-session'
import type { SceneElement } from './format'
import type { LocalSceneStore } from './local-scene-store'
import {
  LOCAL_WRITE_MAX_INTERVAL_MS,
  LOCAL_WRITE_MIN_INTERVAL_MS,
  LocalWriteScheduler,
  type LocalWriteSchedulerOptions,
} from './local-write-scheduler'
import type { Clock } from './runtime'

type Base = { revision: number | null }

export interface DeviceWritesHost<E extends SceneElement> {
  local: LocalSceneStore<E>
  clock: Clock
  writeOptions?: Partial<Pick<LocalWriteSchedulerOptions, 'debounceMs' | 'minIntervalMs' | 'maxIntervalMs'>>
  /** The session's current view (what a view write stores). */
  view(): BoardScene<E>
  isDirty(scene: BoardScene<E>): boolean
  /** No cloud scene was ever downloaded for the view: a view write must not mark the record downloaded (B10). */
  notDownloaded(): boolean
  /** A write stored the record; `pending` is its recomputed pending flag. */
  recorded(pending: boolean): void
  /** After each write. */
  settled(): void
}

export class DeviceWrites<E extends SceneElement> {
  private readonly viewWriter: LocalWriteScheduler
  /** A commit the device record has not recorded as its base yet (written with the next view write). */
  private committedBase: Base | null = null
  /** The newest accepted cloud scene not yet stored on the device. */
  private waiting: { scene: BoardScene<E>; revision: number | null } | null = null
  private timer: unknown = null
  private writing: Promise<void> | null = null
  /** When the last cloud scene write started, and how long it took (the interval between writes). */
  private lastCloudWrite: { startedAt: number; durationMs: number } | null = null

  constructor(private readonly host: DeviceWritesHost<E>) {
    this.viewWriter = new LocalWriteScheduler({
      ...host.writeOptions,
      clock: host.clock,
      write: () => this.writeView(),
      onSettled: () => host.settled(),
    })
  }

  /** A view write is queued or running. */
  get busy(): boolean {
    return this.viewWriter.busy
  }

  /** The view changed: write it to the device soon (coalesced). */
  requestViewWrite(): void {
    this.viewWriter.request()
  }

  /** Writes the view now; resolves when no view write is queued or running. */
  flushView(): Promise<void> {
    return this.viewWriter.flush()
  }

  /** A cloud commit: the next view write records it as the record's base (no read and rewrite per commit). */
  noteCommit(revision: number | null): void {
    this.committedBase = { revision }
  }

  /** Stores an accepted cloud scene `delayMs` from now (only the newest one waiting is written). */
  scheduleCloudScene(scene: BoardScene<E>, revision: number | null, delayMs: number): void {
    this.waiting = { scene, revision }
    if (this.writing || this.timer != null) return
    this.armCloudWrite(delayMs)
  }

  /** The write starts `delayMs` from now, but not before the interval since the last one ends. */
  private armCloudWrite(delayMs: number): void {
    const last = this.lastCloudWrite
    const min = this.host.writeOptions?.minIntervalMs ?? LOCAL_WRITE_MIN_INTERVAL_MS
    const max = this.host.writeOptions?.maxIntervalMs ?? LOCAL_WRITE_MAX_INTERVAL_MS
    const interval = last ? Math.min(Math.max(min, 3 * last.durationMs), max) : 0
    const notBefore = last ? last.startedAt + interval - this.host.clock.now() : 0
    this.timer = this.host.clock.setTimeout(
      () => {
        this.timer = null
        void this.writeCloudScenes(false)
      },
      Math.max(delayMs, notBefore),
    )
  }

  /** flush/dispose: a waiting cloud scene goes to the device now (with the view if a write is queued). */
  flush(): Promise<void> {
    return this.viewWriter.busy ? this.viewWriter.flush() : this.writeCloudScenes()
  }

  /** No new view writes are accepted; queued ones still complete. */
  close(): void {
    this.viewWriter.close()
  }

  private async writeView(): Promise<void> {
    if (this.writing) await this.writing // device writes stay in order
    // A cloud scene still waiting is part of the view (applyRemote/load merged it): this write stores
    // it too, as the record's new base.
    const waiting = this.takeWaiting()
    const base = newerBase(this.committedBase, waiting && { revision: waiting.revision })
    try {
      const record = await this.host.local.writeLocalEdit(this.host.view(), {
        isDirty: (scene) => this.host.isDirty(scene),
        downloaded: base ? true : !this.host.notDownloaded(),
        base: base ?? undefined,
      })
      if (base && newerBase(this.committedBase, base) === base) this.committedBase = null
      this.host.recorded(record.pending)
    } catch (error) {
      console.error('[board-core] local save failed', error)
    }
  }

  private takeWaiting(): { scene: BoardScene<E>; revision: number | null } | null {
    const waiting = this.waiting
    this.waiting = null
    this.clearTimer()
    return waiting
  }

  private clearTimer(): void {
    if (this.timer == null) return
    this.host.clock.clearTimeout(this.timer)
    this.timer = null
  }

  /** `drain` (flush, dispose): write until nothing waits. Otherwise one write; a newer scene waits its interval. */
  private writeCloudScenes(drain = true): Promise<void> {
    this.clearTimer()
    if (this.writing) return drain ? this.writing.then(() => this.writeCloudScenes(true)) : this.writing
    if (!this.waiting) return Promise.resolve()
    this.writing = this.writeWaitingCloudScenes(drain).finally(() => {
      this.writing = null
      if (this.waiting && this.timer == null) this.armCloudWrite(0)
    })
    return this.writing
  }

  private async writeWaitingCloudScenes(drain: boolean): Promise<void> {
    do {
      const { scene, revision } = this.waiting!
      this.waiting = null
      const startedAt = this.host.clock.now()
      try {
        const record = await this.host.local.writeCloudScene(scene, revision, (s) => this.host.isDirty(s))
        this.host.recorded(record.pending)
      } catch (error) {
        console.error('[board-core] local save of the cloud scene failed', error)
      }
      this.lastCloudWrite = { startedAt, durationMs: this.host.clock.now() - startedAt }
      this.host.settled()
    } while (drain && this.waiting)
  }
}

/** The newer of two recorded bases (a null revision is the oldest). */
function newerBase(a: Base | null, b: Base | null): Base | null {
  if (!a || !b) return a ?? b
  return (b.revision ?? 0) > (a.revision ?? 0) ? b : a
}
