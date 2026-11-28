/**
 * The board editor's persistence boundary (ADR 008 §2.4), built on
 * `BoardSession` (`features/board-core`).
 *
 * Open: resolve access and metadata (use-board-open.ts, v2/board-access.ts) → lazy migration
 * (`migrateBoardToV2`) when the board has no head yet → `useBoardSession` loads the head (+ pending
 * local edits) → the loaded scene becomes Excalidraw's `initialData`. A board created on this
 * device opens from this device's copy at once while its head is created in the background.
 * Edit: Excalidraw `onChange` → `session.saveLocal` after real interaction only.
 * Remote: `remote$` / restore / undo resets → the Excalidraw API with
 * `captureUpdate: NEVER` (v2/scene-adapter.ts).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { BinaryFiles } from '@excalidraw/excalidraw/types'
import { getFirebaseAuth } from '../../../lib/firebase'
import { sharingService } from '../../sharing/sharing-service'
import { workspaceApi } from '../../workspace/workspace-api'
import { useBoardSession } from '../../board-core/use-board-session'
import type { BoardScene, BoardSession, LoadedBoard, SyncStatus } from '../../board-core/board-session'
import { readCurrentBoardNotes, readVersionBoardNotes, restoreBoardNotes } from '../../slides/notes-store'
import type { EditorRefs } from '../editor-refs'
import type { EditorInitialData } from '../editor-types'
import { prepareInitialElements } from '../initial-elements'
import { loadLibraryItems } from '../library'
import { useAccessWatch } from './use-access-watch'
import { useBoardOpen, FALLBACK_IDENTITY } from './use-board-open'
import { useBoardRename } from './board-rename'
import { createPersistenceBridge, createSceneImports, sceneSize } from './editor-bridge'
import type { BoardPersistence, BoardPersistenceOptions } from './persistence-types'
import { useRoomState, type RoomState } from './use-room-state'
import { createV2SceneAdapter, type V2SceneAdapter, type V2SceneDeps } from './v2/scene-adapter'
import { createV2HistorySource } from './v2/history-source'
import { accessFlags, editingFlags, editorStatusFromSync, syncErrorText } from './v2/status-map'
import { readV1CloudDraft } from './v2/legacy-draft'
import { openMark } from './v2/open-marks'
import { releaseRoomPrefetch } from './v2/room-prefetch'

export type {
  BoardPersistence,
  BoardPersistenceOptions,
  ImportContext,
  PersistenceBridge,
  SceneImports,
} from './persistence-types'

openMark('editor-chunk')

/** The room's own listeners attach while the early room read is still active (room-prefetch.ts). */
const ROOM_PREFETCH_LINGER_MS = 5_000

const isTestBuild = () => import.meta.env.DEV || import.meta.env.VITE_USE_FIREBASE_EMULATOR === 'true'
const currentUid = () => getFirebaseAuth()?.currentUser?.uid ?? null

/** Tests only (DEV / emulator builds): a lower live editor cap, so the spectator view is reachable. */
function liveEditorCapOverride(): number | undefined {
  if (!isTestBuild()) return undefined
  try {
    const value = Number(window.localStorage.getItem('board-core:max-live-editors'))
    return Number.isInteger(value) && value > 0 ? value : undefined
  } catch {
    return undefined
  }
}

/** The one-time import of a v1 scene for a board this device has no v2 record of. */
function legacySceneSource(
  boardId: string,
  isLocalOnly: boolean,
  isViewer: boolean,
): (() => Promise<BoardScene<any> | null>) | undefined {
  if (isLocalOnly) return () => legacyLocalBoard(boardId)
  // Cloud boards: unsynced v1 local edits, imported once on the first open on this device (owner/editor).
  return isViewer ? undefined : () => readV1CloudDraft(boardId, currentUid())
}

async function legacyLocalBoard(boardId: string): Promise<BoardScene<any> | null> {
  const scene = (await workspaceApi.loadBoard(boardId))?.scene
  if (!scene?.elements?.length) return null
  return {
    elements: scene.elements as any[],
    appState: (scene.appState ?? {}) as any,
    files: (scene.files ?? {}) as any,
  }
}

function initialDataFor(scene: BoardScene<any>, theme: 'light' | 'dark'): EditorInitialData {
  return {
    elements: prepareInitialElements(scene.elements),
    files: scene.files as unknown as BinaryFiles,
    appState: {
      ...scene.appState,
      theme,
      viewBackgroundColor: (scene.appState as Record<string, unknown>).viewBackgroundColor || 'transparent',
    },
    libraryItems: loadLibraryItems(),
  }
}

