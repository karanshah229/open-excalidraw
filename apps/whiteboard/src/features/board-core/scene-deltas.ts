/**
 * Pending deltas as readers apply them (delta saves, docs/rework/delta-saves-design.md §2.2, §4.1,
 * §4.5): a board's scene is its base object merged LWW with every delta in
 * `sceneHeads/{id}/deltas`.
 *
 * `foldDeltas` mirrors the server's `foldDeltas` (functions/src/v2/merge.ts), which compaction
 * writes, so a reader shows what the next compacted base will hold: elements by LWW, a newer delta
 * winning identical stamps (and any delta winning them over the base); appState keys from the
 * newest delta that carries them; file metadata from the newest delta that names the file. Unlike
 * compaction it prunes no tombstones: that stays a save-time step (composeSceneObject). Both keep
 * elements in fractional index order: an out-of-order scene is re-indexed, and so re-versioned, by
 * Excalidraw on open (dev stress 2026-11-30: every element of a base + deltas board bumped).
 *
 * `compactDeltas` builds the object a compaction head points at from the deltas it folded, element
 * order included, so a tab that holds exactly those deltas adopts the head without a download
 * (§4.5; `DeltaSet.folded` decides when it does).
 *
 * Imported statically: the first page needs it (workspace thumbnails go through `readHeadScene`),
 * and a lazy chunk measured larger in the initial load (it split `format` and `merge` into chunks
 * of their own).
 */
import type { SceneDeltaRecord } from './cloud-backend'
import {
  SCENE_FORMAT_VERSION,
  TOMBSTONE_HORIZON_MS,
  decodeDeltaBody,
  isFileId,
  pickPersistedAppState,
  type SceneDeltaBody,
  type SceneElement,
  type SceneFileMetadata,
  type SceneObject,
} from './format'
import { compareCodeUnits, inFractionalIndexOrder, orderByFractionalIndex, referencedFileIds, winsOver } from './merge'

export interface SceneDelta<E extends SceneElement = SceneElement> {
  id: string
  /** Server `createdAt` in ms: the fold order. */
  createdAt: number
  body: SceneDeltaBody<E>
}

/**
 * Decodes delta records. Bodies are at most MAX_DELTA_BODY_BYTES, below the size that is decoded
 * off the main thread for base objects (scene-decode.ts), so they decode here. A body that cannot
 * be decoded is skipped with a warning: the rest of the board stays readable (compaction refuses
 * to fold such a board, so the delta is not lost either).
 */
export async function decodeDeltas<E extends SceneElement>(
  records: readonly SceneDeltaRecord[],
): Promise<SceneDelta<E>[]> {
  const decoded = await Promise.all(
    records.map(async (record): Promise<SceneDelta<E> | null> => {
      try {
        const body = (await decodeDeltaBody(record.body)) as SceneDeltaBody<E>
        return { id: record.id, createdAt: record.createdAt, body }
      } catch (error) {
        console.warn(`[board-core] delta ${record.id} cannot be decoded; skipped`, error)
        return null
      }
    }),
  )
  return decoded.filter((delta): delta is SceneDelta<E> => delta !== null)
}

/** Oldest first; equal times by id, the order compaction folds in. */
const byCreatedThenId = (a: SceneDelta, b: SceneDelta): number =>
  a.createdAt === b.createdAt ? compareCodeUnits(a.id, b.id) : a.createdAt - b.createdAt

/**
 * The base with `deltas` folded in, in fractional index order (`orderByFractionalIndex`): elements
 * keep the base's position, new ones are appended, and the result follows `index`, so the editor's
 * `restoreElements` re-indexes (and re-versions) nothing on open. Without deltas: the base itself,
 * re-ordered only when it is out of index order (a base an older compactor wrote).
 */
export function foldDeltas<E extends SceneElement>(
  base: SceneObject<E>,
  deltas: Iterable<SceneDelta<E>>,
): SceneObject<E> {
  const ordered = [...deltas].sort(byCreatedThenId)
  if (!ordered.length) return inIndexOrder(base)
  const merged = baseWinners(base.elements)
  for (const { body } of ordered) for (const element of body.elements) applyDeltaElement(merged, element)
  return withMetadata(base, ordered, orderByFractionalIndex([...merged.values()]), base.formatVersion)
}

/** The base itself, re-ordered only when it is out of index order (a base an older compactor wrote). */
function inIndexOrder<E extends SceneElement>(base: SceneObject<E>): SceneObject<E> {
  return inFractionalIndexOrder(base.elements) ? base : { ...base, elements: orderByFractionalIndex(base.elements) }
}

/** The base's elements by id; a repeated id keeps the copy that wins. */
function baseWinners<E extends SceneElement>(elements: readonly E[]): Map<string, E> {
  const winners = new Map<string, E>()
  for (const element of elements)
    if (element?.id && winsOver(element, winners.get(element.id))) winners.set(element.id, element)
  return winners
}

