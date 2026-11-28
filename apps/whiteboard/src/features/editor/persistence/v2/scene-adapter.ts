/**
 * The editor side of the v2 seam: Excalidraw `onChange` → `BoardSession.saveLocal`,
 * and `remote$` / restore / undo resets → the Excalidraw API.
 *
 * Rules (bug ledger contract):
 * - load normalization and pre-interaction changes are never saved (B02, B65);
 * - remote applies use `captureUpdate: NEVER` (B22/B41) and the following
 *   `onChange` (same or next animation frame) is not a user edit (B34); the
 *   session's echo check is the second line of defence;
 * - elements that vanish from the scene after a real interaction become
 *   versioned tombstones (B01); deletions/resurrections are bumped by the
 *   session (`VersionGuard`, B36) and come back as `local-bump` updates;
 * - remote updates that arrive before Excalidraw mounted are applied on mount.
 *
 * Free of React and Excalidraw runtime imports so it is unit-testable in Node.
 */
import type {
  BoardScene,
  BoardSession,
  RemoteSceneUpdate,
  SaveLocalResult,
  SceneFile,
} from '../../../board-core/board-session'
import { canonicalStringify, mergeElements } from '../../../board-core/merge'
import { pickPersistedAppState, type SaveReason } from '../../../board-core/format'
import { slideMetadata } from '../../../slides/slide-model'
import { CAPTURE_UPDATE_NEVER } from '../../capture-update'
import type { EditorRefs } from '../../editor-refs'

export type V2SceneRefs = Pick<
  EditorRefs,
  | 'apiRef'
  | 'elementsRef'
  | 'filesRef'
  | 'appStateRef'
  | 'userHasInteractedRef'
  | 'awaitingInitialSceneRef'
  | 'hasAutoZoomedRef'
  | 'operationRef'
  | 'applyingRemoteSceneRef'
  | 'remoteSceneApplyRafRef'
>

export interface V2SceneDeps {
  session: BoardSession<any> | null
  /** False for viewers, read-only states, the collab transition and while a restore is saving. */
  canEdit: boolean
  sceneSession: { publish(elements: readonly any[], appState: any, files: any): void }
  triggerAutoCenter(): void
  sendScene(elements: any[]): void
}

