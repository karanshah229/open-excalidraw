/**
 * Content-based dirtiness: is there anything in a scene the persisted head does
 * not already have? Transport-only differences (versions, nonces, `updated`)
 * are not edits (B35), and undoing back to the committed scene is clean (B66).
 * Signatures are cached per element object (Excalidraw elements are immutable).
 */
import type { BoardScene } from './board-session'
import { pickPersistedAppState, type PersistedAppState, type SceneElement } from './format'
import { canonicalStringify, contentSignature, surelySameContent, winsOver } from './merge'

export class SceneContentTracker {
  private readonly signatures = new WeakMap<object, string>()
  private baseRef: readonly SceneElement[] | null = null
  private baseById = new Map<string, SceneElement>()

  signature(element: SceneElement): string {
    let signature = this.signatures.get(element)
    if (signature === undefined) {
      signature = contentSignature(element)
      this.signatures.set(element, signature)
    }
    return signature
  }

  private index(base: readonly SceneElement[]): Map<string, SceneElement> {
    if (this.baseRef !== base) {
      this.baseRef = base
      this.baseById = new Map(base.map((element) => [element.id, element]))
    }
    return this.baseById
  }

  /** Elements that are local edits relative to `base` (newer and different content). */
  dirtyElements<E extends SceneElement>(elements: readonly E[], base: readonly SceneElement[]): E[] {
    return elements.filter((element) => this.isElementDirty(element, base))
  }

  /** One element is a local edit relative to `base` (newer and different content). */
  isElementDirty(element: SceneElement, base: readonly SceneElement[]): boolean {
    const persisted = this.index(base).get(element.id)
    if (!persisted) return !element.isDeleted // a never-persisted tombstone has nothing to persist
    if (!winsOver(element, persisted)) return false // the head is newer: not our edit
    // Same version, other nonce, and this copy wins the tie: save it even when the content is the
    // same, so the saved board holds the copy every tab shows (stress 2026-12-06: two concurrent
    // edits to one version left the losing stamp saved). A version bump with the same content
    // (a re-index on open) has a higher version and stays clean below.
    if (Number(element.version ?? 0) === Number(persisted.version ?? 0)) return true
    return !surelySameContent(element, persisted) && this.signature(element) !== this.signature(persisted)
  }

  isAppStateDirty(appState: BoardScene['appState'], baseAppState: PersistedAppState): boolean {
    const picked = pickPersistedAppState(appState as Record<string, unknown>)
    return canonicalStringify({ ...baseAppState, ...picked }) !== canonicalStringify(baseAppState)
  }

  isDirty(scene: BoardScene, base: readonly SceneElement[], baseAppState: PersistedAppState): boolean {
    if (scene.elements.some((element) => this.isElementDirty(element, base))) return true
    return this.isAppStateDirty(scene.appState, baseAppState)
  }
}

/**
 * Dirty element ids of one evolving scene (the session's view) relative to the persisted base,
 * kept up to date per change: re-checking the whole view on every frame was O(n) per edit
 * (backlog item 11). A new base (a commit or an adopted head) recomputes once.
 */
export class IncrementalDirtySet {
  private ids: Set<string> | null = null
  private base: readonly SceneElement[] | null = null

  constructor(private readonly tracker: SceneContentTracker) {}

  /** Any element of `elements` is dirty vs `base`. */
  any(elements: readonly SceneElement[], base: readonly SceneElement[]): boolean {
    if (this.ids === null || this.base !== base) {
      const ids = new Set<string>()
      for (const element of elements) if (this.tracker.isElementDirty(element, base)) ids.add(element.id)
      this.ids = ids
      this.base = base
    }
    return this.ids.size > 0
  }

  /** `current` are the scene's copies of the ids that changed (unchanged base). */
  update(current: Iterable<SceneElement>, base: readonly SceneElement[]): void {
    if (this.ids === null || this.base !== base) {
      this.ids = null // recomputed on the next `any`
      return
    }
    for (const element of current) {
      if (this.tracker.isElementDirty(element, base)) this.ids.add(element.id)
      else this.ids.delete(element.id)
    }
  }

  invalidate(): void {
    this.ids = null
  }
}
