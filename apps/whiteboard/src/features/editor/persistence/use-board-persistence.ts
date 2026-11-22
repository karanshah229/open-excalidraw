/**
 * The board editor's persistence boundary (ADR 008 §2.4, Phase 1).
 *
 * Everything the editor needs from the persistence / sync / history /
 * collaboration core goes through this hook. Today it is implemented on the v1
 * core (scene-service, workspace-api, history-sync, use-collaboration,
 * sharing-service) by composing the sub-hooks in this folder. Phase 2 provides
 * a v2 implementation with the same return shape (`BoardPersistence`) on top of
 * `features/board-core` and selects between them with `VITE_BOARD_CORE`.
 *
 * Mapping to `BoardSession`:
 * - `load()`            -> `load` (initialData, boardMeta, access flags, retry)
 * - `saveLocal(scene)`  -> `edits.onChange` (Excalidraw onChange), `edits.flush`
 * - `status$`           -> `status` (+ `hasUnsavedChanges`)
 * - `remote$`           -> applied internally to `refs.apiRef` with captureUpdate NEVER
 * - `room`              -> `room`
 * - `history`           -> `history`
 * - `dispose()`         -> hook unmount / board change
 *
 * Sub-hooks are called in the same order as the effects they replace in the
 * former monolithic component; some effects depend on that order (for example
 * the load effect resets refs that the share subscription reads on the same
 * commit).
 */
