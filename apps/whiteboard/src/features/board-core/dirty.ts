/**
 * Content-based dirtiness: is there anything in a scene the persisted head does
 * not already have? Transport-only differences (versions, nonces, `updated`)
 * are not edits (B35), and undoing back to the committed scene is clean (B66).
 * Signatures are cached per element object (Excalidraw elements are immutable).
 */
import type { BoardScene } from './board-session'
import { pickPersistedAppState, type PersistedAppState, type SceneElement } from './format'
import { canonicalStringify, contentSignature, winsOver } from './merge'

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
    const byId = this.index(base)
    return elements.filter((element) => {
      const persisted = byId.get(element.id)
      if (!persisted) return !element.isDeleted // a never-persisted tombstone has nothing to persist
      if (!winsOver(element, persisted)) return false // the head is newer: not our edit
      return this.signature(element) !== this.signature(persisted)
    })
  }

  isDirty(scene: BoardScene, base: readonly SceneElement[], baseAppState: PersistedAppState): boolean {
    if (this.dirtyElements(scene.elements, base).length > 0) return true
    const appState = pickPersistedAppState(scene.appState as Record<string, unknown>)
    return canonicalStringify({ ...baseAppState, ...appState }) !== canonicalStringify(baseAppState)
  }
}
