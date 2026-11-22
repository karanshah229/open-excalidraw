/**
 * The v2 implementation of the editor's persistence boundary (Phase 2 plug-in,
 * phase1-editor-split.md §2): same return shape as the v1 `useBoardPersistence`,
 * built on `BoardSession` (`features/board-core`).
 *
 * Open: resolve access and metadata (board-access.ts) → lazy migration for
 * editors → `useBoardSession` loads the head (+ pending local edits) → the
 * loaded scene becomes Excalidraw's `initialData`.
 * Edit: Excalidraw `onChange` → `session.saveLocal` after real interaction only.
 * Remote: `remote$` / restore / undo resets → the Excalidraw API with
 * `captureUpdate: NEVER` (scene-adapter.ts).
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { CaptureUpdateAction } from '@excalidraw/excalidraw'
import type { BinaryFiles, ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types'
import type { BoardScene as StorageBoardScene } from '@agentic-whiteboard/storage'
import { doc, onSnapshot } from 'firebase/firestore'
import { getFirebaseAuth, getFirestoreDb } from '../../../../lib/firebase'
import { resolveCollabUser, type CollaboratorPresence } from '../../../collaboration'
import { sharingService, type BoardShareConfig } from '../../../sharing/sharing-service'
import { workspaceApi } from '../../../workspace/workspace-api'
import { useBoardSession } from '../../../board-core/use-board-session'
import type { BoardRole, Peer, RoomMode, Subscribable } from '../../../board-core/board-session'
import type { RoomIdentity } from '../../../board-core/live-room'
import { replaceSceneTransform } from '../../../board-core/merge'
import type { BoardMeta, EditorInitialData } from '../../editor-types'
import { prepareInitialElements } from '../../initial-elements'
import { loadLibraryItems } from '../../library'
import type { BoardPersistence, BoardPersistenceOptions, ImportContext } from '../use-board-persistence'
import { prepareV2Scene, resolveV2BoardAccess, type V2Access } from './board-access'
import { createV2SceneAdapter, type V2SceneDeps } from './scene-adapter'
import { createV2HistorySource } from './history-source'
import { editorStatusFromSync, hasUnsavedV2Changes, syncErrorText } from './status-map'
import { readV1CloudDraft } from './legacy-draft'
import { projectCall } from '../../../sharing/project-service'
import {
  readCurrentBoardNotes,
  readVersionBoardNotes,
  restoreBoardNotes,
  type BoardNotesContext,
} from '../../../slides/notes-store'

type Allowed = Extract<V2Access, { kind: 'allowed' }>
interface Opened {
  boardId: string
  access: V2Access | null
  uid: string | null
  identity: RoomIdentity
  legacyScene: StorageBoardScene | null
}

const FALLBACK_IDENTITY: RoomIdentity = { uid: 'local-user', name: 'You', color: '#2563EB' }
const NO_PEERS: Peer[] = []
/** Banner shown when a second person joins after we were solo for a while (B55). */
const COLLAB_BANNER_MS = 700
const SOLO_BEFORE_BANNER_MS = 1000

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