/** A delta element wins identical stamps over what is held (a later delta, or the base), as in the server fold. */
function applyDeltaElement<E extends SceneElement>(winners: Map<string, E>, element: E | null | undefined): void {
  if (!element?.id) return
  const current = winners.get(element.id)
  if (!current || !winsOver(current, element)) winners.set(element.id, element)
}

/** One delta as mergeElements seeds it: a repeated id keeps its last copy. */
function lastCopies<E extends SceneElement>(elements: readonly E[]): E[] {
  const copies = new Map<string, E>()
  for (const element of elements) if (element?.id) copies.set(element.id, element)
  return [...copies.values()]
}

/** The server fold's merge order: the newest delta's ids first, then older deltas', then the base's. */
function compactionOrder<E extends SceneElement>(base: SceneObject<E>, ordered: readonly SceneDelta<E>[]): Set<string> {
  const order = new Set<string>()
  for (let index = ordered.length - 1; index >= 0; index--)
    for (const element of ordered[index].body.elements) if (element?.id) order.add(element.id)
  for (const element of base.elements) if (element?.id) order.add(element.id)
  return order
}

/**
 * The object compaction writes for `base` and exactly the deltas it folded (the server's
 * `foldDeltas`), element order included: there each delta goes in front of the running result, so
 * the newest delta's elements come first, then older deltas', then the base's; then the result is
 * put in fractional index order (`orderByFractionalIndex`, which leaves a scene with an unkeyed
 * element in that merge order). Prunes no
 * tombstone: adopt it only when the server pruned none (`prunableTombstone`).
 */
export function compactDeltas<E extends SceneElement>(
  base: SceneObject<E>,
  deltas: readonly SceneDelta<E>[],
): SceneObject<E> {
  const ordered = [...deltas].sort(byCreatedThenId)
  const winners = baseWinners(base.elements)
  for (const { body } of ordered) for (const element of lastCopies(body.elements)) applyDeltaElement(winners, element)
  const order = compactionOrder(base, ordered)
  return withMetadata(
    base,
    ordered,
    orderByFractionalIndex(Array.from(order, (id) => winners.get(id)!)),
    SCENE_FORMAT_VERSION,
  )
}

/**
 * A tombstone the server's fold may have pruned: past the horizon by a clock up to `nowBoundMs`
 * (an upper bound of the compactor's clock).
 */
export function prunableTombstone(elements: readonly SceneElement[], nowBoundMs: number): boolean {
  const cutoff = nowBoundMs - TOMBSTONE_HORIZON_MS
  return elements.some(
    (element) => element.isDeleted && typeof element.updated === 'number' && element.updated < cutoff,
  )
}

/** appState, file metadata and file ids of a fold, derived as the server derives them. */
function withMetadata<E extends SceneElement>(
  base: SceneObject<E>,
  ordered: readonly SceneDelta<E>[],
  elements: E[],
  formatVersion: SceneObject<E>['formatVersion'],
): SceneObject<E> {
  const appState = { ...base.appState }
  const known: Record<string, SceneFileMetadata> = { ...base.files }
  for (const { body } of ordered) {
    if (body.appState) Object.assign(appState, pickPersistedAppState(body.appState as Record<string, unknown>))
    for (const [id, meta] of Object.entries(body.files)) known[id] = toMetadata(id, meta)
  }
  const fileIds = referencedFileIds(elements).filter((id) => known[id] && isFileId(id))
  const files = Object.fromEntries(fileIds.map((id) => [id, known[id]]))
  return { formatVersion, elements, appState, files, fileIds }
}

/** Metadata only, as the server's `toFileMetadata` keeps it. */
function toMetadata(id: string, value: unknown): SceneFileMetadata {
  const { dataURL: _dataURL, storagePath: _storagePath, ...rest } = (value ?? {}) as Record<string, unknown>
  return { ...rest, id } as SceneFileMetadata
}

/** `base` holds `element`: an equal or newer copy, or no copy of a tombstone (compaction prunes old ones). */
const held = (element: SceneElement, copy: SceneElement | undefined): boolean =>
  copy ? !winsOver(element, copy) : Boolean(element.isDeleted)

interface Entry<E extends SceneElement> {
  delta: SceneDelta<E>
  seq: number
  /** `createdAt` came from the server (false: this tab's clock, until `retime`). */
  serverTime: boolean
}

/**
 * The deltas a live reader has applied. A delta deleted on the server (compaction folded it into a
 * newer base) keeps its content here until a base this reader adopted holds it: the deletion and
 * the compacted head arrive in either order, and neither may remove anything from the scene.
 */
export class DeltaSet<E extends SceneElement = SceneElement> {
  private readonly deltas = new Map<string, Entry<E>>()
  private readonly deleted = new Set<string>()
  /**
   * Deltas a base held here contains. Deltas never change, so one listed again (a list read that
   * started before the compaction deleted it) adds nothing and is not applied again.
   */
  private readonly forgotten = new Set<string>()
  private seq = 0

