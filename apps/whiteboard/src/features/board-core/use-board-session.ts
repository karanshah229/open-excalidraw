/**
 * React adapter for the v2 `BoardSession`. One session per (board, identity,
 * mode); role changes are applied live without recreating it (B72). Remote
 * updates and undo resets are delivered imperatively through callbacks (kept
 * in refs) because every update matters and must not be coalesced by renders.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { BoardRole, BoardScene, BoardSession, LoadedBoard, RemoteSceneUpdate, SyncStatus } from './board-session'
import type { InitialCloudHead } from './cloud-scene-store'
import type { SceneElement } from './format'
import type { RoomIdentity } from './live-room'
import { defaultBoardCoreServices, localKeyValueBackend, type BoardCoreServices } from './services'
import { createV2BoardSession, type BoardCreation } from './v2-board-session'

export interface UseBoardSessionOptions<E extends SceneElement> {
  enabled?: boolean
  mode: 'cloud' | 'local-only'
  role: BoardRole
  identity: RoomIdentity
  ownerUid: string | null
  projectId?: string | null
  boardOwnerId?: string | null
  /** Shared boards: enable the lazy live room. */
  collaboration?: boolean
  /** Defaults to the app's Firebase wiring. */
  services?: BoardCoreServices | null
  getRenderedElements?: () => readonly E[]
  /** Apply with `captureUpdate: NEVER`; never treat as a user edit. */
  onRemote?: (update: RemoteSceneUpdate<E>) => void
  /** Clear Excalidraw undo history (disconnect/offline; B62). */
  onUndoReset?: () => void
  legacyLocalScene?: () => Promise<BoardScene<E> | null>
  /** One-shot head (and known object) for the first load; see `V2BoardSessionOptions.initialHead`. */
  initialHead?: () => InitialCloudHead<E> | Promise<InitialCloudHead<E> | null | undefined> | null | undefined
  /** A board created on this device that may have no head yet; see `V2BoardSessionOptions.creation`. */
  creation?: () => BoardCreation<E> | null | undefined
  /** Live editor cap (tests); defaults to MAX_LIVE_EDITORS. */
  maxLiveEditors?: number
  /** Changing it recreates the session (re-reads the head and this device's pending record). */
  epoch?: number
}

export interface UseBoardSessionResult<E extends SceneElement> {
  session: BoardSession<E> | null
  loaded: LoadedBoard<E> | null
  status: SyncStatus
  error: unknown
}

const LOADING: SyncStatus = { kind: 'loading', pending: false, revision: null, readOnly: null }
const noopSubscribe = () => () => {}
const getLoading = () => LOADING

export function useBoardSession<E extends SceneElement = SceneElement>(
  boardId: string | null,
  options: UseBoardSessionOptions<E>,
): UseBoardSessionResult<E> {
  const [state, setState] = useState<{
    session: BoardSession<E> | null
    loaded: LoadedBoard<E> | null
    error: unknown
  }>({
    session: null,
    loaded: null,
    error: null,
  })
  // Latest values without re-running the session effect.
  const latest = useRef(options)
  latest.current = options

  const enabled = options.enabled !== false
  const { mode, ownerUid, collaboration = false, epoch = 0 } = options
  const projectId = options.projectId ?? null

  useEffect(() => {
    if (!enabled || !boardId) return
    const current = latest.current
    const services = current.services === undefined ? defaultBoardCoreServices() : current.services
    if (mode === 'cloud' && !services) {
      setState({ session: null, loaded: null, error: new Error('Firebase is not configured') })
      return
    }
    // Local-only boards need only the device store, so they open when Firebase is not configured.
    const local = services?.local ?? (mode === 'local-only' ? localKeyValueBackend() : null)
    if (!local) {
      setState({ session: null, loaded: null, error: new Error('No local store available') })
      return
    }
    const session = createV2BoardSession<E>({
      boardId,
      mode,
      role: current.role,
      identity: current.identity,
      ownerUid,
      projectId,
      boardOwnerId: current.boardOwnerId ?? null,
      local,
      cloud: mode === 'cloud' ? services?.cloud : undefined,
      room: mode === 'cloud' && collaboration && services ? services.createRoom(boardId) : null,
      getRenderedElements: () => latest.current.getRenderedElements?.() ?? [],
      legacyLocalScene: current.legacyLocalScene,
      initialHead: current.initialHead,
      creation: current.creation,
      maxLiveEditors: current.maxLiveEditors,
    })
    let cancelled = false
    const unsubscribeRemote = session.remote$.subscribe((update) => {
      if (update) latest.current.onRemote?.(update)
    })
    const unsubscribeUndo = session.undoReset$.subscribe(() => latest.current.onUndoReset?.())
    setState({ session, loaded: null, error: null })
    session.load().then(
      (loaded) => {
        if (!cancelled) setState({ session, loaded, error: null })
      },
      (error) => {
        if (!cancelled) setState({ session, loaded: null, error })
      },
    )
    const onFocus = () => void session.reconcile() // B13
    const onPageHide = () => void session.flush()
    window.addEventListener('focus', onFocus)
    window.addEventListener('pagehide', onPageHide)
    return () => {
      cancelled = true
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('pagehide', onPageHide)
      unsubscribeRemote()
      unsubscribeUndo()
      session.dispose()
    }
  }, [enabled, boardId, mode, ownerUid, projectId, collaboration, epoch])

  const { session } = state
  const role = options.role
  useEffect(() => {
    session?.setRole(role)
  }, [session, role])

  // Bound per session so any Subscribable implementation (methods or arrows) works.
  const subscribe = useCallback(
    (onChange: () => void) => (session ? session.status$.subscribe(() => onChange()) : noopSubscribe()),
    [session],
  )
  const getSnapshot = useCallback(() => (session ? session.status$.get() : getLoading()), [session])
  const status = useSyncExternalStore(subscribe, getSnapshot)

  return { session, loaded: state.loaded, status, error: state.error }
}
