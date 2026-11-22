/**
 * Lazy live collaboration for one board (v1 core): RTDB session lobby,
 * `useCollaboration`, reconnect barrier and the post-sync canonical refresh.
 * Internal to `useBoardPersistence`.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { doc, getDocFromServer } from 'firebase/firestore'
import { CaptureUpdateAction } from '@excalidraw/excalidraw'
import type { BinaryFiles } from '@excalidraw/excalidraw/types'
import type { BoardScene } from '@agentic-whiteboard/storage'
import { boardHistoryStore } from '@agentic-whiteboard/storage'
import { workspaceStore } from '../../workspace/workspace-api'
import { sceneService } from '../../scenes/scene-service'
import { restoreSceneAssets } from '../../assets/scene-assets'
import { sharingService, type BoardShareConfig } from '../../sharing/sharing-service'
import { useCollaboration, ensureAuthenticatedUser, type ActiveSessionRecord } from '../../collaboration'
import { reconcileElementsLWW } from '../../collaboration/reconcile'
import { getFirebaseAuth, getFirestoreDb, isFirebaseConfigured } from '../../../lib/firebase'
import type { useAuth } from '../../../lib/auth-context'
import type { EditorRefs } from '../editor-refs'
import type { BoardSessionSetters } from '../editor-types'
import { statusLabel } from '../editor-status'
import { getSceneSignature } from '../scene-signature'
import { setPendingScene } from '../pending-scene'
import type { RemoteSceneApplyHandler } from './scene-change-handler'

type AuthUser = ReturnType<typeof useAuth>['user']

export interface LiveCollaborationOptions {
  boardId: string
  refs: EditorRefs
  setters: Pick<BoardSessionSetters, 'setIsReadOnly' | 'setState' | 'setIsRefreshingAfterReconnect'>
  authUser: AuthUser
  isAuthLoading: boolean
  isSharedBoard: boolean
  accessDenied: boolean
  boardNotFound: boolean
  presentationConfig: BoardShareConfig | undefined
  isReadOnly: boolean
  isTransitioningCollab: boolean
  isRefreshingAfterReconnect: boolean
  restorationBlocked: boolean
  historyGeneration: number | undefined
  historyFence: number | undefined
  onRemoteSceneApply: RemoteSceneApplyHandler
}

export function useLiveCollaboration(options: LiveCollaborationOptions) {
  const {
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
  } = options
  const { setIsReadOnly, setState, setIsRefreshingAfterReconnect } = setters
  const {
    apiRef,
    sessionIdRef,
    elementsRef,
    filesRef,
    appStateRef,
    deletionLedgerRef,
    pendingSceneRef,
    savedSignature,
    committedSignatureRef,
    sceneGenerationRef,
    generationConflictRef,
    generationConflictReasonRef,
    historyProtocolRef,
    historyHeadRef,
    reconnectBarrierRef,
    awaitingInitialSceneRef,
    userHasInteractedRef,
    ownedSyncBlockedRef,
    accessDeniedRef,
    canEditBoardRef,
    isLazyCollabActiveRef,
  } = refs
  const [activeSessions, setActiveSessions] = useState<ActiveSessionRecord[]>([])
  const getSceneGeneration = useCallback(() => sceneGenerationRef.current ?? 1, [sceneGenerationRef])

  const handleCollabConnectionChange = useCallback(
    async (connected: boolean) => {
      if (!connected) {
        // A network disconnect ends this tab's undo session, even if the tab stays open.
        apiRef.current?.history.clear()
        return
      }

      // RTDB may replay queued writes when its socket reconnects. Keep this editor
      // read-only until the current committed scene has been reloaded and checked.
      reconnectBarrierRef.current = true
      setIsRefreshingAfterReconnect(true)
      try {
        if (awaitingInitialSceneRef.current) return

        const latest = await sceneService.loadFresh(boardId)
        if (!latest) throw new Error('The committed board scene is unavailable.')
        if (sceneGenerationRef.current !== undefined && latest.generation !== sceneGenerationRef.current) {
          generationConflictRef.current = true
          generationConflictReasonRef.current = 'reconnect-generation-mismatch'
          setIsReadOnly(true)
          setState('Conflict')
          return
        }

        const currentScene: BoardScene = {
          elements: [...(apiRef.current?.getSceneElementsIncludingDeleted() ?? elementsRef.current)],
          files: (apiRef.current?.getFiles() ?? filesRef.current) as BoardScene['files'],
          appState: appStateRef.current,
          deletionLedger: deletionLedgerRef.current,
        }
        const currentSignature = getSceneSignature(currentScene)
        const hasLocalChanges = Boolean(
          pendingSceneRef.current ||
          (userHasInteractedRef.current && savedSignature.current && currentSignature !== savedSignature.current),
        )

        if (hasLocalChanges) {
          if (historyProtocolRef.current) {
            const db = getFirestoreDb()
            if (db) {
              const headSnapshot = await getDocFromServer(doc(db, 'boardScenes', boardId))
              if (headSnapshot.exists()) historyHeadRef.current = headSnapshot.data() as any
            }
          }
          const sameGenerationHistoryHead =
            historyProtocolRef.current &&
            latest.generation === sceneGenerationRef.current &&
            !historyHeadRef.current?.restoreOperationId
          if (sameGenerationHistoryHead) {
            // A restore creates a new scene generation. Within the same
            // generation, keep this peer's dirty records and let the normal
            // version/fence checks reconcile them instead of stranding the
            // editor in conflict mode after a failed restore fence.
            generationConflictRef.current = false
            generationConflictReasonRef.current = null
            setIsReadOnly(ownedSyncBlockedRef.current || accessDeniedRef.current || !canEditBoardRef.current)
            return
          }
          // Keep the local draft visible and recoverable. Never replay it over a
          // newer canonical head automatically after an offline interval.
          generationConflictRef.current = true
          generationConflictReasonRef.current = 'local-edits-across-reconnect'
          setIsReadOnly(true)
          setState('Conflict')
          return
        }

        const refreshed = await restoreSceneAssets(latest.scene, latest.scene.files)
        sceneGenerationRef.current = latest.generation
        elementsRef.current = refreshed.elements
        filesRef.current = (refreshed.files ?? {}) as BinaryFiles
        deletionLedgerRef.current = refreshed.deletionLedger ?? []
        appStateRef.current = refreshed.appState ?? {}
        const signature = getSceneSignature(refreshed)
        savedSignature.current = signature
        committedSignatureRef.current = signature
        awaitingInitialSceneRef.current = true
        userHasInteractedRef.current = false
        apiRef.current?.updateScene({
          elements: refreshed.elements as any,
          captureUpdate: CaptureUpdateAction.NEVER,
        })
        if (refreshed.files) apiRef.current?.addFiles(Object.values(refreshed.files) as any[])
      } catch (error) {
        console.error('Could not refresh board after reconnect:', error)
        setIsReadOnly(true)
        setState('Sync failed')
        throw error
      } finally {
        reconnectBarrierRef.current = false
        setIsRefreshingAfterReconnect(false)
      }
    },
    [apiRef, boardId],
  )

  // Register this tab in the session lobby while a shared board is open (1 write on open, 1 on close).
  useEffect(() => {
    if (!boardId || !isSharedBoard || accessDenied || boardNotFound || presentationConfig) return
    let cancelled = false
    let cleanupSession: (() => void) | undefined
    void (async () => {
      const auth = getFirebaseAuth()
      const user = authUser ?? auth?.currentUser ?? (auth ? await ensureAuthenticatedUser(auth) : null)
      if (!user || cancelled) return
      const cleanup = await sharingService.registerActiveSession(boardId, sessionIdRef.current, user.uid, getSceneGeneration)
      if (cancelled) cleanup()
      else cleanupSession = cleanup
    })()
    return () => {
      cancelled = true
      if (cleanupSession) cleanupSession()
    }
  }, [boardId, isSharedBoard, authUser?.uid, accessDenied, boardNotFound, Boolean(presentationConfig), getSceneGeneration])

  // Subscribe to the session lobby.
  useEffect(() => {
    if (!boardId || !isSharedBoard || accessDenied || boardNotFound || presentationConfig) {
      setActiveSessions([])
      return
    }
    return sharingService.subscribeToActiveSessions(boardId, (sessions) => {
      setActiveSessions(sessions)
    })
  }, [boardId, isSharedBoard, accessDenied, boardNotFound, Boolean(presentationConfig)])

  // Lazy collab triggers when 2 or more active editor sessions are detected on the board (B56).
  const isLazyCollabActive = Boolean(activeSessions.length >= 2)
  isLazyCollabActiveRef.current = isLazyCollabActive

  const { activeCollaborators, onPointerUpdate, broadcastChanges, broadcastCanonicalScene, isSpectator } = useCollaboration({
    boardId,
    enabled: Boolean(
      isFirebaseConfigured &&
      isSharedBoard &&
      boardId &&
      !accessDenied &&
      !boardNotFound &&
      !presentationConfig &&
      isLazyCollabActive,
    ),
    sessionId: sessionIdRef.current,
    authUser,
    isAuthLoading,
    isReadOnly: isReadOnly || isTransitioningCollab || isRefreshingAfterReconnect,
    apiRef,
    elementsRef,
    appStateRef,
    onConnectionChange: handleCollabConnectionChange,
    getSceneGeneration,
    // Shared-board metadata already carries the generation before history
    // subscription finishes. Use it immediately so collaboration never starts
    // on the legacy RTDB path for a generation-aware room.
    generation: historyGeneration ?? sceneGenerationRef.current,
    expectedFence: historyFence ?? 0,
    restorationBlocked,
    onRemoteSceneApply,
  })

  // Reconnect may temporarily block an editor that has an offline draft. Once
  // the workspace outbox has merged and acknowledged that draft, hydrate the
  // committed result and seed it into RTDB so the other live editors converge.
  useBoardSyncRecovery({ boardId, refs, setters, broadcastCanonicalScene, onRemoteSceneApply })

  if (import.meta.env.DEV && typeof window !== 'undefined') {
    ;(window as any).__lazyCollab = {
      isLazyCollabActive,
      isTransitioningCollab,
      isReadOnly,
      restorationBlocked,
      generationConflict: generationConflictRef.current,
      generationConflictReason: generationConflictReasonRef.current,
      activeSessions,
      activeCollaborators,
    }
  }

  return {
    activeSessions,
    isLazyCollabActive,
    activeCollaborators,
    onPointerUpdate,
    broadcastChanges,
    isSpectator,
  }
}

/** The `board-sync:{boardId}` listener: refresh and seed the canonical head after the outbox acknowledges. */
function useBoardSyncRecovery({
  boardId,
  refs,
  setters,
  broadcastCanonicalScene,
  onRemoteSceneApply,
}: {
  boardId: string
  refs: EditorRefs
  setters: Pick<BoardSessionSetters, 'setIsReadOnly' | 'setState'>
  broadcastCanonicalScene: ReturnType<typeof useCollaboration>['broadcastCanonicalScene']
  onRemoteSceneApply: RemoteSceneApplyHandler
}) {
  const { setIsReadOnly, setState } = setters
  const {
    apiRef,
    elementsRef,
    filesRef,
    appStateRef,
    deletionLedgerRef,
    pendingSceneRef,
    pendingSceneOwnerRef,
    savedSignature,
    committedSignatureRef,
    sceneGenerationRef,
    generationConflictRef,
    generationConflictReasonRef,
    restoreGateRef,
    awaitingInitialSceneRef,
    ownedSyncBlockedRef,
    isLazyCollabActiveRef,
  } = refs
  const syncRefreshRequest = useRef(0)

  useEffect(() => {
    let active = true
    const refreshAfterSync = async (event: Event) => {
      const status = (event as CustomEvent<string>).detail
      // A workspace metadata retry can fail after the scene head and every
      // local history capture were already committed. In that case the board
      // still needs to seed that acknowledged canonical head into RTDB.
      // Pending history below remains the safety fence for uncommitted edits.
      if (status !== 'synced' && status !== 'sync-failed') return
      const requestId = ++syncRefreshRequest.current
      const isCurrentRequest = () => active && requestId === syncRefreshRequest.current
      // The sync notification can arrive while a multi-capture offline history
      // outbox is still draining. Keep this refresh alive so its final
      // acknowledgement is not lost; newer refreshes/unmounts cancel it.
      const pendingDeadline = Date.now() + 5 * 60_000
      while ((await boardHistoryStore.listOutbox(boardId)).some((entry) => entry.retryState === 'pending')) {
        if (!isCurrentRequest() || Date.now() >= pendingDeadline) return
        await new Promise((resolve) => window.setTimeout(resolve, 250))
      }
      if (!isCurrentRequest()) return
      if (!generationConflictRef.current) {
        const acknowledgedPendingScene = pendingSceneRef.current
        // Shared editors can finish a cloud merge with a same-version local
        // gesture frame still rendered. Once local writes are acknowledged,
        // hydrate the canonical head and broadcast its resolved elements.
        // The workspace owner can collaborate on their own board as well as
        // guests on a shared-link route. After an acknowledged cloud merge,
        // both kinds of active editors must seed the canonical scene into RTDB.
        if (!isLazyCollabActiveRef.current || restoreGateRef.current) return
        const latest = await sceneService.loadFresh(boardId)
        if (!isCurrentRequest() || !latest || latest.generation !== sceneGenerationRef.current) return
        const loadedScene = await restoreSceneAssets(latest.scene, filesRef.current as BoardScene['files'], latest.readContextId)
        // A live RTDB delta may land while the Firestore read is in flight.
        // Merge it back before applying this snapshot so an older pinned head
        // cannot erase a shape/tombstone that the editor has already received.
        const liveElements = reconcileElementsLWW(
          loadedScene.elements,
          apiRef.current?.getSceneElementsIncludingDeleted() ?? elementsRef.current,
        )
        const scene: BoardScene = {
          ...loadedScene,
          elements: liveElements,
          // The server owns observation timestamps and compact deletion
          // records. Live RTDB element reconciliation must preserve its ledger.
          deletionLedger: loadedScene.deletionLedger ?? [],
        }
        // A draft that was pending when this acknowledged sync began is now
        // represented by the cloud head and can be cleared after applying it.
        // A different pending scene means the user edited during our read; let
        // that newer save finish before applying this snapshot.
        if (!isCurrentRequest() || pendingSceneRef.current !== acknowledgedPendingScene || restoreGateRef.current) return
        // An equal local signature does not prove RTDB has the canonical
        // records: the local scene may have been updated by the outbox merge
        // before this recovery event. Always seed the resolved head so live
        // collaborators can converge from stale element records.
        const elements = await broadcastCanonicalScene(scene.elements)
        elementsRef.current = elements
        filesRef.current = (scene.files ?? {}) as BinaryFiles
        deletionLedgerRef.current = scene.deletionLedger ?? []
        appStateRef.current = scene.appState ?? {}
        onRemoteSceneApply(elements, 'before', false)
        try {
          apiRef.current?.updateScene({ elements: elements as any, captureUpdate: CaptureUpdateAction.NEVER })
        } finally {
          onRemoteSceneApply(elements, 'after', false)
        }
        if (pendingSceneRef.current === acknowledgedPendingScene) {
          pendingSceneRef.current = null
          pendingSceneOwnerRef.current = null
        }
        savedSignature.current = getSceneSignature({ ...scene, elements })
        committedSignatureRef.current = savedSignature.current
        if (scene.files) apiRef.current?.addFiles(Object.values(scene.files) as any[])
        setState(statusLabel('synced'))
        return
      }
      const document = await workspaceStore.loadBoard(boardId).catch(() => null)
      // The outbox settle path may already have advanced documentRef before
      // this event runs. A matching revision therefore does not mean the
      // editor or RTDB has been hydrated with that canonical scene.
      if (!active || !document || !document.cloudRevisionId) return
      const loadedScene = await restoreSceneAssets(document.scene, filesRef.current as BoardScene['files'])
      const liveElements = reconcileElementsLWW(
        loadedScene.elements,
        apiRef.current?.getSceneElementsIncludingDeleted() ?? elementsRef.current,
      )
      const scene: BoardScene = {
        ...loadedScene,
        elements: liveElements,
        deletionLedger: loadedScene.deletionLedger ?? [],
      }
      if (!isCurrentRequest() || sceneGenerationRef.current !== document.cloudGeneration) return
      const elements = await broadcastCanonicalScene(scene.elements)
      elementsRef.current = elements
      filesRef.current = (scene.files ?? {}) as BinaryFiles
      deletionLedgerRef.current = scene.deletionLedger ?? []
      appStateRef.current = scene.appState ?? {}
      setPendingScene(refs, null, { boardId, uid: undefined })
      generationConflictRef.current = false
      generationConflictReasonRef.current = null
      awaitingInitialSceneRef.current = false
      onRemoteSceneApply(elements, 'before', false)
      try {
        apiRef.current?.updateScene({ elements: elements as any, captureUpdate: CaptureUpdateAction.NEVER })
      } finally {
        onRemoteSceneApply(elements, 'after', false)
      }
      savedSignature.current = getSceneSignature({ ...scene, elements })
      committedSignatureRef.current = savedSignature.current
      if (scene.files) apiRef.current?.addFiles(Object.values(scene.files) as any[])
      setIsReadOnly(ownedSyncBlockedRef.current)
      setState(statusLabel('synced'))
    }
    const eventName = `board-sync:${boardId}`
    const listener = (event: Event) => {
      void refreshAfterSync(event).catch((error) => console.error('Failed to apply recovered board scene:', error))
    }
    window.addEventListener(eventName, listener)
    return () => {
      active = false
      window.removeEventListener(eventName, listener)
    }
  }, [boardId, broadcastCanonicalScene, apiRef, onRemoteSceneApply])
}
