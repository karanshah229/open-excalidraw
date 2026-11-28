/**
 * A board session's view: its best knowledge of the editor's scene, and how local edits, restores
 * and remote updates merge into it (LWW). No I/O, no timers; `V2BoardSession` decides what is saved,
 * broadcast or emitted from what these merges return.
 */
import type { BoardScene, SceneFile } from './board-session'
import { IncrementalDirtySet, SceneContentTracker } from './dirty'
import { pickPersistedAppState, type PersistedAppState, type SceneElement } from './format'
import { ElementSnapshotter, VersionGuard, copyElements, mergeFiles, winsOver } from './merge'
import { shallowEqual } from './runtime'
import { ViewIndex } from './view-index'

/** The persisted cloud base the view is compared with (none for local-only boards). */
export interface ViewBase<E extends SceneElement> {
  elements: readonly E[]
  appState: PersistedAppState
}

export interface RemoteMerge<E extends SceneElement> {
  /** Incoming elements that won over the view's copies. */
  winners: E[]
  /** Incoming files whose bytes the view did not have. */
  files: Record<string, SceneFile>
  /** The head's appState, when it was adopted. */
  appState?: BoardScene<E>['appState']
}

const EMPTY_SCENE: BoardScene = { elements: [], appState: {}, files: {} }

export class SessionView<E extends SceneElement> {
  /** `scene.elements` is always `index.elements` (reset, or the incremental updates). */
  private current: BoardScene<E> = EMPTY_SCENE as BoardScene<E>
  /** The view's elements by id, maintained per change (big boards, backlog item 11). */
  private readonly index = new ViewIndex<E>()
  private readonly tracker = new SceneContentTracker()
  /** Dirty ids of the view vs the cloud base, maintained per change. */
  private readonly dirty = new IncrementalDirtySet(this.tracker)
  private readonly guard = new VersionGuard()
  /** The editor mutates its element objects in place; the view only holds snapshots. */
  private readonly snapshots = new ElementSnapshotter()
  /** appState of the last head merged into the view. */
  private persistedAppState: PersistedAppState = {}

  constructor(private readonly base: () => ViewBase<E> | null) {}

  get scene(): BoardScene<E> {
    return this.current
  }

  get(id: string): E | undefined {
    return this.index.get(id)
  }

  /** A copy for the editor, which may mutate the element objects. */
  copy(): BoardScene<E> {
    return { ...this.current, elements: copyElements(this.current.elements) }
  }

  /** Records elements seen from the head, the room or our own writes (monotonic versions, B36). */
  observe(elements: readonly SceneElement[]): void {
    this.guard.observe(elements)
  }

  /** The persisted appState baseline (a loaded or committed head). */
  setPersistedAppState(appState: PersistedAppState): void {
    this.persistedAppState = { ...appState }
  }

  /** Replaces the whole view (load, local-only open). */
  reset(scene: BoardScene<E>): void {
    this.index.reset(scene.elements)
    this.current = { ...scene, elements: this.index.elements }
    this.dirty.invalidate()
  }

  /** Anything in `scene` (default: the view) the cloud base does not have (B35, B66). */
  isDirty(scene: BoardScene<E> = this.current): boolean {
    const base = this.base()
    if (!base) return false
    if (scene !== this.current) return this.tracker.isDirty(scene, base.elements, base.appState)
    return this.dirty.any(scene.elements, base.elements) || this.tracker.isAppStateDirty(scene.appState, base.appState)
  }

