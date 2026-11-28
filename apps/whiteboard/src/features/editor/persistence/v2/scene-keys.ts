/**
 * Element bookkeeping of the editor seam (scene-adapter.ts): the scene this tab last saw (for
 * vanished-element tombstones, B01) and fractional keys Excalidraw re-assigned on this canvas only.
 */
import { canonicalStringify } from '../../../board-core/merge'

type Stamp = { version: number; versionNonce: number; updated: unknown }

/**
 * True while the user is in the middle of a gesture (drawing, dragging, resizing, rotating,
 * typing). `updateScene` with remote elements at that moment drops Excalidraw's in-progress
 * element, so remote applies wait for the gesture to finish (they are merged LWW then).
 */
export function isGestureActive(appState: Record<string, any> | null | undefined): boolean {
  if (!appState) return false
  return Boolean(
    appState.newElement ||
    appState.multiElement ||
    appState.resizingElement ||
    appState.editingTextElement ||
    appState.editingLinearElement ||
    appState.selectedElementsAreBeingDragged ||
    appState.isResizing ||
    appState.isRotating ||
    appState.cursorButton === 'down',
  )
}

/** Fractional index order, then id (code-unit order). */
function compareByIndex(a: { id: string; index?: unknown }, b: { id: string; index?: unknown }): number {
  const ai = a.index as string
  const bi = b.index as string
  if (ai !== bi) return ai < bi ? -1 : 1
  if (a.id === b.id) return 0
  return a.id < b.id ? -1 : 1
}

/**
 * Excalidraw orders elements by their fractional `index`. A merged array that is out of index
 * order makes Excalidraw re-index (and re-version) elements on `updateScene`, which each client
 * does differently: the versions then churn and peers diverge. Keep the merge in index order.
 */
export function orderByFractionalIndex<E extends { id: string; index?: unknown }>(elements: E[]): E[] {
  if (!elements.every((element) => typeof element.index === 'string')) return elements
  // Usually already in order (the canvas plus a few appended remote elements): one linear check
  // instead of an O(n log n) sort of the whole scene per remote update (big boards, item 11).
  let sorted = true
  for (let i = 1; i < elements.length && sorted; i++) sorted = compareByIndex(elements[i - 1], elements[i]) <= 0
  return sorted ? [...elements] : [...elements].sort(compareByIndex)
}

const NOT_CONTENT = new Set(['index', 'version', 'versionNonce', 'updated'])

/** True when `next` differs from `previous` only in its key and stamp (a re-index). */
function onlyKeyChanged(previous: Record<string, unknown>, next: Record<string, unknown>): boolean {
  for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
    if (NOT_CONTENT.has(key) || sameValue(previous[key], next[key])) continue
    return false
  }
  return true
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  return canonicalStringify(a) === canonicalStringify(b)
}

/** The scene this tab last saw (rendered or applied), by id. */
export class KnownScene {
  private known = new Map<string, any>()

  get(id: string): any {
    return this.known.get(id)
  }

  /**
   * Updated in place: a frame costs one lookup per element instead of a new map over the whole
   * scene (big boards, backlog item 11). Rebuilt only when ids vanished or repeat.
   */
  remember(elements: readonly any[]): void {
    for (const element of elements) if (this.known.get(element.id) !== element) this.known.set(element.id, element)
    if (this.known.size !== elements.length) this.known = new Map(elements.map((element) => [element.id, element]))
  }

  /** Elements known before but missing now (reset, programmatic replace) become deletions (B01). */
  withTombstones(elements: readonly any[], stamp: () => { versionNonce: number; updated: number }): any[] {
    // Nothing vanished when every known id is still present (the usual frame): no set over the scene.
    let present = 0
    for (const element of elements) if (this.known.has(element.id)) present++
    if (present === this.known.size) return [...elements]
    const tombstones = this.vanished(elements).map((element) => ({
      ...element,
      isDeleted: true,
      version: Number(element.version ?? 0) + 1,
      ...stamp(),
    }))
    return tombstones.length ? [...elements, ...tombstones] : [...elements]
  }

  /** Known live elements missing from `elements`. */
  private vanished(elements: readonly any[]): any[] {
    const ids = new Set(elements.map((element) => element.id))
    return [...this.known.values()].filter((element) => !ids.has(element.id) && !element.isDeleted)
  }
}

/**
 * A key Excalidraw gave an element on this canvas only. Two clients that append at the same time
 * get the same fractional key; when the merge brings both together Excalidraw re-indexes one of
 * them (`syncInvalidIndices` inside `updateScene`, and `restoreElements` on load) through
 * `mutateElement`, which also bumps `version` and `versionNonce`. Saved or broadcast, that bump
 * is a new version nobody authored: it inflates versions, churns the room, and under LWW it can
 * tie or beat the author's deletion and resurrect the element (dev stress 2026-11-27, finding 3).
 * So the re-index stays local: the element keeps its persisted stamp on the canvas, and the
 * session is given the persisted key. A later real edit (a new stamp) carries the local key.
 */
interface LocalKey {
  version: number
  versionNonce: number
  /** The key the element has in the session, head and room. */
  index: unknown
  /** Cached session copy (persisted key) of `source`. */
  source?: object
  copy?: any
}

/** Elements whose canvas key is a local re-index (see `LocalKey`), by id. */
export class LocalKeys {
  private readonly keys = new Map<string, LocalKey>()

  /**
   * Excalidraw re-indexed `element` in place (version, nonce and `updated` bumped): put the stamp
   * back and remember the persisted key. Runs before Excalidraw renders or snapshots the scene.
   */
  keepLocal(element: any, stamp: Stamp, index: unknown): void {
    const previous = this.keys.get(element.id)
    const sameStamp = previous?.version === stamp.version && previous.versionNonce === stamp.versionNonce
    const persisted = sameStamp ? previous.index : index
    element.version = stamp.version
    element.versionNonce = stamp.versionNonce
    element.updated = stamp.updated
    if (element.index === persisted) this.keys.delete(element.id)
    else this.keys.set(element.id, { version: stamp.version, versionNonce: stamp.versionNonce, index: persisted })
  }

  /** The scene as the session knows it: locally re-indexed elements carry their persisted key. */
  persisted(elements: readonly any[]): any[] {
    if (!this.keys.size) return elements as any[]
    return elements.map((element) => this.persistedCopy(element))
  }

  private persistedCopy(element: any): any {
    const local = this.keys.get(element.id)
    if (!local) return element
    if (element.version !== local.version || element.versionNonce !== local.versionNonce) {
      this.keys.delete(element.id) // edited (or replaced) since: a real edit carries the canvas key
      return element
    }
    if (element.index === local.index) return element
    if (local.source !== element) {
      local.source = element
      local.copy = { ...element, index: local.index }
    }
    return local.copy
  }

  /** Load (`restoreElements`) re-indexes duplicate keys too; before any interaction, keep those local. */
  keepLoadReindex(elements: readonly any[], known: KnownScene): void {
    for (const element of elements) {
      const before = known.get(element.id)
      if (isLoadReindex(before, element)) this.keepLocal(element, before, before.index)
    }
  }
}

function isLoadReindex(before: any, element: any): boolean {
  if (!before || before === element || before.index === element.index) return false
  if (before.version === element.version && before.versionNonce === element.versionNonce) return false
  return onlyKeyChanged(before, element)
}