export interface V2SceneAdapterSeams {
  requestFrame?: (callback: () => void) => number
  cancelFrame?: (handle: number) => void
  setTimer?: (callback: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
  now?: () => number
  nonce?: () => number
}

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

/**
 * Excalidraw orders elements by their fractional `index`. A merged array that is out of index
 * order makes Excalidraw re-index (and re-version) elements on `updateScene`, which each client
 * does differently: the versions then churn and peers diverge. Keep the merge in index order.
 */
export function orderByFractionalIndex<E extends { id: string; index?: unknown }>(elements: E[]): E[] {
  if (!elements.every((element) => typeof element.index === 'string')) return elements
  const compare = (a: E, b: E) => {
    const ai = a.index as string
    const bi = b.index as string
    return ai < bi ? -1 : ai > bi ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  }
  // Usually already in order (the canvas plus a few appended remote elements): one linear check
  // instead of an O(n log n) sort of the whole scene per remote update (big boards, item 11).
  let sorted = true
  for (let i = 1; i < elements.length && sorted; i++) sorted = compare(elements[i - 1], elements[i]) <= 0
  return sorted ? [...elements] : [...elements].sort(compare)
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

const NOT_CONTENT = new Set(['index', 'version', 'versionNonce', 'updated'])

/** True when `next` differs from `previous` only in its key and stamp (a re-index). */
function onlyKeyChanged(previous: Record<string, unknown>, next: Record<string, unknown>): boolean {
  for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
    if (NOT_CONTENT.has(key)) continue
    const a = previous[key]
    const b = next[key]
    if (a === b) continue
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
    if (canonicalStringify(a) !== canonicalStringify(b)) return false
  }
  return true
}

/** appState keys we apply from a remote head; never the viewer's theme. */
function remoteAppState(appState: BoardScene['appState'] | undefined): Record<string, unknown> | null {
  if (!appState) return null
  const { theme: _theme, ...rest } = pickPersistedAppState(appState as Record<string, unknown>) as Record<
    string,
    unknown
  >
  return Object.keys(rest).length ? rest : null
}

/** Upper bound on the remote-apply guard when the tab runs no animation frames (hidden tab). */
export const GUARD_FALLBACK_MS = 100

export function createV2SceneAdapter(refs: V2SceneRefs, getDeps: () => V2SceneDeps, seams: V2SceneAdapterSeams = {}) {
  const requestFrame = seams.requestFrame ?? ((callback: () => void) => requestAnimationFrame(callback))
  const cancelFrame = seams.cancelFrame ?? ((handle: number) => cancelAnimationFrame(handle))
  const setTimer = seams.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms))
  const clearTimer = seams.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  const now = seams.now ?? Date.now
  const nonce = seams.nonce ?? (() => Math.floor(Math.random() * 2 ** 31))
  /** The last scene this tab saw (rendered or applied): base for vanished-element tombstones. */
  let known = new Map<string, any>()
  let queued: RemoteSceneUpdate<any>[] = []
  let lastSeq = 0

  /** Elements whose canvas key is a local re-index (see `LocalKey`), by id. */
  const localKeys = new Map<string, LocalKey>()

  /**
   * Updated in place: a frame costs one lookup per element instead of a new map over the whole
   * scene (big boards, backlog item 11). Rebuilt only when ids vanished or repeat.
   */
  const remember = (elements: readonly any[]) => {
    for (const element of elements) if (known.get(element.id) !== element) known.set(element.id, element)
    if (known.size !== elements.length) known = new Map(elements.map((element) => [element.id, element]))
  }

  /**
   * Excalidraw re-indexed `element` in place (version, nonce and `updated` bumped): put the stamp
   * back and remember the persisted key. Runs before Excalidraw renders or snapshots the scene.
   */
  const keepLocal = (element: any, stamp: { version: number; versionNonce: number; updated: unknown }, index: unknown) => {
    const previous = localKeys.get(element.id)
    const persisted =
      previous && previous.version === stamp.version && previous.versionNonce === stamp.versionNonce
        ? previous.index
        : index
    element.version = stamp.version
    element.versionNonce = stamp.versionNonce
    element.updated = stamp.updated
    if (element.index === persisted) localKeys.delete(element.id)
    else localKeys.set(element.id, { version: stamp.version, versionNonce: stamp.versionNonce, index: persisted })
  }

  /** The scene as the session knows it: locally re-indexed elements carry their persisted key. */
  const persistedKeys = (elements: readonly any[]): any[] => {
    if (!localKeys.size) return elements as any[]
    return elements.map((element) => {
      const local = localKeys.get(element.id)
      if (!local) return element
      if (element.version !== local.version || element.versionNonce !== local.versionNonce) {
        localKeys.delete(element.id) // edited (or replaced) since: a real edit carries the canvas key
        return element
      }
      if (element.index === local.index) return element
      if (local.source !== element) {
        local.source = element
        local.copy = { ...element, index: local.index }
      }
      return local.copy
    })
  }

  /** Load (`restoreElements`) re-indexes duplicate keys too; before any interaction, keep those local. */
  const keepLoadReindexLocal = (elements: readonly any[]) => {
    for (const element of elements) {
      const before = known.get(element.id)
      if (!before || before === element || before.index === element.index) continue
      if (before.version === element.version && before.versionNonce === element.versionNonce) continue
      if (!onlyKeyChanged(before, element)) continue
      keepLocal(element, before, before.index)
    }
  }

  const currentScene = (): BoardScene<any> | null => {
    const api = refs.apiRef.current
    if (!api) return null
    const appState = api.getAppState()
    return {
      elements: tombstoneVanished(persistedKeys(api.getSceneElementsIncludingDeleted())),
      appState: pickPersistedAppState(appState as Record<string, unknown>),
      files: (api.getFiles() ?? {}) as Record<string, SceneFile>,
    }
  }

  /** Elements known before but missing now (reset, programmatic replace) are deleted, not forgotten (B01). */
  const tombstoneVanished = (elements: readonly any[]): any[] => {
    if (!refs.userHasInteractedRef.current) return [...elements]
    // Nothing vanished when every known id is still present (the usual frame): no set over the scene.
    let present = 0
    for (const element of elements) if (known.has(element.id)) present++
    if (present === known.size) return [...elements]
    const ids = new Set(elements.map((element) => element.id))
    const tombstones: any[] = []
    for (const [id, element] of known)
      if (!ids.has(id) && !element.isDeleted)
        tombstones.push({
          ...element,
          isDeleted: true,
          version: Number(element.version ?? 0) + 1,
          versionNonce: nonce(),
          updated: now(),
        })
    return tombstones.length ? [...elements, ...tombstones] : [...elements]
  }

  /** Saves the editor's current scene now (import, the end of a remote-apply guard). */
  const save = (reason: SaveReason = 'edit'): SaveLocalResult<any> | null => {
    const { session, canEdit } = getDeps()
    if (!session || !canEdit || !refs.userHasInteractedRef.current) return null
    const scene = currentScene()
    if (!scene) return null
    remember(scene.elements)
    return session.saveLocal(scene, { reason })
  }

  let guardTimer: unknown = null
  const cancelGuardEnd = () => {
    if (refs.remoteSceneApplyRafRef.current !== null) cancelFrame(refs.remoteSceneApplyRafRef.current)
    refs.remoteSceneApplyRafRef.current = null
    if (guardTimer !== null) clearTimer(guardTimer)
    guardTimer = null
  }

  /**
   * Ends the remote-apply guard on the next frame, or after GUARD_FALLBACK_MS if no frame comes:
   * hidden tabs (another window, a minimised board an MCP agent edits) run no animation frames,
   * and a guard left up would swallow every later edit.
   */
  const endGuardNextFrame = () => {
    cancelGuardEnd()
    const end = () => {
      cancelGuardEnd()
      refs.applyingRemoteSceneRef.current = false
      // A user edit made inside the guard window was absorbed; the session
      // ignores this call when nothing changed (echo), so it is safe.
      save()
    }
    refs.remoteSceneApplyRafRef.current = requestFrame(end)
    guardTimer = setTimer(end, GUARD_FALLBACK_MS)
  }

  /** Applies remote elements/files/appState with captureUpdate NEVER (B41). */
  const applyRemote = (update: RemoteSceneUpdate<any>) => {
    if (update.seq && update.seq <= lastSeq) return
    lastSeq = Math.max(lastSeq, update.seq ?? 0)
    const api = refs.apiRef.current
    if (!api || isGestureActive(api.getAppState() as Record<string, any>)) {
      queued.push(update)
      if (api) scheduleRetry()
      return
    }
    refs.applyingRemoteSceneRef.current = true
    const files = Object.values(update.files ?? {}).filter((file) => file?.dataURL)
    if (files.length) api.addFiles(files as any)
    const elements = orderByFractionalIndex(
      mergeElements(api.getSceneElementsIncludingDeleted() as any[], update.elements as any[]),
    )
    const appState = remoteAppState(update.appState)
    // Stamps and keys before Excalidraw's index normalisation, which mutates these objects in place.
    const versions: number[] = new Array(elements.length)
    const nonces: number[] = new Array(elements.length)
    const updated: unknown[] = new Array(elements.length)
    const indices: unknown[] = new Array(elements.length)
    elements.forEach((element: any, i) => {
      versions[i] = element.version
      nonces[i] = element.versionNonce
      updated[i] = element.updated
      indices[i] = element.index
    })
    api.updateScene({ elements, ...(appState ? { appState } : {}), captureUpdate: CAPTURE_UPDATE_NEVER } as any)
    elements.forEach((element: any, i) => {
      const restamped = element.versionNonce !== nonces[i] || element.version !== versions[i]
      if (restamped && element.index !== indices[i])
        keepLocal(element, { version: versions[i], versionNonce: nonces[i], updated: updated[i] }, indices[i])
    })
    const rendered = api.getSceneElementsIncludingDeleted()
    refs.elementsRef.current = [...rendered]
    refs.filesRef.current = api.getFiles() ?? refs.filesRef.current
    if (appState) refs.appStateRef.current = { ...refs.appStateRef.current, ...appState }
    remember(rendered)
    getDeps().sceneSession.publish(rendered, api.getAppState(), refs.filesRef.current)
    endGuardNextFrame()
  }

  let retryHandle: number | null = null
  /** Re-checks deferred remote updates each frame until the gesture ends. */
  const scheduleRetry = () => {
    if (retryHandle !== null) return
    retryHandle = requestFrame(() => {
      retryHandle = null
      flushQueued()
    })
  }

  const flushQueued = () => {
    if (!queued.length || !refs.apiRef.current) return
    if (isGestureActive(refs.apiRef.current.getAppState() as Record<string, any>)) {
      scheduleRetry()
      return
    }
    const pending = queued
    queued = []
    lastSeq = 0
    for (const update of pending) applyRemote(update)
  }

  /** Restore result or a re-created session's load: merge with NEVER, then clear undo (ADR §2.2). */
  const applyScene = (scene: BoardScene<any>, options: { clearUndo: boolean }) => {
    applyRemote({ source: 'head', elements: scene.elements, files: scene.files, appState: scene.appState, seq: 0 })
    if (options.clearUndo) clearUndo()
  }

  const clearUndo = () => refs.apiRef.current?.history.clear()

  const onChange = (elements: readonly any[], appState: Record<string, any>, files?: any) => {
    const api = refs.apiRef.current
    flushQueued()
    const deps = getDeps()
    const scene = api?.getSceneElementsIncludingDeleted?.() ?? elements
    const sceneFiles = files ?? api?.getFiles() ?? {}
    // Slides have derived numbers, so the native Frame title editor does not apply.
    if (
      appState.editingFrame &&
      scene.some((element: any) => element.id === appState.editingFrame && slideMetadata(element))
    )
      api?.updateScene({ appState: { editingFrame: null } })
    deps.sceneSession.publish(scene, appState, sceneFiles)
    refs.elementsRef.current = [...scene]
    refs.filesRef.current = sceneFiles
    refs.appStateRef.current = {
      ...refs.appStateRef.current,
      ...pickPersistedAppState(appState),
      selectedElementIds: appState.selectedElementIds,
    }
    if (refs.applyingRemoteSceneRef.current) return
    if (refs.awaitingInitialSceneRef.current) {
      refs.awaitingInitialSceneRef.current = false
      if (!refs.hasAutoZoomedRef.current) deps.triggerAutoCenter()
    }
    // Load normalization, font loading and layout settling are not edits (B02, B65).
    if (!refs.userHasInteractedRef.current || !deps.canEdit || !deps.session) {
      if (!refs.userHasInteractedRef.current) keepLoadReindexLocal(scene)
      remember(scene)
      return
    }
    const withTombstones = tombstoneVanished(persistedKeys(scene))
    remember(withTombstones)
    const result = deps.session.saveLocal({
      elements: withTombstones,
      appState: pickPersistedAppState(appState),
      files: sceneFiles,
    })
    if (result.accepted && !refs.operationRef.current) deps.sendScene([...elements])
  }

  return {
    onChange,
    applyRemote,
    applyScene,
    clearUndo,
    save,
    /** Board switch / new session: forget the previous scene and queued updates. */
    reset(elements: readonly any[] = []) {
      // `localKeys` is kept: entries only apply while an element still has the stamp they were made
      // for, and a re-created session on the same canvas still renders those local keys.
      remember(elements)
      queued = []
      lastSeq = 0
      cancelGuardEnd()
      refs.applyingRemoteSceneRef.current = false
    },
  }
}

export type V2SceneAdapter = ReturnType<typeof createV2SceneAdapter>