export function useBoardPersistenceV2(options: BoardPersistenceOptions): BoardPersistence {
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
      refs.documentRef.current = null
    }
    void (async () => {
      try {
        const access = await resolveV2BoardAccess(boardId, authUser)
        if (!active) return
        let legacyScene = refresh ? (previous?.legacyScene ?? null) : null
        if (access.kind === 'allowed' && !refresh) legacyScene = (await prepareV2Scene(boardId, access)).legacyScene
        if (!active) return
        const uid =
          access.kind === 'allowed' && access.mode === 'local-only'
            ? null
            : (getFirebaseAuth()?.currentUser?.uid ?? null)
        setOpened({ boardId, access, uid, identity: identityFor(refs.sessionIdRef.current), legacyScene })
        if (access.kind === 'allowed') {
          setBoardMeta((current) =>
            refresh && current ? { ...access.meta, boardName: current.boardName } : access.meta,
          )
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
      : // Cloud boards: unsynced v1 local edits, imported once on the first v2 open (owner/editor).
        sessionRole !== 'viewer'
        ? () => readV1CloudDraft(boardId, getFirebaseAuth()?.currentUser?.uid ?? null)
        : undefined,
    maxLiveEditors: liveEditorCapOverride(),
  })
  const liveSession = enabled && session?.boardId === boardId ? session : null
  const sessionRef = useRef(liveSession)
  sessionRef.current = liveSession

  useEffect(() => {
    if (enabled && error && !loaded) setLoadFailed(true)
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
    const legacy = openedRef.current?.legacyScene
    const scene =
      !loaded.scene.elements.length && legacy?.elements?.length
        ? {
            elements: legacy.elements as any[],
            appState: (legacy.appState ?? {}) as any,
            files: (legacy.files ?? {}) as any,
          }
        : loaded.scene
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
  // v1 parity: beyond the live editor cap a tab only watches, with the spectator banner.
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
        connectionEpoch: '',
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

  // ---- live role changes (B48, B72): re-resolve when the share policy changes; poll while denied ----
  useEffect(() => {
    const db = getFirestoreDb()
    if (!db || isLocalOnly) return
    if (accessDenied) {
      const timer = window.setInterval(() => setAccessRevision((revision) => revision + 1), 4000)
      return () => window.clearInterval(timer)
    }
    if (!allowed) return
    let first = true
    const unsubscribe = onSnapshot(
      doc(db, 'boardShareViews', boardId),
      () => {
        if (first) first = false
        else setAccessRevision((revision) => revision + 1)
      },
      () => {
        /* A private board has no readable view; grants arrive through markShared or a reload. */
      },
    )
    return unsubscribe
  }, [boardId, Boolean(allowed), isLocalOnly, accessDenied])

  // ---- Present role: live slides from the head (via the v2-aware share reader) ----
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
  // The collab banner is informational in v2 (see board-canvas.tsx): edits continue while it shows.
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
  refs.accessDeniedRef.current = accessDenied
  refs.canEditBoardRef.current = sessionRole !== 'viewer'
  refs.isLazyCollabActiveRef.current = roomMode === 'collab'
  // Test/diagnostic compatibility: v1 exposed the pending scene; v2 exposes "pending or not".
  refs.pendingSceneRef.current = status.pending ? ({ elements: [], appState: {} } as StorageBoardScene) : null

  adapterDeps.current = { session: liveSession, canEdit, sceneSession, triggerAutoCenter, sendScene }

  const flush = useCallback(async () => {
    await sessionRef.current?.flush()
  }, [])

  // ---- history ----
  const noteIdentity = isLocalOnly ? 'local-user' : (authUser?.uid ?? getFirebaseAuth()?.currentUser?.uid ?? 'local-user')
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
          // v1 parity: editors rename too. The callable writes the owner's metadata document and the
          // share policy with the same authorization v1's updateBoardContent used (owner/editor).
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
  }, [liveSession, status, roomMode, peers, isTransitioningCollab, activeCollaborators, boardId, accessRevision, isSpectator])

  const { apiRef, elementsRef, filesRef, appStateRef } = refs

  const getSceneSize = () => {
    const scene = { elements: elementsRef.current, files: filesRef.current, appState: appStateRef.current }
    return {
      bytes: new TextEncoder().encode(JSON.stringify(scene)).length,
      elementsCount: elementsRef.current.filter((element) => !element.isDeleted).length,
    }
  }

  const imports = {
    isBlocked: () => restorationBlockedRef.current,
    begin(): ImportContext {
      return {
        epoch: refs.boardEpochRef.current,
        request: ++refs.importRequestRef.current,
        uid: getFirebaseAuth()?.currentUser?.uid,
        generation: undefined,
      }
    },
    isApplicable(context: ImportContext): boolean {
      return (
        context.epoch === refs.boardEpochRef.current &&
        context.request === refs.importRequestRef.current &&
        context.uid === getFirebaseAuth()?.currentUser?.uid &&
        canEditRef.current
      )
    },
    isCurrent(context: ImportContext): boolean {
      return context.epoch === refs.boardEpochRef.current && context.request === refs.importRequestRef.current
    },
    /** One undoable edit that wins LWW (B05), saved with reason `import` (keeps the previous version). */
    apply(
      api: ExcalidrawImperativeAPI,
      imported: { elements?: readonly any[] | null; appState?: any; files?: BinaryFiles },
    ) {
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

  const bridge = {
    getElements: () => elementsRef.current,
    setElements: (next: any[]) => {
      elementsRef.current = next
    },
    getAppState: () => appStateRef.current,
    setAppState: (next: Record<string, unknown>) => {
      appStateRef.current = next
    },
    getFiles: () => filesRef.current,
    isShared: () => refs.isSharedBoardRef.current,
    canMutateCanvas: () => canEditRef.current && Boolean(apiRef.current),
    beginProgrammaticEdit: (operationId: string) => {
      refs.userHasInteractedRef.current = true
      refs.operationRef.current = operationId
    },
    endProgrammaticEdit: () => {
      refs.operationRef.current = null
    },
    /** v2 stores one scene per board: sharing never moves it (B94). */
    publishToShareIfPrivate: async (_scene: StorageBoardScene) => {},
    markShared: () => setAccessRevision((revision) => revision + 1),
    renameBoard: renameBoardFromBridge,
  }

  const persistence: BoardPersistence = {
    load: {
      initialData,
      canvasEpoch,
      boardMeta,
      setBoardMeta,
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
      document: {
        lastSyncError: syncErrorText(status),
        name: boardMeta?.boardName,
        createdAt: boardMeta?.createdAt,
        updatedAt: boardMeta?.updatedAt,
        revision: status.revision ?? undefined,
      },
      getSceneSize,
    },
    edits: {
      onChange: adapter.onChange,
      flush,
      imports,
      getScene: () => ({ elements: elementsRef.current, appState: appStateRef.current, files: filesRef.current }),
    },
    room: {
      activeSessions: [],
      isLazyCollabActive: roomMode === 'collab',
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
      restorationError: '',
      isLocal: isLocalOnly,
      noteIdentity,
      // v2 restore merges with pending edits by LWW instead of discarding them, so no data-loss prompt.
      isDirty: async () => false,
      onRestoreStart: () => setRestorationBlocked(true),
      onRestoreComplete: async () => setRestorationBlocked(false),
      onRestoreFailed: () => setRestorationBlocked(false),
      retryRestore: () => {},
    },
    actions: {
      renameBoard,
      // v2 has no conflict view for valid scenes (offline edits merge by LWW); an invalid head is re-read.
      keepLocalConflict: async () => {
        await sessionRef.current?.reconcile()
      },
      saveConflictAsNewBoard: async () => {},
      downloadConflictDraft: async () => {},
    },
    bridge,
  }
  return persistence
}
