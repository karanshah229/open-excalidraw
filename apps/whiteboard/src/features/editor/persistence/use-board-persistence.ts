/**
 * The board editor's persistence boundary (ADR 008 §2.4), built on
 * `BoardSession` (`features/board-core`).
 *
 * Open: resolve access and metadata (v2/board-access.ts) → lazy migration
 * (`migrateBoardToV2`) when the board has no head yet → `useBoardSession`
 * loads the head (+ pending local edits) → the loaded scene becomes
 * Excalidraw's `initialData`.
 * Edit: Excalidraw `onChange` → `session.saveLocal` after real interaction only.
 * Remote: `remote$` / restore / undo resets → the Excalidraw API with
 * `captureUpdate: NEVER` (v2/scene-adapter.ts).
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { CaptureUpdateAction } from '@excalidraw/excalidraw'
import type { BinaryFiles, ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types'
import { doc, onSnapshot } from 'firebase/firestore'
import { getFirebaseAuth, getFirestoreDb } from '../../../lib/firebase'
import type { useAuth } from '../../../lib/auth-context'
import { resolveCollabUser, type CollaboratorPresence } from '../../collaboration'
import { sharingService, type BoardShareConfig } from '../../sharing/sharing-service'
import { projectCall } from '../../sharing/project-service'
import { workspaceApi } from '../../workspace/workspace-api'
import { useBoardSession } from '../../board-core/use-board-session'
import type { BoardRole, Peer, RoomMode, Subscribable } from '../../board-core/board-session'
import type { RoomIdentity } from '../../board-core/live-room'
import { replaceSceneTransform } from '../../board-core/merge'
import type { HistorySource } from '../../history/history-model'
import {
  readCurrentBoardNotes,
  readVersionBoardNotes,
  restoreBoardNotes,
  type BoardNotesContext,
} from '../../slides/notes-store'
import type { EditorRefs } from '../editor-refs'
import type { EditorStatus } from '../editor-status'
import type { BoardMeta, EditorInitialData } from '../editor-types'
import { prepareInitialElements } from '../initial-elements'
import { loadLibraryItems } from '../library'
import {
  openV2Board,
  prepareV2Scene,
  resolveV2BoardAccess,
  type PreparedV2Scene,
  type V2Access,
} from './v2/board-access'
import { createV2SceneAdapter, type V2SceneAdapter, type V2SceneDeps } from './v2/scene-adapter'
import { createV2HistorySource } from './v2/history-source'
import { editorStatusFromSync, hasUnsavedV2Changes, syncErrorText } from './v2/status-map'
import { readV1CloudDraft } from './v2/legacy-draft'
import { openMark } from './v2/open-marks'
import { prefetchRoomElements, releaseRoomPrefetch } from './v2/room-prefetch'

type AuthUser = ReturnType<typeof useAuth>['user']

openMark('editor-chunk')

export interface BoardPersistenceOptions {
  boardId: string
  refs: EditorRefs
  authUser: AuthUser
  isAuthLoading: boolean
  resolvedTheme: 'light' | 'dark'
  sceneSession: V2SceneDeps['sceneSession']
  triggerAutoCenter: () => void
  /** Publishes the scene to the MCP bridge after a local edit. */
  sendScene: (elements: any[]) => void
}

/** Opaque token for an in-flight file import; stale once the board or account changes. */
export interface ImportContext {
  epoch: number
  request: number
  uid: string | undefined
}

export interface SceneImports {
  /** True while a restore is saving. */
  isBlocked(): boolean
  /** Starts an import; invalidates any older in-flight import. */
  begin(): ImportContext
  /** The parsed file may still be applied: same board epoch, request and account, and the board is editable. */
  isApplicable(context: ImportContext): boolean
  /** Errors are reported only for the latest import of the current board. */
  isCurrent(context: ImportContext): boolean
  /** Replaces the scene as one undoable edit that wins LWW (B05), saved with reason `import`. */
  apply(
    api: ExcalidrawImperativeAPI,
    imported: { elements?: readonly any[] | null; appState?: any; files?: BinaryFiles },
  ): readonly any[]
}

/** Programmatic (MCP) access to the scene mirror and board-level actions. */
export interface PersistenceBridge {
  getElements(): any[]
  setElements(next: any[]): void
  getAppState(): Record<string, unknown>
  setAppState(next: Record<string, unknown>): void
  getFiles(): BinaryFiles
  isShared(): boolean
  canMutateCanvas(): boolean
  beginProgrammaticEdit(operationId: string): void
  endProgrammaticEdit(): void
  markShared(): void
  renameBoard(boardId: string, name: string): Promise<void>
}

