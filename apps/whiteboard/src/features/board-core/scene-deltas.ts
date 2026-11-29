/**
 * Pending deltas as readers apply them (delta saves, docs/rework/delta-saves-design.md §2.2, §4.1,
 * §4.5): a board's scene is its base object merged LWW with every delta in
 * `sceneHeads/{id}/deltas`.
 *
 * `foldDeltas` mirrors the server's `foldDeltas` (functions/src/v2/merge.ts), which compaction
 * writes, so a reader shows what the next compacted base will hold: elements by LWW, a newer delta
 * winning identical stamps (and any delta winning them over the base); appState keys from the
 * newest delta that carries them; file metadata from the newest delta that names the file. Unlike
 * compaction it prunes no tombstones: that stays a save-time step (composeSceneObject).
 *
 * Imported statically: the first page needs it (workspace thumbnails go through `readHeadScene`),
 * and a lazy chunk measured larger in the initial load (it split `format` and `merge` into chunks
 * of their own).
 */
import type { SceneDeltaRecord } from './cloud-backend'
import {
  decodeDeltaBody,
  isFileId,
  pickPersistedAppState,
  type SceneDeltaBody,
  type SceneElement,
  type SceneFileMetadata,
  type SceneObject,
} from './format'
import { compareCodeUnits, mergeElements, referencedFileIds, winsOver } from './merge'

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

/** The base with `deltas` folded in; the base itself when there are none. */
export function foldDeltas<E extends SceneElement>(
  base: SceneObject<E>,
  deltas: Iterable<SceneDelta<E>>,
): SceneObject<E> {
  const ordered = [...deltas].sort(byCreatedThenId)
  if (!ordered.length) return base
  const winners = new Map<string, E>()
  const appState = { ...base.appState }
  const known: Record<string, SceneFileMetadata> = { ...base.files }
  for (const { body } of ordered) {
    // A later delta wins identical stamps: the server folds each delta in front of the running result.
    for (const element of body.elements) {
      const current = winners.get(element.id)
      if (!current || !winsOver(current, element)) winners.set(element.id, element)
    }
    if (body.appState) Object.assign(appState, pickPersistedAppState(body.appState as Record<string, unknown>))
    for (const [id, meta] of Object.entries(body.files)) known[id] = toMetadata(id, meta)
  }
  // Delta winners first: on identical stamps a delta beats the base, as in the server fold.
  const elements = mergeElements([...winners.values()], base.elements)
  const fileIds = referencedFileIds(elements).filter((id) => known[id] && isFileId(id))
  const files = Object.fromEntries(fileIds.map((id) => [id, known[id]]))
  return { formatVersion: base.formatVersion, elements, appState, files, fileIds }
}

/** Metadata only, as the server's `toFileMetadata` keeps it. */
function toMetadata(id: string, value: unknown): SceneFileMetadata {
  const { dataURL: _dataURL, storagePath: _storagePath, ...rest } = (value ?? {}) as Record<string, unknown>
  return { ...rest, id } as SceneFileMetadata
}

/** `base` holds `element`: an equal or newer copy, or no copy of a tombstone (compaction prunes old ones). */
const held = (element: SceneElement, copy: SceneElement | undefined): boolean =>
  copy ? !winsOver(element, copy) : Boolean(element.isDeleted)

/**
 * The deltas a live reader has applied. A delta deleted on the server (compaction folded it into a
 * newer base) keeps its content here until a base this reader adopted holds it: the deletion and
 * the compacted head arrive in either order, and neither may remove anything from the scene.
 */
export class DeltaSet<E extends SceneElement = SceneElement> {
  private readonly deltas = new Map<string, { delta: SceneDelta<E>; seq: number }>()
  private readonly deleted = new Set<string>()
  private seq = 0

  get size(): number {
    return this.deltas.size
  }

  has(id: string): boolean {
    return this.deltas.has(id)
  }

  /** A mark for `sync`: deltas added after it are newer than a list read started now. */
  mark(): number {
    return this.seq
  }

  /** Adds the deltas not known yet and returns them. */
  add(deltas: readonly SceneDelta<E>[]): SceneDelta<E>[] {
    const fresh: SceneDelta<E>[] = []
    for (const delta of deltas) {
      if (this.deltas.has(delta.id)) continue
      this.deltas.set(delta.id, { delta, seq: ++this.seq })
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
      if (entry && entry.delta.createdAt !== record.createdAt)
        entry.delta = { ...entry.delta, createdAt: record.createdAt }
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

  /** Forgets deleted deltas whose content `base` holds: dropping them changes nothing then. */
  prune(base: SceneObject<E>): void {
    if (!this.deleted.size) return
    const copies = new Map<string, SceneElement>(base.elements.map((element) => [element.id, element]))
    for (const id of this.deleted) {
      const delta = this.deltas.get(id)?.delta
      if (delta && !delta.body.elements.every((element) => held(element, copies.get(element.id)))) continue
      if (delta && !this.appStateHeld(delta, base)) continue
      this.deltas.delete(id)
      this.deleted.delete(id)
    }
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