import { useMemo, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { CaptureUpdateAction } from '@excalidraw/excalidraw'
import type { BinaryFiles, ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types'
import type { BoardScene } from '@agentic-whiteboard/storage'
import { sharingService, type BoardShareConfig } from '../../sharing/sharing-service'
import { replaceSceneElementsAndDeletionLedger } from '../../scenes/import-scene'
import type { HistorySource } from '../../history/history-model'
import { getFirebaseAuth } from '../../../lib/firebase'
import type { useAuth } from '../../../lib/auth-context'
import type { EditorRefs } from '../editor-refs'
import type { BoardMeta, BoardSessionSetters, EditorInitialData } from '../editor-types'
import type { EditorStatus } from '../editor-status'
import { createSceneChangeHandlers, type SceneChangeDeps } from './scene-change-handler'
import { useLiveCollaboration } from './use-live-collaboration'
import { useHistoryGate } from './use-history-gate'
import { useBoardLoader } from './use-board-loader'
import { useRemoteSubscriptions } from './use-remote-subscriptions'
import { useSavePipeline } from './use-save-pipeline'
import { useBoardRename } from './use-board-rename'
import { useConflictRecovery } from './use-conflict-recovery'
import { resetPendingSaveForLoad } from '../pending-scene'
import { isBoardCoreV2 } from '../../board-core/core-flag'
import { useBoardPersistenceV2 } from './v2/use-board-persistence-v2'

type AuthUser = ReturnType<typeof useAuth>['user']

export interface BoardPersistenceOptions {
  boardId: string
  refs: EditorRefs
  authUser: AuthUser
  isAuthLoading: boolean
  resolvedTheme: 'light' | 'dark'
  sceneSession: SceneChangeDeps['sceneSession']
  triggerAutoCenter: () => void
  /** Publishes the scene to the MCP bridge after a local edit. */
  sendScene: (elements: any[]) => void
  isEditingName: boolean
  setIsEditingName: (editing: boolean) => void
}

/** Opaque token for an in-flight file import; stale once the board, account or generation changes. */
export interface ImportContext {
  epoch: number
  request: number
  uid: string | undefined
  generation: number | undefined
}

function useBoardPersistenceV1(options: BoardPersistenceOptions) {
  const {
    boardId,
    refs,
    authUser,
    isAuthLoading,
    resolvedTheme,
    sceneSession,
    triggerAutoCenter,
    sendScene,
    isEditingName,
    setIsEditingName,
  } = options
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const resolvedThemeRef = useRef<string>(resolvedTheme)
  resolvedThemeRef.current = resolvedTheme

  // Lifecycle
  const [state, setState] = useState<EditorStatus>('Loading board')
  const [initialData, setInitialData] = useState<EditorInitialData | null>(null)
  const [canvasEpoch, setCanvasEpoch] = useState(0)
  const [boardLoadFailed, setBoardLoadFailed] = useState(false)
  const [boardNotFound, setBoardNotFound] = useState(false)
  const [boardMeta, setBoardMeta] = useState<BoardMeta | null>(null)
  const [recoveredSharedScene, setRecoveredSharedScene] = useState<BoardScene | null>(null)
  // Access
  const [isReadOnly, setIsReadOnly] = useState(false)
  const [accessDenied, setAccessDenied] = useState(false)
  const [accessRevision, setAccessRevision] = useState(0)
  const [isSharedBoard, setIsSharedBoard] = useState(false)
  const [presentationConfig, setPresentationConfig] = useState<BoardShareConfig | undefined>()
  // Collaboration
  const [isTransitioningCollab, setIsTransitioningCollab] = useState(false)
  const [isRefreshingAfterReconnect, setIsRefreshingAfterReconnect] = useState(false)
  // History
  const [historyOpen, setHistoryOpen] = useState(false)
  const [historySource, setHistorySource] = useState<HistorySource>()
  const [restorationBlocked, setRestorationBlocked] = useState(false)
  const [restorationError, setRestorationError] = useState('')
  const [historyGeneration, setHistoryGeneration] = useState<number>()
  const [historyFence, setHistoryFence] = useState<number>()

  refs.isSharedBoardRef.current = isSharedBoard
  refs.accessDeniedRef.current = accessDenied

  // React state setters are stable, so this object is too.
  const setters = useMemo<BoardSessionSetters>(
    () => ({
      setState,
      setIsReadOnly,
      setAccessDenied,
      setBoardNotFound,
      setBoardLoadFailed,
      setAccessRevision,
      setIsSharedBoard,
      setPresentationConfig,
      setInitialData,
      setCanvasEpoch,
      setBoardMeta,
      setRecoveredSharedScene,
      setHistoryOpen,
      setHistorySource,
      setRestorationBlocked,
      setRestorationError,
      setHistoryGeneration,
      setHistoryFence,
      setIsTransitioningCollab,
      setIsRefreshingAfterReconnect,
    }),
    [],
  )

  // onChange / remote-apply bracket: stable handlers that read the latest render's values.
  const sceneChangeDeps = useRef<SceneChangeDeps | null>(null)
  const [sceneHandlers] = useState(() => createSceneChangeHandlers(refs, () => sceneChangeDeps.current!))
  const { onChange, onRemoteSceneApply } = sceneHandlers

  const room = useLiveCollaboration({
    boardId,
    refs,
    setters,
    authUser,
    isAuthLoading,
    isSharedBoard,
    accessDenied,
    boardNotFound,
    presentationConfig,
    isReadOnly,
    isTransitioningCollab,
    isRefreshingAfterReconnect,
    restorationBlocked,
    historyGeneration,
    historyFence,
    onRemoteSceneApply,
  })

  const history = useHistoryGate({
    boardId,
    refs,
    setters,
    authUser,
    boardMeta,
    accessDenied,
    presentationConfig,
    isReadOnly,
    initialData,
    historyGeneration,
    restorationError,
    resolvedTheme,
    sceneSession,
    queryClient,
    isEditingName,
    setIsEditingName,
  })

  useBoardLoader({
    boardId,
    refs,
    setters,
    authUser,
    accessRevision,
    accessDenied,
    isSharedBoard,
    resolvedThemeRef,
    triggerAutoCenter,
    setRestorationGate: history.setRestorationGate,
    onLoadStart: () => {
      resetPendingSaveForLoad(refs, { boardId, uid: getFirebaseAuth()?.currentUser?.uid })
    },
  })

  useRemoteSubscriptions({
    boardId,
    refs,
    setters,
    authUser,
    isSharedBoard,
    initialData,
    accessDenied,
    boardNotFound,
    state,
    resolvedTheme,
  })

  const save = useSavePipeline({
    boardId,
    refs,
    setters,
    queryClient,
    isSharedBoard,
    boardMeta,
    isReadOnly,
    isTransitioningCollab,
    isLazyCollabActive: room.isLazyCollabActive,
    activeSessions: room.activeSessions,
    recoveredSharedScene,
    initialData,
    accessDenied,
    restorationBlocked,
    setRestorationGate: history.setRestorationGate,
  })

  sceneChangeDeps.current = {
    isReadOnly,
    isTransitioningCollab,
    sceneSession,
    triggerAutoCenter,
    broadcastChanges: room.broadcastChanges,
    scheduleSave: save.scheduleSave,
    sendScene,
  }

  const rename = useBoardRename({ boardId, refs, setBoardMeta, queryClient })
  const recovery = useConflictRecovery({
    boardId,
    refs,
    boardName: boardMeta?.boardName,
    navigate,
    queryClient,
    setState,
  })

  const hasUnsavedChanges =
    !isReadOnly &&
    !presentationConfig &&
    !accessDenied &&
    (state === 'Saving' ||
      state === 'Sync failed' ||
      state === 'Local save failed' ||
      state === 'Conflict' ||
      refs.pendingSceneRef.current !== null ||
      (!isSharedBoard && Boolean(authUser && !authUser.isAnonymous) && state === 'Synced locally'))
  const hasUnsavedChangesRef = useRef(hasUnsavedChanges)
  hasUnsavedChangesRef.current = hasUnsavedChanges

  const { apiRef, elementsRef, filesRef, appStateRef, deletionLedgerRef, documentRef } = refs

  /** Bytes of the JSON payload for the info/status dropdowns. */
  const getSceneSize = () => {
    const elements = elementsRef.current.filter((e) => !e.isDeleted)
    const scene = {
      elements: elementsRef.current,
      files: filesRef.current,
      appState: appStateRef.current,
      deletionLedger: deletionLedgerRef.current,
    }
    const payload = documentRef.current ? { ...documentRef.current, scene } : scene
    const bytes = new TextEncoder().encode(JSON.stringify(payload)).length
    return { bytes, elementsCount: elements.length }
  }

  const imports = {
    /** True while a restore holds the edit gate. */
    isBlocked: () => refs.restoreGateRef.current,
    /** Starts an import; invalidates any older in-flight import. */
    begin(): ImportContext {
      return {
        epoch: refs.boardEpochRef.current,
        request: ++refs.importRequestRef.current,
        uid: getFirebaseAuth()?.currentUser?.uid,
        generation: refs.sceneGenerationRef.current,
      }
    },
    /** The parsed file may still be applied: same board epoch, request, account, generation, and no restore gate. */
    isApplicable(context: ImportContext): boolean {
      return (
        context.epoch === refs.boardEpochRef.current &&
        context.request === refs.importRequestRef.current &&
        context.uid === getFirebaseAuth()?.currentUser?.uid &&
        context.generation === refs.sceneGenerationRef.current &&
        !refs.restoreGateRef.current
      )
    },
    /** Errors are reported only for the latest import of the current board. */
    isCurrent(context: ImportContext): boolean {
      return context.epoch === refs.boardEpochRef.current && context.request === refs.importRequestRef.current
    },
    /** Replaces the scene as one undoable LWW edit (B05) and saves it through the normal path. */
    apply(
      api: ExcalidrawImperativeAPI,
      imported: { elements?: readonly any[] | null; appState?: any; files?: BinaryFiles },
    ) {
      const replacement = replaceSceneElementsAndDeletionLedger(
        api.getSceneElementsIncludingDeleted(),
        imported.elements ?? [],
        deletionLedgerRef.current,
      )
      const elements = replacement.elements
      deletionLedgerRef.current = replacement.deletionLedger
      const files = { ...api.getFiles(), ...imported.files }
      refs.userHasInteractedRef.current = true
      refs.awaitingInitialSceneRef.current = false
      appStateRef.current = { ...appStateRef.current, ...imported.appState }
      api.addFiles(Object.values(files))
      api.updateScene({
        elements,
        appState: { ...imported.appState, theme: resolvedTheme },
        captureUpdate: CaptureUpdateAction.IMMEDIATELY,
      })
      onChange(elements, api.getAppState(), files)
      return elements
    },
  }

  /** Programmatic (MCP) access to the scene mirror and board-level actions. */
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
    canMutateCanvas: () => !isReadOnly && !refs.restoreGateRef.current && Boolean(apiRef.current),
    beginProgrammaticEdit: (operationId: string) => {
      refs.userHasInteractedRef.current = true
      refs.operationRef.current = operationId
    },
    endProgrammaticEdit: () => {
      refs.operationRef.current = null
    },
    /** A board opened before its share existed still saves privately: publish once, then switch to shared saves (B94). */
    publishToShareIfPrivate: async (scene: BoardScene) => {
      if (refs.isSharedBoardRef.current) return
      await sharingService.updateSharedScene(boardId, scene, refs.sceneGenerationRef.current)
    },
    markShared: () => {
      refs.isSharedBoardRef.current = true
      setIsSharedBoard(true)
    },
    renameBoard: rename.renameBoardFromBridge,
  }

  const document = documentRef.current

  return {
    load: {
      initialData,
      canvasEpoch,
      boardMeta,
      setBoardMeta,
      accessDenied,
      boardNotFound,
      boardLoadFailed,
      presentationConfig,
      retry: () => setAccessRevision((revision) => revision + 1),
    },
    status: {
      state,
      isReadOnly,
      isSharedBoard,
      markShared: () => setIsSharedBoard(true),
      hasUnsavedChanges,
      hasUnsavedChangesRef,
      hasPendingSave: () => refs.pendingSceneRef.current !== null,
      isRestoreGated: () => refs.restoreGateRef.current,
      document: {
        lastSyncError: document?.lastSyncError,
        name: document?.name,
        createdAt: document?.createdAt,
        updatedAt: document?.updatedAt,
        revision: document?.revision,
      },
      getSceneSize,
    },
    edits: {
      onChange,
      flush: save.flushSave,
      imports,
      /** Current scene mirror (Share dialog, Make a copy). */
      getScene: () => ({ elements: elementsRef.current, appState: appStateRef.current, files: filesRef.current }),
    },
    room: {
      activeSessions: room.activeSessions,
      isLazyCollabActive: room.isLazyCollabActive,
      activeCollaborators: room.activeCollaborators,
      onPointerUpdate: room.onPointerUpdate,
      isSpectator: room.isSpectator,
      isTransitioningCollab,
      isRefreshingAfterReconnect,
    },
    history: {
      source: historySource,
      open: historyOpen,
      setOpen: setHistoryOpen,
      restorationBlocked,
      restorationError,
      isLocal: history.historyIsLocal,
      noteIdentity: history.noteIdentity,
      ...history.dialog,
    },
    actions: {
      renameBoard: rename.renameBoard,
      ...recovery,
    },
    bridge,
  }
}

export type BoardPersistence = ReturnType<typeof useBoardPersistenceV1>

/**
 * The editor's persistence boundary. `VITE_BOARD_CORE` picks the implementation
 * once at module load (never a conditional hook call): v1 (default) or v2
 * (`./v2/use-board-persistence-v2.ts`, on `features/board-core`).
 */
export const useBoardPersistence: (options: BoardPersistenceOptions) => BoardPersistence = isBoardCoreV2
  ? useBoardPersistenceV2
  : useBoardPersistenceV1