  /**
   * The editor's scene merged over the view (versions normalized, B36). Null when nothing changed:
   * an echo or a no-op (B34). `changed`: what to save and broadcast; `bumped`: versions raised.
   */
  applyLocal(scene: BoardScene<E>, now: number): { previous: BoardScene<E>; changed: E[]; bumped: E[] } | null {
    const { elements, bumped } = this.guard.normalize(this.snapshots.snapshot(scene.elements), now)
    const previous = this.current
    // The view becomes mergeElements(elements, view) at one lookup per element, without rebuilding.
    const changed = this.index.applyLocal(elements)
    const appState = pickPersistedAppState(scene.appState as Record<string, unknown>)
    if (
      !changed.length &&
      !appStateDiffers(appState, previous.appState) &&
      !hasNewFileBytes(scene.files, previous.files)
    ) {
      // The index may now hold equal-stamp copies; the view follows it.
      if (this.index.elements !== previous.elements) this.current = { ...previous, elements: this.index.elements }
      return null
    }
    this.current = { elements: this.index.elements, appState, files: mergeFiles(previous.files, scene.files) }
    this.noteChanged(changed)
    return { previous, changed, bumped }
  }

  /** A whole scene (restore, checkpoint) applied as a local edit; returns the elements that changed. */
  applyScene(scene: BoardScene<E>): { previous: BoardScene<E>; changed: E[] } {
    const previous = this.current
    // The restore result is also handed to the editor, which may mutate those objects.
    const elements = copyElements(scene.elements)
    this.guard.observe(elements)
    // Scene elements that won over the view's copies and differ from them.
    const changed = this.index.applyLocal(elements).filter((element) => this.index.get(element.id) === element)
    this.current = {
      elements: this.index.elements,
      appState: { ...scene.appState },
      files: mergeFiles(previous.files, scene.files),
    }
    this.noteChanged(changed)
    return { previous, changed }
  }

  /** A remote update (a head or room records) merged into the view. */
  applyRemote(source: 'head' | 'room', scene: BoardScene<E>): RemoteMerge<E> {
    this.guard.observe(scene.elements)
    const winners = scene.elements.filter((element) => winsOver(element, this.index.get(element.id)))
    const files = newFileBytes(scene.files, this.current.files)
    const appState = source === 'head' ? this.adoptHeadAppState(scene.appState) : undefined
    this.index.applyRemote(scene.elements) // mergeElements(view, incoming), at the cost of incoming
    this.current = {
      elements: this.index.elements,
      appState: appState ? { ...appState } : this.current.appState,
      files: mergeFiles(this.current.files, files),
    }
    this.noteChanged(winners)
    return { winners, files, appState }
  }

  /** The head's appState, unless the user changed the appState locally since the previous head. */
  private adoptHeadAppState(appState: BoardScene<E>['appState']): BoardScene<E>['appState'] | undefined {
    const base = this.persistedAppState as Record<string, unknown>
    const changedLocally = !shallowEqual({ ...base, ...this.current.appState }, base)
    this.persistedAppState = { ...appState }
    return changedLocally ? undefined : appState
  }

  /** The view's copies of these ids changed: only they are re-checked against the base. */
  private noteChanged(elements: readonly E[]): void {
    const base = this.base()
    if (!base || !elements.length) return
    const current: E[] = []
    for (const element of elements) {
      const copy = this.index.get(element.id)
      if (copy) current.push(copy)
    }
    this.dirty.update(current, base.elements)
  }
}

function appStateDiffers(appState: PersistedAppState, previous: BoardScene['appState']): boolean {
  const before = pickPersistedAppState(previous as Record<string, unknown>)
  return !shallowEqual(appState as Record<string, unknown>, before as Record<string, unknown>)
}

function hasNewFileBytes(
  files: Readonly<Record<string, SceneFile>>,
  previous: Readonly<Record<string, SceneFile>>,
): boolean {
  return Object.keys(files).some((id) => !previous[id] || (!previous[id].dataURL && files[id].dataURL))
}

/** Files of `incoming` whose bytes `current` does not have yet. */
function newFileBytes(
  incoming: Readonly<Record<string, SceneFile>>,
  current: Readonly<Record<string, SceneFile>>,
): Record<string, SceneFile> {
  const files: Record<string, SceneFile> = {}
  for (const [id, file] of Object.entries(incoming)) if (file.dataURL && !current[id]?.dataURL) files[id] = file
  return files
}