  get size(): number {
    return this.deltas.size
  }

  has(id: string): boolean {
    return this.deltas.has(id) || this.forgotten.has(id)
  }

  /** A mark for `sync`: deltas added after it are newer than a list read started now. */
  mark(): number {
    return this.seq
  }

  /**
   * Adds the deltas not known yet and returns them. `serverTime` false: this tab's own delta, timed
   * by its clock until the listener delivers it (`retime`).
   */
  add(deltas: readonly SceneDelta<E>[], serverTime = true): SceneDelta<E>[] {
    const fresh: SceneDelta<E>[] = []
    for (const delta of deltas) {
      if (this.has(delta.id)) continue
      this.deltas.set(delta.id, { delta, seq: ++this.seq, serverTime })
      fresh.push(delta)
    }
    return fresh
  }

  /**
   * Server times for known deltas: our own delta is added at commit with the local clock (delta
   * saves) and takes its `createdAt` when the listener or a list read delivers it, so the fold
   * order (appState) matches the server's.
   */
  retime(records: readonly { id: string; createdAt: number }[]): void {
    for (const record of records) {
      const entry = this.deltas.get(record.id)
      if (!entry) continue
      if (entry.delta.createdAt !== record.createdAt) entry.delta = { ...entry.delta, createdAt: record.createdAt }
      entry.serverTime = true
    }
  }

  /** Deleted on the server (compaction). */
  markDeleted(ids: readonly string[]): void {
    for (const id of ids) if (this.deltas.has(id)) this.deleted.add(id)
  }

  /**
   * A complete list read from the server, started at `mark`: known deltas missing from it were
   * deleted meanwhile (one added after the mark may simply be newer than the list). Returns the
   * deltas that were new.
   */
  sync(listed: readonly SceneDelta<E>[], mark: number): SceneDelta<E>[] {
    const ids = new Set(listed.map((delta) => delta.id))
    for (const [id, entry] of this.deltas) if (entry.seq <= mark && !ids.has(id)) this.deleted.add(id)
    return this.add(listed)
  }

  /**
   * The deltas that a compaction head folding `count` deltas created at or before `throughMs` would
   * have folded, judged from this set; null when the count differs (the new base is downloaded).
   * Only a candidate: the caller compares their ids with the head's `foldedDigest`. A delta still on
   * this tab's clock is left out: had the compactor folded it, the count or the digest differs.
   */
  folded(count: number, throughMs: number): SceneDelta<E>[] | null {
    const folded: SceneDelta<E>[] = []
    for (const { delta, serverTime } of this.deltas.values())
      if (serverTime && delta.createdAt <= throughMs) folded.push(delta)
    return folded.length === count ? folded : null
  }

  /** Forgets deltas folded into a base built here from them (`compactDeltas`): it holds them exactly. */
  remove(deltas: readonly SceneDelta<E>[]): void {
    for (const { id } of deltas) this.forget(id)
  }

  /** Forgets deleted deltas whose content `base` holds: dropping them changes nothing then. */
  prune(base: SceneObject<E>): void {
    if (!this.deleted.size) return
    const copies = new Map<string, SceneElement>(base.elements.map((element) => [element.id, element]))
    const deltaOf = (id: string) => this.deltas.get(id)?.delta
    // Oldest first: an older delta's appState key is held while a newer delta setting it is still here.
    const ids = [...this.deleted].sort((a, b) => {
      const first = deltaOf(a)
      const second = deltaOf(b)
      return first && second ? byCreatedThenId(first, second) : 0
    })
    for (const id of ids) {
      const delta = deltaOf(id)
      if (delta && !delta.body.elements.every((element) => held(element, copies.get(element.id)))) continue
      if (delta && !this.appStateHeld(delta, base)) continue
      this.forget(id)
    }
  }

  private forget(id: string): void {
    this.deltas.delete(id)
    this.deleted.delete(id)
    this.forgotten.add(id)
  }

  /** Each appState key of `delta` is in `base` with its value, or a newer delta here sets it anyway. */
  private appStateHeld(delta: SceneDelta<E>, base: SceneObject<E>): boolean {
    const state = pickPersistedAppState(delta.body.appState as Record<string, unknown> | undefined)
    return Object.entries(state).every(
      ([key, value]) =>
        (base.appState as Record<string, unknown>)[key] === value ||
        [...this.deltas.values()].some(
          ({ delta: other }) =>
            byCreatedThenId(other, delta) > 0 &&
            (other.body.appState as Record<string, unknown> | undefined)?.[key] !== undefined,
        ),
    )
  }

  fold(base: SceneObject<E>): SceneObject<E> {
    return foldDeltas(
      base,
      Array.from(this.deltas.values(), (entry) => entry.delta),
    )
  }
}
