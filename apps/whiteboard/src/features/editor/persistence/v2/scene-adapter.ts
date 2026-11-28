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
import { mergeElements, randomNonce } from '../../../board-core/merge'
import { pickPersistedAppState, type SaveReason } from '../../../board-core/format'
import { slideMetadata } from '../../../slides/slide-model'
import { CAPTURE_UPDATE_NEVER } from '../../capture-update'
import type { EditorRefs } from '../../editor-refs'
import { KnownScene, LocalKeys, isGestureActive, orderByFractionalIndex } from './scene-keys'

export { isGestureActive, orderByFractionalIndex } from './scene-keys'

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

/** appState keys we apply from a remote head; never the viewer's theme. */
function remoteAppState(appState: BoardScene['appState'] | undefined): Record<string, unknown> | null {
  if (!appState) return null
  const { theme: _theme, ...rest } = pickPersistedAppState(appState as Record<string, unknown>) as Record<
    string,
    unknown
  >
  return Object.keys(rest).length ? rest : null
}

/** The stamps and keys of `elements` before Excalidraw's index normalisation mutates them in place. */
function stampsOf(elements: readonly any[]) {
  return elements.map((element) => ({
    version: element.version as number,
    versionNonce: element.versionNonce as number,
    updated: element.updated as unknown,
    index: element.index as unknown,
  }))
}

/** Upper bound on the remote-apply guard when the tab runs no animation frames (hidden tab). */
export const GUARD_FALLBACK_MS = 100

export function createV2SceneAdapter(refs: V2SceneRefs, getDeps: () => V2SceneDeps, seams: V2SceneAdapterSeams = {}) {
  return new SceneAdapter(refs, getDeps, seams)
}

