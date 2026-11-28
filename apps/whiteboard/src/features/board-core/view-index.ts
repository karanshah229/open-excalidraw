/**
 * The session's view of the editor scene, indexed by id and maintained incrementally.
 *
 * The editor hands the session its whole scene on every `onChange` (about every frame while
 * drawing). Rebuilding id maps over the whole view for every frame cost about 145 ms per frame on
 * a 50,000-element board (backlog item 11). Here every element keeps an index entry with its
 * position, so a frame costs one map lookup and an identity check per element and allocates only
 * the new array; a remote update costs what it carries.
 *
 * Merge semantics are exactly `mergeElements` (merge.ts): per-element LWW, local order first, then
 * the other side's new ids in their order. A scene with duplicate ids (never produced by the
 * editor) falls back to `mergeElements` itself.
 */
import type { SceneElement } from './format'
import { mergeElements, winsOver } from './merge'

interface Entry<E> {
  element: E
  pos: number
  /** Pass counter of the last `applyLocal` that saw this id. */
  mark: number
}

export class ViewIndex<E extends SceneElement> {
  private entries = new Map<string, Entry<E>>()
  private list: E[] = []
  private mark = 0

  /** The current view, in view order. Never mutated: a change produces a new array. */
  get elements(): E[] {
    return this.list
  }

  get size(): number {
    return this.list.length
  }

  get(id: string): E | undefined {
    return this.entries.get(id)?.element
  }

  /** Replaces the view (deduplicated as `mergeElements(elements, [])`). */
  reset(elements: readonly E[]): void {
    const entries = new Map<string, Entry<E>>()
    const list: E[] = []
    for (const element of elements) {
      if (!element?.id) continue
      const entry = entries.get(element.id)
      if (entry) {
        entry.element = element
        list[entry.pos] = element
      } else {
        entries.set(element.id, { element, pos: list.length, mark: 0 })
        list.push(element)
      }
    }
    this.entries = entries
    this.list = list
  }

  /**
   * A local scene (the editor's) merged over the view: the view becomes
   * `mergeElements(scene, view)`. Returns the scene elements whose stamp differs from the view's
   * copy, or that are new (what `saveLocal` saves and broadcasts).
   */
  applyLocal(scene: readonly E[]): E[] {
    const mark = ++this.mark
    const previous = this.list
    const out: E[] = []
    const changed: E[] = []
    let seen = 0
    for (const element of scene) {
      if (!element?.id) continue
      const entry = this.entries.get(element.id)
      if (entry?.mark === mark) return this.applyLocalSlow(scene, previous) // duplicate id
      seen++
      out.push(this.mergeLocal(element, entry, mark, out.length, changed))
    }
    if (seen < this.entries.size) this.keepViewOnly(previous, mark, out)
    this.list = out
    return changed
  }

  /** The view's copy of `element` once merged (a new id is added); a changed stamp goes to `changed`. */
  private mergeLocal(element: E, entry: Entry<E> | undefined, mark: number, pos: number, changed: E[]): E {
    if (!entry) {
      this.entries.set(element.id, { element, pos, mark })
      changed.push(element)
      return element
    }
    entry.mark = mark
    entry.pos = pos
    const current = entry.element
    if (current === element) return current
    if (current.version !== element.version || current.versionNonce !== element.versionNonce) changed.push(element)
    if (!winsOver(current, element)) entry.element = element
    return entry.element
  }

  /** Elements only the view has (e.g. remote ones the editor has not rendered yet) stay, in order. */
  private keepViewOnly(previous: readonly E[], mark: number, out: E[]): void {
    for (const element of previous) {
      const entry = this.entries.get(element.id)!
      if (entry.mark === mark) continue
      entry.mark = mark
      entry.pos = out.length
      out.push(entry.element)
    }
  }

  private applyLocalSlow(scene: readonly E[], previous: E[]): E[] {
    const byId = new Map(previous.map((element) => [element.id, element]))
    const changed = scene.filter((element) => {
      if (!element?.id) return false
      const old = byId.get(element.id)
      return !old || old.version !== element.version || old.versionNonce !== element.versionNonce
    })
    this.reset(mergeElements(scene, previous))
    return changed
  }

  /**
   * Remote elements merged into the view: the view becomes `mergeElements(view, incoming)`.
   * Costs what `incoming` carries. Returns true when the view changed.
   */
  applyRemote(incoming: readonly E[]): boolean {
    let list: E[] | null = null
    for (const element of incoming) {
      if (!element?.id) continue
      const entry = this.entries.get(element.id)
      if (!entry) {
        list ??= this.list.slice()
        this.entries.set(element.id, { element, pos: list.length, mark: 0 })
        list.push(element)
      } else if (winsOver(element, entry.element)) {
        list ??= this.list.slice()
        entry.element = element
        list[entry.pos] = element
      }
    }
    if (list) this.list = list
    return list !== null
  }
}