export interface BoardPersistence {
  load: {
    initialData: EditorInitialData | null
    /** Bumped when a new scene is mounted; part of the Excalidraw key. */
    canvasEpoch: number
    boardMeta: BoardMeta | null
    accessDenied: boolean
    boardNotFound: boolean
    boardLoadFailed: boolean
    /** Set for Present-role recipients: the route shows `PresentationView` instead of the editor. */
    presentationConfig: BoardShareConfig | undefined
    retry(): void
  }
  status: {
    state: EditorStatus
    isReadOnly: boolean
    isSharedBoard: boolean
    /** A share was just created for this board: re-resolve access (live room). */
    markShared(): void
    /** Leave guard (B67): edits not yet saved to the cloud. */
    hasUnsavedChanges: boolean
    hasUnsavedChangesRef: MutableRefObject<boolean>
    hasPendingSave(): boolean
    isRestoreGated(): boolean
    document: { lastSyncError: string | null; revision: number | undefined }
    /** Bytes of the JSON payload for the info/status dropdowns. */
    getSceneSize(): { bytes: number; elementsCount: number }
  }
  edits: {
    onChange: V2SceneAdapter['onChange']
    flush(): Promise<void>
    imports: SceneImports
    /** Current scene mirror (Share dialog, Make a copy). */
    getScene(): { elements: any[]; appState: Record<string, unknown>; files: BinaryFiles }
  }
  room: {
    activeCollaborators: CollaboratorPresence[]
    onPointerUpdate(payload: { pointer: { x: number; y: number } }): void
    /** Beyond the live editor cap: view only, spectator banner. */
    isSpectator: boolean
    /** Collaboration banner (B55); informational, the canvas stays editable. */
    isTransitioningCollab: boolean
    isRefreshingAfterReconnect: boolean
  }
  history: {
    source: HistorySource | undefined
    open: boolean
    setOpen: Dispatch<SetStateAction<boolean>>
    restorationBlocked: boolean
    isLocal: boolean
    isDirty(): Promise<boolean>
    onRestoreStart(): void
    onRestoreComplete(): Promise<void>
    onRestoreFailed(): void
  }
  actions: {
    renameBoard(name: string, meta: BoardMeta): Promise<void>
    /** "Conflict" (an unreadable head): re-read and merge the cloud scene. */
    resolveConflict(): Promise<void>
  }
  bridge: PersistenceBridge
}

type Allowed = Extract<V2Access, { kind: 'allowed' }>
interface Opened {
  boardId: string
  access: V2Access | null
  uid: string | null
  identity: RoomIdentity
}

const FALLBACK_IDENTITY: RoomIdentity = { uid: 'local-user', name: 'You', color: '#2563EB' }
const NO_PEERS: Peer[] = []
/** Banner shown when a second person joins after we were solo for a while (B55). */
const COLLAB_BANNER_MS = 700
/** Coalesces bursts of access-document changes into one re-resolution. */
const ACCESS_DEBOUNCE_MS = 250
/** Polling while denied (a grant can arrive) or while the share policy could not be read (B70). */
const DENIED_POLL_MS = 4000
const POLICY_RETRY_MS = 15_000
const SOLO_BEFORE_BANNER_MS = 1000
/** A head read while opening is handed to the session's first load only while it is this fresh. */
const INITIAL_HEAD_MAX_AGE_MS = 10_000
/** The room's own listeners attach while the early room read is still active (room-prefetch.ts). */
const ROOM_PREFETCH_LINGER_MS = 5_000

/** Tests only (DEV / emulator builds): a lower live editor cap, so the spectator view is reachable. */
function liveEditorCapOverride(): number | undefined {
  if (!import.meta.env.DEV && import.meta.env.VITE_USE_FIREBASE_EMULATOR !== 'true') return undefined
  try {
    const value = Number(window.localStorage.getItem('board-core:max-live-editors'))
    return Number.isInteger(value) && value > 0 ? value : undefined
  } catch {
    return undefined
  }
}