/** Browser defaults of the adapter's timing seams. */
const defaultSeams: Required<V2SceneAdapterSeams> = {
  requestFrame: (callback) => requestAnimationFrame(callback),
  cancelFrame: (handle) => cancelAnimationFrame(handle),
  setTimer: (callback, ms) => setTimeout(callback, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
  nonce: randomNonce,
}

class SceneAdapter {
  private readonly seams: Required<V2SceneAdapterSeams>
  /** The last scene this tab saw (rendered or applied): base for vanished-element tombstones. */
  private readonly known = new KnownScene()
  private readonly localKeys = new LocalKeys()
  private queued: RemoteSceneUpdate<any>[] = []
  private lastSeq = 0
  private guardTimer: unknown = null
  private retryHandle: number | null = null

  constructor(
    private readonly refs: V2SceneRefs,
    private readonly getDeps: () => V2SceneDeps,
    seams: V2SceneAdapterSeams,
  ) {
    this.seams = { ...defaultSeams, ...definedOnly(seams) }
  }

  /** Saves the editor's current scene now (import, the end of a remote-apply guard). */
  readonly save = (reason: SaveReason = 'edit'): SaveLocalResult<any> | null => {
    const { session, canEdit } = this.getDeps()
    if (!session || !canEdit || !this.refs.userHasInteractedRef.current) return null
    const scene = this.currentScene()
    if (!scene) return null
    this.known.remember(scene.elements)
    return session.saveLocal(scene, { reason })
  }

  /** Applies remote elements/files/appState with captureUpdate NEVER (B41). */
  readonly applyRemote = (update: RemoteSceneUpdate<any>): void => {
    if (update.seq && update.seq <= this.lastSeq) return
    this.lastSeq = Math.max(this.lastSeq, update.seq ?? 0)
    const api = this.refs.apiRef.current
    if (!api || isGestureActive(api.getAppState() as Record<string, any>)) {
      this.queued.push(update)
      if (api) this.scheduleRetry()
      return
    }
    this.refs.applyingRemoteSceneRef.current = true
    const files = Object.values(update.files ?? {}).filter((file) => file?.dataURL)
    if (files.length) api.addFiles(files as any)
    const elements = orderByFractionalIndex(
      mergeElements(api.getSceneElementsIncludingDeleted() as any[], update.elements as any[]),
    )
    const appState = remoteAppState(update.appState)
    this.updateCanvas(api, elements, appState)
    this.mirrorApplied(api, appState)
    this.endGuardNextFrame()
  }

  /** Restore result or a re-created session's load: merge with NEVER, then clear undo (ADR §2.2). */
  readonly applyScene = (scene: BoardScene<any>, options: { clearUndo: boolean }): void => {
    this.applyRemote({ source: 'head', elements: scene.elements, files: scene.files, appState: scene.appState, seq: 0 })
    if (options.clearUndo) this.clearUndo()
  }

  readonly clearUndo = () => this.refs.apiRef.current?.history.clear()

  readonly onChange = (elements: readonly any[], appState: Record<string, any>, files?: any): void => {
    const { refs } = this
    const api = refs.apiRef.current
    this.flushQueued()
    const deps = this.getDeps()
    const scene = api?.getSceneElementsIncludingDeleted?.() ?? elements
    const sceneFiles = files ?? api?.getFiles() ?? {}
    stopSlideTitleEditing(api, scene, appState)
    deps.sceneSession.publish(scene, appState, sceneFiles)
    this.mirror(scene, appState, sceneFiles)
    if (refs.applyingRemoteSceneRef.current) return
    if (refs.awaitingInitialSceneRef.current) {
      refs.awaitingInitialSceneRef.current = false
      if (!refs.hasAutoZoomedRef.current) deps.triggerAutoCenter()
    }
    const interacted = refs.userHasInteractedRef.current
    // Load normalization, font loading and layout settling are not edits (B02, B65).
    if (!interacted || !deps.canEdit || !deps.session) {
      if (!interacted) this.localKeys.keepLoadReindex(scene, this.known)
      this.known.remember(scene)
      return
    }
    const withTombstones = this.tombstoneVanished(this.localKeys.persisted(scene))
    this.known.remember(withTombstones)
    const result = deps.session.saveLocal({
      elements: withTombstones,
      appState: pickPersistedAppState(appState),
      files: sceneFiles,
    })
    if (result.accepted && !refs.operationRef.current) deps.sendScene([...elements])
  }

  /** Board switch / new session: forget the previous scene and queued updates. */
  readonly reset = (elements: readonly any[] = []): void => {
    // `localKeys` is kept: entries only apply while an element still has the stamp they were made
    // for, and a re-created session on the same canvas still renders those local keys.
    this.known.remember(elements)
    this.queued = []
    this.lastSeq = 0
    this.cancelGuardEnd()
    this.refs.applyingRemoteSceneRef.current = false
  }

  /** Elements known before but missing now (reset, programmatic replace) are deleted, not forgotten (B01). */
  private tombstoneVanished(elements: readonly any[]): any[] {
    if (!this.refs.userHasInteractedRef.current) return [...elements]
    return this.known.withTombstones(elements, () => ({ versionNonce: this.seams.nonce(), updated: this.seams.now() }))
  }

  private currentScene(): BoardScene<any> | null {
    const api = this.refs.apiRef.current
    if (!api) return null
    return {
      elements: this.tombstoneVanished(this.localKeys.persisted(api.getSceneElementsIncludingDeleted())),
      appState: pickPersistedAppState(api.getAppState() as Record<string, unknown>),
      files: (api.getFiles() ?? {}) as Record<string, SceneFile>,
    }
  }

  private cancelGuardEnd(): void {
    const { refs, seams } = this
    if (refs.remoteSceneApplyRafRef.current !== null) seams.cancelFrame(refs.remoteSceneApplyRafRef.current)
    refs.remoteSceneApplyRafRef.current = null
    if (this.guardTimer !== null) seams.clearTimer(this.guardTimer)
    this.guardTimer = null
  }

  /**
   * Ends the remote-apply guard on the next frame, or after GUARD_FALLBACK_MS if no frame comes:
   * hidden tabs (another window, a minimised board an MCP agent edits) run no animation frames,
   * and a guard left up would swallow every later edit.
   */
  private endGuardNextFrame(): void {
    this.cancelGuardEnd()
    const end = () => {
      this.cancelGuardEnd()
      this.refs.applyingRemoteSceneRef.current = false
      // A user edit made inside the guard window was absorbed; the session
      // ignores this call when nothing changed (echo), so it is safe.
      this.save()
    }
    this.refs.remoteSceneApplyRafRef.current = this.seams.requestFrame(end)
    this.guardTimer = this.seams.setTimer(end, GUARD_FALLBACK_MS)
  }

  /** `updateScene` with the merged elements; a re-index Excalidraw made during it stays local. */
  private updateCanvas(api: any, elements: any[], appState: Record<string, unknown> | null): void {
    const before = stampsOf(elements)
    api.updateScene({ elements, ...(appState ? { appState } : {}), captureUpdate: CAPTURE_UPDATE_NEVER } as any)
    elements.forEach((element: any, i) => {
      const stamp = before[i]
      const restamped = element.versionNonce !== stamp.versionNonce || element.version !== stamp.version
      if (restamped && element.index !== stamp.index) this.localKeys.keepLocal(element, stamp, stamp.index)
    })
  }

  /** After a remote apply: the scene mirror, the known scene and the MCP bridge follow the canvas. */
  private mirrorApplied(api: any, appState: Record<string, unknown> | null): void {
    const { refs } = this
    const rendered = api.getSceneElementsIncludingDeleted()
    refs.elementsRef.current = [...rendered]
    refs.filesRef.current = api.getFiles() ?? refs.filesRef.current
    if (appState) refs.appStateRef.current = { ...refs.appStateRef.current, ...appState }
    this.known.remember(rendered)
    this.getDeps().sceneSession.publish(rendered, api.getAppState(), refs.filesRef.current)
  }

  /** Re-checks deferred remote updates each frame until the gesture ends. */
  private scheduleRetry(): void {
    if (this.retryHandle !== null) return
    this.retryHandle = this.seams.requestFrame(() => {
      this.retryHandle = null
      this.flushQueued()
    })
  }

  private flushQueued(): void {
    const api = this.refs.apiRef.current
    if (!this.queued.length || !api) return
    if (isGestureActive(api.getAppState() as Record<string, any>)) {
      this.scheduleRetry()
      return
    }
    const pending = this.queued
    this.queued = []
    this.lastSeq = 0
    for (const update of pending) this.applyRemote(update)
  }

  /** The scene mirror read by the MCP bridge, Share and Make a copy. */
  private mirror(scene: readonly any[], appState: Record<string, any>, files: any): void {
    const { refs } = this
    refs.elementsRef.current = [...scene]
    refs.filesRef.current = files
    refs.appStateRef.current = {
      ...refs.appStateRef.current,
      ...pickPersistedAppState(appState),
      selectedElementIds: appState.selectedElementIds,
    }
  }
}

/** Slides have derived numbers, so the native Frame title editor does not apply. */
function stopSlideTitleEditing(api: any, scene: readonly any[], appState: Record<string, any>): void {
  const frame = appState.editingFrame
  if (frame && scene.some((element: any) => element.id === frame && slideMetadata(element)))
    api?.updateScene({ appState: { editingFrame: null } })
}

/** The seams that were given (a missing or null one keeps the default). */
function definedOnly(seams: V2SceneAdapterSeams): V2SceneAdapterSeams {
  return Object.fromEntries(Object.entries(seams).filter(([, value]) => value != null))
}

export type V2SceneAdapter = Pick<
  SceneAdapter,
  'onChange' | 'applyRemote' | 'applyScene' | 'clearUndo' | 'save' | 'reset'
>
