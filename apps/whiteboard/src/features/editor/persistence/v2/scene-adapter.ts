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
import { mergeElements } from '../../../board-core/merge'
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
  return [...elements].sort((a, b) => {
    const ai = a.index as string
    const bi = b.index as string
    return ai < bi ? -1 : ai > bi ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })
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

  const remember = (elements: readonly any[]) => {
    known = new Map(elements.map((element) => [element.id, element]))
  }

  const currentScene = (): BoardScene<any> | null => {
    const api = refs.apiRef.current
    if (!api) return null
    const appState = api.getAppState()
    return {
      elements: tombstoneVanished(api.getSceneElementsIncludingDeleted()),
      appState: pickPersistedAppState(appState as Record<string, unknown>),
      files: (api.getFiles() ?? {}) as Record<string, SceneFile>,
    }
  }

  /** Elements known before but missing now (reset, programmatic replace) are deleted, not forgotten (B01). */
  const tombstoneVanished = (elements: readonly any[]): any[] => {
    if (!refs.userHasInteractedRef.current) return [...elements]
    const present = new Set(elements.map((element) => element.id))
    const tombstones: any[] = []
    for (const [id, element] of known)
      if (!present.has(id) && !element.isDeleted)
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
    api.updateScene({ elements, ...(appState ? { appState } : {}), captureUpdate: CAPTURE_UPDATE_NEVER } as any)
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
      remember(scene)
      return
    }
    const withTombstones = tombstoneVanished(scene)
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
      remember(elements)
      queued = []
      lastSeq = 0
      cancelGuardEnd()
      refs.applyingRemoteSceneRef.current = false
    },
  }
}

export type V2SceneAdapter = ReturnType<typeof createV2SceneAdapter>