function identityFor(sessionId: string): RoomIdentity {
  const user = getFirebaseAuth()?.currentUser
  if (!user) return FALLBACK_IDENTITY
  const collab = resolveCollabUser(user, sessionId)
  return {
    uid: collab.uid,
    name: collab.displayName,
    color: collab.color,
    ...(collab.avatarUrl ? { avatarUrl: collab.avatarUrl } : {}),
  }
}

function useSubscribable<T>(source: Subscribable<T> | null | undefined, fallback: T): T {
  const subscribe = useCallback(
    (onChange: () => void) => (source ? source.subscribe(() => onChange()) : () => {}),
    [source],
  )
  const getSnapshot = useCallback(() => (source ? source.get() : fallback), [source, fallback])
  return useSyncExternalStore(subscribe, getSnapshot)
}

export function useBoardPersistence(options: BoardPersistenceOptions): BoardPersistence {
  const { boardId, refs, authUser, isAuthLoading, resolvedTheme, sceneSession, triggerAutoCenter, sendScene } = options
  const queryClient = useQueryClient()
  const resolvedThemeRef = useRef(resolvedTheme)
  resolvedThemeRef.current = resolvedTheme

  const [opened, setOpened] = useState<Opened | null>(null)
  const openedRef = useRef(opened)
  openedRef.current = opened
  const [accessRevision, setAccessRevision] = useState(0)
  const [loadFailed, setLoadFailed] = useState(false)
  const [initialData, setInitialData] = useState<EditorInitialData | null>(null)
  const [canvasEpoch, setCanvasEpoch] = useState(0)
  const [boardMeta, setBoardMeta] = useState<BoardMeta | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [restorationBlocked, setRestorationBlocked] = useState(false)
  const restorationBlockedRef = useRef(false)
  restorationBlockedRef.current = restorationBlocked
  const [isTransitioningCollab, setIsTransitioningCollab] = useState(false)
  const [presentationConfig, setPresentationConfig] = useState<BoardShareConfig | undefined>()
  const initialDataBoardRef = useRef<string | null>(null)
  /**
   * The head read (or written by the migration) while opening, handed once to the session's first
   * load so it is not read again. The head listener and the CAS still catch anything newer.
   */
  const initialHeadRef = useRef<{ boardId: string; at: number; initial: PreparedV2Scene['initial'] } | null>(null)

  // ---- open: access, metadata, lazy migration ----
  useEffect(() => {
    if (isAuthLoading) return
    let active = true
    const previous = openedRef.current
    const refresh = Boolean(previous && previous.boardId === boardId && previous.access)
    if (!refresh) {
      refs.boardEpochRef.current++
      initialDataBoardRef.current = null
      setOpened(null)
      setInitialData(null)
      setBoardMeta(null)
      setHistoryOpen(false)
      setRestorationBlocked(false)
      setPresentationConfig(undefined)
      setLoadFailed(false)
      refs.elementsRef.current = []
      refs.filesRef.current = {}
      refs.appStateRef.current = {}
    }
    void (async () => {
      try {
        // First open: the head is read in parallel with the access reads (refreshes skip it).
        const opening = refresh
          ? { access: await resolveV2BoardAccess(boardId, authUser), prefetch: undefined }
          : await openV2Board(boardId, authUser)
        let access = opening.access
        if (!active) return
        if (access.kind === 'allowed' && !refresh) {
          const { migrated, initial } = await prepareV2Scene(boardId, access, opening.prefetch)
          if (!active) return
          initialHeadRef.current = { boardId, at: Date.now(), initial }
          // The first-open migration also creates a new board's share policy (migrateBoardToV2).
          // Pick it up now, so the session starts with the live room instead of being rebuilt when
          // the policy listener fires a moment later (which reloaded the editor right after open).
          openMark('prepared')
          if (migrated) {
            // The call also mirrored the access to the Realtime Database: the room read can start
            // now (a listener started before the call was denied).
            prefetchRoomElements(boardId)
            if (access.kind === 'allowed' && access.mode === 'cloud' && !access.isShared)
              access = await resolveV2BoardAccess(boardId, authUser)
          }
        }
        openMark('opened')
        if (!active) return
        const uid =
          access.kind === 'allowed' && access.mode === 'local-only'
            ? null
            : (getFirebaseAuth()?.currentUser?.uid ?? null)
        const next: Opened = { boardId, access, uid, identity: identityFor(refs.sessionIdRef.current) }
        // Live re-resolution runs on every watched change; an unchanged answer changes nothing.
        if (refresh && previous && JSON.stringify(previous) === JSON.stringify(next)) return
        if (access.kind !== 'allowed') {
          // The editor unmounts; a later grant mounts a fresh canvas from the then-current scene.
          initialDataBoardRef.current = null
          setInitialData(null)
        }
        setOpened(next)
        if (access.kind === 'allowed') {
          // A re-check also carries a rename made elsewhere: collaborators read the policy's name,
          // owners their own copy (board-access.ts), so the fresh name is never older.
          setBoardMeta(access.meta)
          if (access.role === 'presentation') setPresentationConfig((current) => current ?? access.shareConfig)
        }
      } catch (error) {
        console.error('Failed to open board:', error)
        if (active && !refresh) setLoadFailed(true)
      }
    })()
    return () => {
      active = false
    }
  }, [boardId, authUser?.uid, isAuthLoading, accessRevision])

  // The early room read never outlives the board.
  useEffect(() => () => releaseRoomPrefetch(boardId), [boardId])

  const access = opened?.boardId === boardId ? opened.access : null
  const allowed: Allowed | null = access?.kind === 'allowed' ? access : null
  const accessDenied = access?.kind === 'denied'
  const boardNotFound = access?.kind === 'not-found'
  const role = allowed?.role ?? null
  const isPresentation = role === 'presentation'
  const sessionRole: BoardRole = role === 'owner' ? 'owner' : role === 'editor' ? 'editor' : 'viewer'
  const isLocalOnly = allowed?.mode === 'local-only'
  const collaboration = Boolean(allowed?.isShared && allowed.mode === 'cloud' && !allowed.projectDeleted)
  const enabled = Boolean(allowed && !isPresentation)

  // ---- the session ----
  // A restored project (B73): a fresh session re-reads this device's pending record and saves it.
  const [sessionEpoch, setSessionEpoch] = useState(0)
  const deletedRef = useRef<{ boardId: string; deleted: boolean } | null>(null)
  const sessionProjectDeleted = Boolean(allowed?.projectDeleted)
  useEffect(() => {
    if (!allowed) return
    const previousState = deletedRef.current
    deletedRef.current = { boardId, deleted: sessionProjectDeleted }
    if (previousState?.boardId === boardId && previousState.deleted && !sessionProjectDeleted)
      setSessionEpoch((epoch) => epoch + 1)
  }, [boardId, Boolean(allowed), sessionProjectDeleted])

  const adapterDeps = useRef<V2SceneDeps>(null!)
  const [adapter] = useState(() => createV2SceneAdapter(refs, () => adapterDeps.current))
  const { session, loaded, status, error } = useBoardSession(boardId, {
    enabled,
    mode: isLocalOnly ? 'local-only' : 'cloud',
    role: sessionRole,
    identity: opened?.identity ?? FALLBACK_IDENTITY,
    ownerUid: opened?.uid ?? null,
    projectId: allowed?.projectId ?? null,
    boardOwnerId: allowed?.ownerId ?? null,
    collaboration,
    getRenderedElements: () => (refs.apiRef.current?.getSceneElementsIncludingDeleted() as any[]) ?? [],
    onRemote: (update) => adapter.applyRemote(update),
    onUndoReset: () => adapter.clearUndo(),
    legacyLocalScene: isLocalOnly
      ? async () => {
          const document = await workspaceApi.loadBoard(boardId)
          return document?.scene?.elements?.length
            ? {
                elements: document.scene.elements as any[],
                appState: (document.scene.appState ?? {}) as any,
                files: (document.scene.files ?? {}) as any,
              }
            : null
        }
      : // Cloud boards: unsynced v1 local edits, imported once on the first open on this device (owner/editor).
        sessionRole !== 'viewer'
        ? () => readV1CloudDraft(boardId, getFirebaseAuth()?.currentUser?.uid ?? null)
        : undefined,
    initialHead: () => {
      const known = initialHeadRef.current
      initialHeadRef.current = null
      return known?.boardId === boardId && Date.now() - known.at < INITIAL_HEAD_MAX_AGE_MS ? known.initial : null
    },
    maxLiveEditors: liveEditorCapOverride(),
    epoch: sessionEpoch,
  })
  const liveSession = enabled && session?.boardId === boardId ? session : null
  const sessionRef = useRef(liveSession)
  sessionRef.current = liveSession

  useEffect(() => {
    if (!enabled || !error || loaded) return
    // The session could not download the board (it never saves or joins the room without it).
    // Also when a session was re-created on an open board: unmount the canvas, whose edits the
    // failed session would refuse, and show "Could not load board" with Retry.
    initialDataBoardRef.current = null
    setInitialData(null)
    setLoadFailed(true)
  }, [enabled, error, loaded])

  // ---- loaded scene → initialData (or a merge when the session was re-created on the same board) ----
  useEffect(() => {
    if (!liveSession || !loaded || loaded.boardId !== boardId) return
    const api = refs.apiRef.current
    if (initialDataBoardRef.current === boardId && api) {
      adapter.reset(api.getSceneElementsIncludingDeleted())
      adapter.applyScene(loaded.scene, { clearUndo: false })
      return
    }
    openMark('session-loaded')
    releaseRoomPrefetch(boardId, ROOM_PREFETCH_LINGER_MS)
    const scene = loaded.scene
    adapter.reset(scene.elements)
    refs.elementsRef.current = [...scene.elements]
    refs.filesRef.current = scene.files as unknown as BinaryFiles
    refs.appStateRef.current = { ...scene.appState }
    refs.awaitingInitialSceneRef.current = true
    initialDataBoardRef.current = boardId
    setCanvasEpoch((epoch) => epoch + 1)
    setInitialData({
      elements: prepareInitialElements(scene.elements),
      files: scene.files as unknown as BinaryFiles,
      appState: {
        ...scene.appState,
        theme: resolvedThemeRef.current,
        viewBackgroundColor: (scene.appState as Record<string, unknown>).viewBackgroundColor || 'transparent',
      },
      libraryItems: loadLibraryItems(),
    })
    triggerAutoCenter()
  }, [liveSession, loaded])

  // ---- room: mode, peers, cursors, collab banner ----
  const roomMode = useSubscribable<RoomMode>(liveSession?.room.mode$, 'off')
  const peers = useSubscribable<Peer[]>(liveSession?.room.peers$, NO_PEERS)
  // Beyond the live editor cap a tab only watches, with the spectator banner.
  const isSpectator = useSubscribable<boolean>(liveSession?.room.spectator$, false)
  const soloSinceRef = useRef<number>(Date.now())
  const previousModeRef = useRef<RoomMode>('off')
  useEffect(() => {
    const previous = previousModeRef.current
    previousModeRef.current = roomMode
    if (roomMode === 'solo' && previous !== 'solo') soloSinceRef.current = Date.now()
    if (roomMode !== 'collab' || previous !== 'solo' || Date.now() - soloSinceRef.current < SOLO_BEFORE_BANNER_MS)
      return
    setIsTransitioningCollab(true)
    const timer = window.setTimeout(() => setIsTransitioningCollab(false), COLLAB_BANNER_MS)
    return () => {
      window.clearTimeout(timer)
      setIsTransitioningCollab(false)
    }
  }, [roomMode])

  const activeCollaborators = useMemo<CollaboratorPresence[]>(
    () =>
      peers.map((peer) => ({
        userId: peer.uid,
        sessionId: peer.sessionId,
        displayName: peer.name,
        color: peer.color,
        avatarUrl: peer.avatarUrl,
        isAnonymous: peer.name.startsWith('Anonymous '),
        cursor: peer.cursor,
        selectedElementIds: peer.selectedIds,
        lastSeen: 0,
      })),
    [peers],
  )
  useEffect(() => {
    const api = refs.apiRef.current
    if (!api) return
    const collaborators = new Map<string, any>()
    for (const peer of peers) {
      if (!peer.cursor) continue
      collaborators.set(peer.sessionId, {
        pointer: { x: peer.cursor.x, y: peer.cursor.y, tool: 'pointer' },
        button: 'up',
        username: peer.name,
        color: { background: peer.color, stroke: peer.color },
        avatarUrl: peer.avatarUrl,
        selectedElementIds: Object.fromEntries(peer.selectedIds.map((id) => [id, true])),
      })
    }
    api.updateScene({ collaborators } as any)
  }, [peers, initialData])

  const onPointerUpdate = useCallback((payload: { pointer: { x: number; y: number } }) => {
    const room = sessionRef.current?.room
    if (!room || !payload?.pointer) return
    const selected = Object.keys((refs.appStateRef.current.selectedElementIds as Record<string, boolean>) ?? {})
    room.setCursor({ x: payload.pointer.x, y: payload.pointer.y }, selected)
  }, [])

  // ---- live access changes (B48, B72, B73) ----
  // Re-resolve access (debounced) whenever a document the decision in `resolveV2BoardAccess`
  // reads changes: the board's share view and the caller's member record, the inherited project's
  // view and member record, and this device's workspace record (project deleted or restored).
  // A listener the rules close (revoked link, removed invitee, project gate) also re-resolves.
  // Poll while denied (a grant can arrive) or while the policy could not be read (B70).
  const currentUser = getFirebaseAuth()?.currentUser
  const verifiedEmail = currentUser?.emailVerified ? (currentUser.email?.trim().toLowerCase() ?? null) : null
  const inheritedProjectId =
    allowed?.shareConfig?.projectId && allowed.shareConfig.inheritProjectAccess !== false
      ? allowed.shareConfig.projectId
      : null
  const policyUnavailable = Boolean(allowed?.policyUnavailable)
  const projectDeletedNow = Boolean(allowed?.projectDeleted)
  useEffect(() => {
    const db = getFirestoreDb()
    if (!db || isLocalOnly) return
    if (accessDenied || policyUnavailable) {
      // A failing policy read takes up to ~12 s; retry less often so each attempt can finish.
      const every = accessDenied ? DENIED_POLL_MS : POLICY_RETRY_MS
      const timer = window.setInterval(() => setAccessRevision((revision) => revision + 1), every)
      return () => window.clearInterval(timer)
    }
    if (!allowed) return
    let timer: number | undefined
    const reresolve = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => setAccessRevision((revision) => revision + 1), ACCESS_DEBOUNCE_MS)
    }
    const paths = [`boardShareViews/${boardId}`]
    if (verifiedEmail) paths.push(`boardShareViews/${boardId}/members/${verifiedEmail}`)
    if (inheritedProjectId) {
      paths.push(`projectShareViews/${inheritedProjectId}`)
      if (verifiedEmail) paths.push(`projectShareViews/${inheritedProjectId}/members/${verifiedEmail}`)
    }
    // Every snapshot counts, the first too: a change can land between the last resolve and the
    // listener attaching. An error ends the listener (Firestore); it re-attaches when access changes.
    const unsubscribers = paths.map((path) => onSnapshot(doc(db, path), reresolve, reresolve))
    const onWorkspaceChange = () => {
      void workspaceApi
        .loadBoard(boardId)
        .then((document) => {
          if ((document?.syncStatus === 'sync-blocked') !== projectDeletedNow) reresolve()
        })
        .catch(() => {})
    }
    window.addEventListener('workspace-changed', onWorkspaceChange)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('workspace-changed', onWorkspaceChange)
      for (const unsubscribe of unsubscribers) unsubscribe()
    }
  }, [
    boardId,
    Boolean(allowed),
    isLocalOnly,
    accessDenied,
    policyUnavailable,
    verifiedEmail,
    inheritedProjectId,
    allowed?.role,
    allowed?.isShared,
    allowed?.shareConfig?.projectRole,
    projectDeletedNow,
  ])

  // ---- Present role: live slides from the head (via the share reader) ----
  useEffect(() => {
    if (!isPresentation) return
    return sharingService.subscribeToSharedBoard(boardId, (config) => setPresentationConfig(config))
  }, [boardId, isPresentation])

  // ---- status ----
  const projectDeleted = Boolean(allowed?.projectDeleted)
  const state = !allowed ? 'Loading board' : editorStatusFromSync(status, { projectDeleted })
  const statusReadOnly = status.readOnly !== null && status.readOnly !== 'reconnecting'
  const isReadOnly = !allowed || sessionRole === 'viewer' || projectDeleted || (Boolean(loaded) && statusReadOnly)
  const isRefreshingAfterReconnect = status.kind === 'reconnecting'
  // The collab banner is informational (see board-canvas.tsx): edits continue while it shows.
  const canEdit = !isReadOnly && !restorationBlocked && !isRefreshingAfterReconnect && !isSpectator
  const canEditRef = useRef(canEdit)
  canEditRef.current = canEdit
  const hasUnsavedChanges = hasUnsavedV2Changes(status, {
    readOnly: isReadOnly && !(status.pending && status.readOnly === 'blocked'),
    presentation: isPresentation,
    accessDenied,
  })
  const hasUnsavedChangesRef = useRef(hasUnsavedChanges)
  hasUnsavedChangesRef.current = hasUnsavedChanges
  const statusRef = useRef(status)
  statusRef.current = status

  refs.isSharedBoardRef.current = Boolean(allowed?.isShared)

  adapterDeps.current = { session: liveSession, canEdit, sceneSession, triggerAutoCenter, sendScene }

  const flush = useCallback(async () => {
    await sessionRef.current?.flush()
  }, [])

  // ---- history ----
  const noteIdentity = isLocalOnly
    ? 'local-user'
    : (authUser?.uid ?? getFirebaseAuth()?.currentUser?.uid ?? 'local-user')
  const notesProjectId = allowed?.projectId ?? ''
  const historySource = useMemo(() => {
    if (!liveSession || sessionRole === 'viewer') return undefined
    const notes: BoardNotesContext = { identity: noteIdentity, boardId, projectId: notesProjectId, cloud: !isLocalOnly }
    return createV2HistorySource({
      getCurrentNotes: () => readCurrentBoardNotes(notes),
      getVersionNotes: (version) => readVersionBoardNotes(notes, version),
      restoreNotes: (target) => restoreBoardNotes(notes, target),
      history: liveSession.history,
      isLocal: isLocalOnly,
      getCurrentScene: () => ({
        elements: refs.elementsRef.current,
        appState: refs.appStateRef.current as any,
        files: refs.filesRef.current as any,
      }),
      applyRestore: (result) => adapter.applyScene(result.scene, { clearUndo: true }),
    })
  }, [liveSession, sessionRole, isLocalOnly, noteIdentity, notesProjectId])

  // ---- rename ----
  const renameBoard = useCallback(
    async (trimmed: string, meta: BoardMeta) => {
      setBoardMeta((prev) => (prev ? { ...prev, boardName: trimmed } : prev))
      const epoch = refs.boardEpochRef.current
      try {
        const current = openedRef.current?.access
        const cloud = current?.kind === 'allowed' && current.mode === 'cloud'
        if (cloud && current.role === 'editor') {
          // Editors rename too: the callable writes the owner's metadata document and the share
          // policy, authorized for the owner and editors.
          await projectCall('renameBoardV2', { boardId, name: trimmed })
        } else {
          const saved = await workspaceApi.renameBoard(boardId, trimmed)
          if (cloud && current.isShared) {
            const config = await sharingService.getShareConfig(boardId)
            if (config.ownerId === getFirebaseAuth()?.currentUser?.uid)
              await sharingService.saveShareConfig({ ...config, boardName: trimmed })
            else if (!saved) throw new Error('Only the board owner or an editor can rename a shared board.')
          } else if (!saved && cloud) {
            throw new Error('Only the board owner or an editor can rename this board.')
          }
        }
        queryClient.invalidateQueries({ queryKey: ['workspace'] })
      } catch (renameError) {
        console.error('Board rename failed:', renameError)
        if (epoch === refs.boardEpochRef.current)
          setBoardMeta((prev) => (prev ? { ...prev, boardName: meta.boardName } : prev))
      }
    },
    [boardId, queryClient],
  )
  const renameBoardFromBridge = useCallback(
    async (targetBoardId: string, newName: string) => {
      await workspaceApi.renameBoard(targetBoardId, newName)
      if (targetBoardId === boardId) setBoardMeta((prev) => (prev ? { ...prev, boardName: newName } : prev))
      queryClient.invalidateQueries({ queryKey: ['workspace'] })
    },
    [boardId, queryClient],
  )

  // ---- DEV diagnostics (tests and the measurement harness read these) ----
  useEffect(() => {
    if (!import.meta.env.DEV && import.meta.env.VITE_USE_FIREBASE_EMULATOR !== 'true') return
    const win = window as any
    win.__boardCoreV2 = {
      session: liveSession,
      status,
      roomMode,
      spectator: isSpectator,
      peers: peers.length,
      boardId,
      accessRevision,
      sessions:
        win.__boardCoreV2?.boardId === boardId && win.__boardCoreV2.session !== liveSession
          ? (win.__boardCoreV2.sessions ?? 0) + 1
          : (win.__boardCoreV2?.sessions ?? 0),
    }
    win.__lazyCollab = { isLazyCollabActive: roomMode === 'collab', isTransitioningCollab, activeCollaborators }
  }, [
    liveSession,
    status,
    roomMode,
    peers,
    isTransitioningCollab,
    activeCollaborators,
    boardId,
    accessRevision,
    isSpectator,
  ])

  const { apiRef, elementsRef, filesRef, appStateRef } = refs

  const getSceneSize = () => {
    const scene = { elements: elementsRef.current, files: filesRef.current, appState: appStateRef.current }
    return {
      bytes: new TextEncoder().encode(JSON.stringify(scene)).length,
      elementsCount: elementsRef.current.filter((element) => !element.isDeleted).length,
    }
  }

  const imports: SceneImports = {
    isBlocked: () => restorationBlockedRef.current,
    begin() {
      return {
        epoch: refs.boardEpochRef.current,
        request: ++refs.importRequestRef.current,
        uid: getFirebaseAuth()?.currentUser?.uid,
      }
    },
    isApplicable(context) {
      return (
        context.epoch === refs.boardEpochRef.current &&
        context.request === refs.importRequestRef.current &&
        context.uid === getFirebaseAuth()?.currentUser?.uid &&
        canEditRef.current
      )
    },
    isCurrent(context) {
      return context.epoch === refs.boardEpochRef.current && context.request === refs.importRequestRef.current
    },
    apply(api, imported) {
      const elements = replaceSceneTransform(
        api.getSceneElementsIncludingDeleted() as any[],
        (imported.elements ?? []) as any[],
      )
      refs.userHasInteractedRef.current = true
      refs.awaitingInitialSceneRef.current = false
      if (imported.files) api.addFiles(Object.values(imported.files))
      api.updateScene({
        elements: elements as any,
        appState: { ...imported.appState, theme: resolvedThemeRef.current },
        captureUpdate: CaptureUpdateAction.IMMEDIATELY,
      })
      adapter.save('import')
      return elements
    },
  }

  const bridge: PersistenceBridge = {
    getElements: () => elementsRef.current,
    setElements: (next) => {
      elementsRef.current = next
    },
    getAppState: () => appStateRef.current,
    setAppState: (next) => {
      appStateRef.current = next
    },
    getFiles: () => filesRef.current,
    isShared: () => refs.isSharedBoardRef.current,
    canMutateCanvas: () => canEditRef.current && Boolean(apiRef.current),
    beginProgrammaticEdit: (operationId) => {
      refs.userHasInteractedRef.current = true
      refs.operationRef.current = operationId
    },
    endProgrammaticEdit: () => {
      refs.operationRef.current = null
    },
    markShared: () => setAccessRevision((revision) => revision + 1),
    renameBoard: renameBoardFromBridge,
  }

  return {
    load: {
      initialData,
      canvasEpoch,
      boardMeta,
      accessDenied,
      boardNotFound,
      boardLoadFailed: loadFailed,
      presentationConfig: isPresentation ? presentationConfig : undefined,
      retry: () => {
        setLoadFailed(false)
        openedRef.current = null
        setOpened(null)
        setAccessRevision((revision) => revision + 1)
      },
    },
    status: {
      state,
      isReadOnly,
      isSharedBoard: Boolean(allowed?.isShared),
      markShared: () => setAccessRevision((revision) => revision + 1),
      hasUnsavedChanges,
      hasUnsavedChangesRef,
      hasPendingSave: () => statusRef.current.pending,
      isRestoreGated: () => restorationBlockedRef.current,
      document: { lastSyncError: syncErrorText(status), revision: status.revision ?? undefined },
      getSceneSize,
    },
    edits: {
      onChange: adapter.onChange,
      flush,
      imports,
      getScene: () => ({ elements: elementsRef.current, appState: appStateRef.current, files: filesRef.current }),
    },
    room: {
      activeCollaborators,
      onPointerUpdate,
      isSpectator,
      isTransitioningCollab,
      isRefreshingAfterReconnect,
    },
    history: {
      source: historySource,
      open: historyOpen,
      setOpen: setHistoryOpen,
      restorationBlocked,
      isLocal: isLocalOnly,
      // A restore merges with pending edits by LWW instead of discarding them, so no data-loss prompt.
      isDirty: async () => false,
      onRestoreStart: () => setRestorationBlocked(true),
      onRestoreComplete: async () => setRestorationBlocked(false),
      onRestoreFailed: () => setRestorationBlocked(false),
    },
    actions: {
      renameBoard,
      // No conflict view for valid scenes (offline edits merge by LWW); an invalid head is re-read.
      resolveConflict: async () => {
        await sessionRef.current?.reconcile()
      },
    },
    bridge,
  }
}
