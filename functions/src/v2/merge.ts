/**
 * Server port of the client's element merge (apps/whiteboard/src/features/board-core/merge.ts):
 * `mergeElements`, `pruneTombstones` and `referencedFileIds` must give the client's results, which
 * tests/v2-backend/merge-contract.test.mjs checks on randomized inputs. Pure: no Firebase imports.
 *
 * - LWW: higher `version` wins; on a tie the lower `versionNonce` wins; identical stamps keep the
 *   element seen first.
 * - `foldDeltas` is what compaction writes: the base, then every delta in `createdAt` order, composed
 *   exactly like the client's `composeSceneObject` (cloud-object.ts) composes a full write.
 */
import {
  FORMAT_VERSION,
  compareCodeUnits,
  isFileId,
  pickPersistedAppState,
  TOMBSTONE_HORIZON_MS,
  toFileMetadata,
  type SceneDeltaBody,
  type SceneElement,
  type SceneFileMetadata,
  type SceneObject,
} from './format.js'

export interface VersionStamp {
  version: number
  versionNonce: number
}

/** >0 when `a` beats `b`, <0 when `b` beats `a`, 0 when identical stamps. */
export function compareStamps(a: VersionStamp, b: VersionStamp): number {
  const av = Number(a.version ?? 0)
  const bv = Number(b.version ?? 0)
  if (av !== bv) return av > bv ? 1 : -1
  const an = Number(a.versionNonce ?? 0)
  const bn = Number(b.versionNonce ?? 0)
  if (an === bn) return 0
  return an < bn ? 1 : -1
}

/** True when `candidate` should replace `current` (absent current: always). */
export function winsOver(candidate: VersionStamp, current: VersionStamp | null | undefined): boolean {
  if (!current) return true
  return compareStamps(candidate, current) > 0
}

const stampOf = (element: SceneElement): VersionStamp => element as unknown as VersionStamp

/** Per-element LWW merge. Order: `local` order first, then remote-only elements in remote order. */
export function mergeElements<E extends SceneElement>(local: readonly E[] = [], remote: readonly E[] = []): E[] {
  const merged = new Map<string, E>()
  for (const element of local) if (element?.id) merged.set(element.id, element)
  for (const element of remote) {
    const current = element?.id ? merged.get(element.id) : undefined
    if (element?.id && winsOver(stampOf(element), current && stampOf(current))) merged.set(element.id, element)
  }
  return Array.from(merged.values())
}

type Indexed = { id: string; index?: unknown }

/** Fractional index order, then id (code-unit order). */
function compareByIndex(a: Indexed, b: Indexed): number {
  const ai = a.index as string
  const bi = b.index as string
  if (ai !== bi) return ai < bi ? -1 : 1
  return compareCodeUnits(a.id, b.id)
}

/**
 * The client's `orderByFractionalIndex`: elements in fractional `index` order (then id), or in their
 * own order when any element lacks a string key. Excalidraw re-indexes, and so re-versions, every
 * element that is out of index order with the array when a scene is opened, so a compacted base
 * keeps index order.
 */
export function orderByFractionalIndex<E extends Indexed>(elements: readonly E[]): E[] {
  if (!elements.every((element) => typeof element.index === 'string')) return [...elements]
  let sorted = true
  for (let i = 1; i < elements.length && sorted; i++) sorted = compareByIndex(elements[i - 1], elements[i]) <= 0
  return sorted ? [...elements] : [...elements].sort(compareByIndex)
}

/** Drops tombstones whose `updated` is older than the horizon; an undated tombstone is kept. */
export function pruneTombstones<E extends SceneElement>(
  elements: readonly E[],
  now: number,
  horizonMs: number = TOMBSTONE_HORIZON_MS,
): E[] {
  const cutoff = now - horizonMs
  return elements.filter(
    (element) => !(element.isDeleted && typeof element.updated === 'number' && element.updated < cutoff),
  )
}

/** File ids referenced by any element, including tombstones (undo keeps images; B82). */
export function referencedFileIds(elements: readonly SceneElement[]): string[] {
  const ids = new Set<string>()
  for (const element of elements) if (typeof element.fileId === 'string' && element.fileId) ids.add(element.fileId)
  return Array.from(ids).sort(compareCodeUnits)
}

export type FoldableDelta = { id: string; createdAtMs: number; body: SceneDeltaBody }

/** Oldest first; equal times by id, so every compactor folds in the same order. */
const byCreatedThenId = (a: FoldableDelta, b: FoldableDelta) =>
  a.createdAtMs === b.createdAtMs ? compareCodeUnits(a.id, b.id) : a.createdAtMs - b.createdAtMs

/**
 * The base with `deltas` folded in: elements by LWW, the newest delta's appState keys win, file
 * metadata from the newest delta that carries it (else the base), tombstones past the horizon
 * pruned, and only referenced files kept (as composeSceneObject does for a full write); elements
 * in fractional index order (`orderByFractionalIndex`).
 */
export function foldDeltas(base: SceneObject, deltas: readonly FoldableDelta[], nowMs: number): SceneObject {
  let elements = base.elements
  let appState: Record<string, unknown> = { ...base.appState }
  const known: Record<string, SceneFileMetadata> = { ...base.files }
  for (const delta of [...deltas].sort(byCreatedThenId)) {
    // Delta first, as composeSceneObject puts the saved scene before the base: on identical stamps
    // the newer write is kept.
    elements = mergeElements(delta.body.elements, elements)
    if (delta.body.appState) appState = { ...appState, ...pickPersistedAppState(delta.body.appState) }
    for (const [id, meta] of Object.entries(delta.body.files)) known[id] = toFileMetadata(id, meta)
  }
  elements = orderByFractionalIndex(pruneTombstones(elements, nowMs))
  // isFileId: an id the object format cannot hold would make every later compaction fail.
  const fileIds = referencedFileIds(elements).filter((id) => known[id] && isFileId(id))
  const files = Object.fromEntries(fileIds.map((id) => [id, known[id]]))
  return { formatVersion: FORMAT_VERSION, elements, appState, files, fileIds }
}