/** The loaded scene becomes the canvas's `initialData`, or merges into the canvas of a re-created session. */
function useCanvasScene(
  boardId: string,
  refs: EditorRefs,
  adapter: V2SceneAdapter,
  themeRef: { current: 'light' | 'dark' },
  triggerAutoCenter: () => void,
) {
  const [initialData, setInitialData] = useState<EditorInitialData | null>(null)
  const [canvasEpoch, setCanvasEpoch] = useState(0)
  const mountedBoardRef = useRef<string | null>(null)
  const unmountCanvas = () => {
    mountedBoardRef.current = null
    setInitialData(null)
  }
  const mount = (loaded: LoadedBoard<any>) => {
    const api = refs.apiRef.current
    if (mountedBoardRef.current === boardId && api) {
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
    mountedBoardRef.current = boardId
    setCanvasEpoch((epoch) => epoch + 1)
    setInitialData(initialDataFor(scene, themeRef.current))
    triggerAutoCenter()
  }
  return { initialData, canvasEpoch, unmountCanvas, mount }
}

/** Tests and the measurement harness read these (DEV / emulator builds only). */
function useDevDiagnostics(
  session: BoardSession<any> | null,
  status: SyncStatus,
  room: RoomState,
  boardId: string,
  accessRevision: number,
) {
  useEffect(() => {
    if (!isTestBuild()) return
    const win = window as any
    const previous = win.__boardCoreV2
    const sessions = previous?.sessions ?? 0
    win.__boardCoreV2 = {
      session,
      status,
      roomMode: room.roomMode,
      spectator: room.isSpectator,
      peers: room.peerCount,
      boardId,
      accessRevision,
      sessions: previous?.boardId === boardId && previous.session !== session ? sessions + 1 : sessions,
    }
    win.__lazyCollab = {
      isLazyCollabActive: room.roomMode === 'collab',
      isTransitioningCollab: room.isTransitioningCollab,
      activeCollaborators: room.activeCollaborators,
    }
  }, [
    session,
    status,
    room.roomMode,
    room.peerCount,
    room.isTransitioningCollab,
    room.activeCollaborators,
    boardId,
    accessRevision,
    room.isSpectator,
  ])
}

export function useBoardPersistence(options: BoardPersistenceOptions): BoardPersistence {
  const { boardId, refs, authUser, isAuthLoading, resolvedTheme, sceneSession, triggerAutoCenter, sendScene } = options
  const themeRef = useRef(resolvedTheme)
  themeRef.current = resolvedTheme
  const [historyOpen, setHistoryOpen] = useState(false)
  const [restorationBlocked, setRestorationBlocked] = useState(false)
  const restorationBlockedRef = useRef(false)
  restorationBlockedRef.current = restorationBlocked

  const adapterDeps = useRef<V2SceneDeps>(null!)
  const [adapter] = useState(() => createV2SceneAdapter(refs, () => adapterDeps.current))
  const canvas = useCanvasScene(boardId, refs, adapter, themeRef, triggerAutoCenter)
  const open = useBoardOpen({
    boardId,
    authUser,
    isAuthLoading,
    refs,
    unmountCanvas: canvas.unmountCanvas,
    onNewBoard: () => {
      canvas.unmountCanvas()
      setHistoryOpen(false)
      setRestorationBlocked(false)
    },
  })
  const { opened } = open
  const flags = accessFlags(opened?.boardId === boardId ? opened.access : null)
  const { allowed, sessionRole, isLocalOnly, isPresentation } = flags

  // ---- the session ----
  // A restored project (B73): a fresh session re-reads this device's pending record and saves it.
  const [sessionEpoch, setSessionEpoch] = useState(0)
  const deletedRef = useRef<{ boardId: string; deleted: boolean } | null>(null)
  useEffect(() => {
    if (!allowed) return
    const previousState = deletedRef.current
    deletedRef.current = { boardId, deleted: flags.projectDeleted }
    if (previousState?.boardId === boardId && previousState.deleted && !flags.projectDeleted)
      setSessionEpoch((epoch) => epoch + 1)
  }, [boardId, Boolean(allowed), flags.projectDeleted])

  const { session, loaded, status, error } = useBoardSession(boardId, {
    enabled: flags.enabled,
    mode: isLocalOnly ? 'local-only' : 'cloud',
    role: sessionRole,
    identity: opened?.identity ?? FALLBACK_IDENTITY,
    ownerUid: opened?.uid ?? null,
    projectId: allowed?.projectId ?? null,
    boardOwnerId: allowed?.ownerId ?? null,
    // A board created here and opened before its head exists becomes shared once the head is
    // created (use-board-open.ts `creating`): the same session then keeps working.
    collaboration: flags.collaboration || Boolean(opened?.creating && opened.boardId === boardId),
    getRenderedElements: () => (refs.apiRef.current?.getSceneElementsIncludingDeleted() as any[]) ?? [],
    onRemote: (update) => adapter.applyRemote(update),
    onUndoReset: () => adapter.clearUndo(),
    legacyLocalScene: legacySceneSource(boardId, isLocalOnly, sessionRole === 'viewer'),
    initialHead: open.takeInitialHead,
    creation: open.takeCreation,
    maxLiveEditors: liveEditorCapOverride(),
    epoch: sessionEpoch,
  })
  const liveSession = flags.enabled && session?.boardId === boardId ? session : null
  const sessionRef = useRef(liveSession)
  sessionRef.current = liveSession

  useEffect(() => {
    if (!flags.enabled || !error || loaded) return
    // The session could not download the board (it never saves or joins the room without it).
    // Also when a session was re-created on an open board: unmount the canvas, whose edits the
    // failed session would refuse, and show "Could not load board" with Retry.
    canvas.unmountCanvas()
    open.setLoadFailed(true)
  }, [flags.enabled, error, loaded])

  // ---- loaded scene → initialData (or a merge when the session was re-created on the same board) ----
  useEffect(() => {
    if (liveSession && loaded?.boardId === boardId) canvas.mount(loaded)
  }, [liveSession, loaded])

  const room = useRoomState(liveSession, refs, canvas.initialData)
  useAccessWatch({
    boardId,
    allowed,
    accessDenied: flags.accessDenied,
    isLocalOnly,
    reresolve: open.reresolve,
  })

  // ---- Present role: live slides from the head (via the share reader) ----
  const { setPresentationConfig } = open
  useEffect(() => {
    if (!isPresentation) return
    return sharingService.subscribeToSharedBoard(boardId, (config) => setPresentationConfig(config))
  }, [boardId, isPresentation])

  // ---- status ----
  const editing = editingFlags(status, {
    allowed: Boolean(allowed),
    sessionRole,
    projectDeleted: flags.projectDeleted,
    loaded: Boolean(loaded),
    restorationBlocked,
    isSpectator: room.isSpectator,
    isPresentation,
    accessDenied: flags.accessDenied,
  })
  const canEditRef = useRef(editing.canEdit)
  canEditRef.current = editing.canEdit
  const hasUnsavedChangesRef = useRef(editing.hasUnsavedChanges)
  hasUnsavedChangesRef.current = editing.hasUnsavedChanges
  const statusRef = useRef(status)
  statusRef.current = status

  refs.isSharedBoardRef.current = flags.isShared
  adapterDeps.current = { session: liveSession, canEdit: editing.canEdit, sceneSession, triggerAutoCenter, sendScene }

  const flush = useCallback(async () => {
    await sessionRef.current?.flush()
  }, [])

  // ---- history ----
  const noteIdentity = isLocalOnly ? 'local-user' : (authUser?.uid ?? currentUid() ?? 'local-user')
  const notesProjectId = allowed?.projectId ?? ''
  const historySource = useMemo(() => {
    if (!liveSession || sessionRole === 'viewer') return undefined
    const notes = { identity: noteIdentity, boardId, projectId: notesProjectId, cloud: !isLocalOnly }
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

  const { renameBoard, renameBoardFromBridge } = useBoardRename(
    boardId,
    () => open.openedRef.current?.access,
    refs.boardEpochRef,
    open.setBoardMeta,
  )
  useDevDiagnostics(liveSession, status, room, boardId, open.accessRevision)

  return {
    load: {
      initialData: canvas.initialData,
      canvasEpoch: canvas.canvasEpoch,
      boardMeta: open.boardMeta,
      accessDenied: flags.accessDenied,
      boardNotFound: flags.boardNotFound,
      boardLoadFailed: open.loadFailed,
      presentationConfig: isPresentation ? open.presentationConfig : undefined,
      retry: open.retry,
    },
    status: {
      state: allowed ? editorStatusFromSync(status, { projectDeleted: flags.projectDeleted }) : 'Loading board',
      isReadOnly: editing.isReadOnly,
      isSharedBoard: flags.isShared,
      markShared: open.reresolve,
      hasUnsavedChanges: editing.hasUnsavedChanges,
      hasUnsavedChangesRef,
      hasPendingSave: () => statusRef.current.pending,
      isRestoreGated: () => restorationBlockedRef.current,
      document: { lastSyncError: syncErrorText(status), revision: status.revision ?? undefined },
      getSceneSize: () => sceneSize(refs),
    },
    edits: {
      onChange: adapter.onChange,
      flush,
      imports: createSceneImports({ refs, adapter, restorationBlockedRef, canEditRef, themeRef }),
      getScene: () => ({
        elements: refs.elementsRef.current,
        appState: refs.appStateRef.current,
        files: refs.filesRef.current,
      }),
    },
    room: {
      activeCollaborators: room.activeCollaborators,
      onPointerUpdate: room.onPointerUpdate,
      isSpectator: room.isSpectator,
      isTransitioningCollab: room.isTransitioningCollab,
      isRefreshingAfterReconnect: editing.isRefreshingAfterReconnect,
    },
    history: {
      source: historySource,
      open: historyOpen,
      setOpen: setHistoryOpen,
      restorationBlocked,
      isLocal: isLocalOnly,
      // A restore merges with pending edits by LWW instead of discarding them, so no data-loss prompt.
      isDirty: () => Promise.resolve(false),
      onRestoreStart: () => setRestorationBlocked(true),
      onRestoreComplete: () => {
        setRestorationBlocked(false)
        return Promise.resolve()
      },
      onRestoreFailed: () => setRestorationBlocked(false),
    },
    actions: {
      renameBoard,
      // No conflict view for valid scenes (offline edits merge by LWW); an invalid head is re-read.
      resolveConflict: async () => {
        await sessionRef.current?.reconcile()
      },
    },
    bridge: createPersistenceBridge({
      refs,
      canEditRef,
      markShared: open.reresolve,
      renameBoard: renameBoardFromBridge,
    }),
  }
}
