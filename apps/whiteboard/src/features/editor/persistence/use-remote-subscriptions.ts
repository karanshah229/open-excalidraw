/**
 * Live subscriptions after load (v1 core): the share policy/snapshot, the
 * owner's cloud scene, and the workspace sync status. Internal to
 * `useBoardPersistence`.
 */
import { useEffect } from 'react'
import type { BinaryFiles } from '@excalidraw/excalidraw/types'
import type { BoardScene, BoardSyncStatus } from '@agentic-whiteboard/storage'
import { workspaceApi } from '../../workspace/workspace-api'
import { sharingService } from '../../sharing/sharing-service'
import type { useAuth } from '../../../lib/auth-context'
import type { EditorRefs } from '../editor-refs'
import type { BoardSessionSetters, EditorInitialData } from '../editor-types'
import { statusLabel, type EditorStatus } from '../editor-status'
import { prepareInitialElements } from '../initial-elements'
import { applyOwnedCloudScene, applySharedSceneSnapshot } from './remote-apply'

type AuthUser = ReturnType<typeof useAuth>['user']

export interface RemoteSubscriptionOptions {
  boardId: string
  refs: EditorRefs
  setters: BoardSessionSetters
  authUser: AuthUser
  isSharedBoard: boolean
  initialData: EditorInitialData | null
  accessDenied: boolean
  boardNotFound: boolean
  state: EditorStatus
  resolvedTheme: string
}

export function useRemoteSubscriptions(options: RemoteSubscriptionOptions) {
  const { boardId, refs, setters, authUser, isSharedBoard, initialData, accessDenied, boardNotFound, state, resolvedTheme } =
    options
  const { setState, setIsReadOnly, setAccessDenied, setPresentationConfig, setHistoryOpen, setBoardMeta, setInitialData } =
    setters
  const {
    apiRef,
    documentRef,
    elementsRef,
    filesRef,
    appStateRef,
    pendingSceneRef,
    sceneGenerationRef,
    generationConflictRef,
    generationConflictReasonRef,
    historyProtocolRef,
    historyReadContextRef,
    restoreGateRef,
    ownedSyncBlockedRef,
    canEditBoardRef,
    accessDeniedRef,
    sharedConfigRef,
    isLazyCollabActiveRef,
  } = refs

  // Share policy and durable snapshot: live role changes (B72), revocation, generation changes.
  useEffect(() => {
    if (!isSharedBoard) return
    const unsubscribe = sharingService.subscribeToSharedBoard(
      boardId,
      (updatedConfig) => {
        sharedConfigRef.current = updatedConfig
        const generationChanged =
          sceneGenerationRef.current !== undefined &&
          updatedConfig.sceneGeneration !== undefined &&
          updatedConfig.sceneGeneration !== sceneGenerationRef.current
        setPresentationConfig(updatedConfig.effectiveRole === 'presentation' ? updatedConfig : undefined)
        const recoveringAccess = accessDeniedRef.current
        const userEmail = authUser?.email?.trim().toLowerCase()
        const userUid = authUser?.uid
        const stillAllowed =
          Boolean(updatedConfig.effectiveRole) ||
          updatedConfig.generalAccess === 'anyone_with_link' ||
          (userUid && updatedConfig.ownerId === userUid) ||
          (userEmail && updatedConfig.invitedEmails?.map((e) => e.toLowerCase()).includes(userEmail))

        if (!stillAllowed) {
          // A project deletion can revoke the shared-scene listener at the
          // same time the owner workspace records its recoverable local copy.
          // Honor that verified owner tombstone instead of replacing it with
          // the generic access-denied screen.
          void workspaceApi
            .loadBoardWithProject(boardId)
            .then((refreshed) => {
              if (refreshed?.document.syncStatus === 'sync-blocked') {
                ownedSyncBlockedRef.current = true
                canEditBoardRef.current = false
                setIsReadOnly(true)
                setState('Project deleted')
                setAccessDenied(false)
                return
              }
              canEditBoardRef.current = false
              setIsReadOnly(true)
              setHistoryOpen(false)
              setAccessDenied(true)
            })
            .catch((error) => console.error('Failed to confirm local board access:', error))
          return
        }

        const isOwner = Boolean(userUid && updatedConfig.ownerId === userUid)
        const isGeneralEditor = updatedConfig.generalAccess === 'anyone_with_link' && updatedConfig.generalRole === 'editor'
        const isCollabEditor = Boolean(userEmail && updatedConfig.collaborators?.[userEmail]?.role === 'editor')
        const canEdit = updatedConfig.effectiveRole
          ? updatedConfig.effectiveRole === 'owner' || updatedConfig.effectiveRole === 'editor'
          : isOwner || isGeneralEditor || isCollabEditor
        canEditBoardRef.current = canEdit
        setIsReadOnly(ownedSyncBlockedRef.current || !canEdit || generationConflictRef.current)
        if (!canEdit) setHistoryOpen(false)
        // Policy changes apply immediately; replacement content remains fenced.
        if (historyProtocolRef.current && (generationChanged || restoreGateRef.current)) return
        if (generationChanged && (pendingSceneRef.current || isLazyCollabActiveRef.current)) {
          generationConflictRef.current = true
          generationConflictReasonRef.current = 'sharing-generation-changed-with-local-edits'
          setState('Conflict')
          setIsReadOnly(true)
          return
        }
        if (updatedConfig.sceneGeneration !== undefined) sceneGenerationRef.current = updatedConfig.sceneGeneration

        setBoardMeta((prev) =>
          prev
            ? {
                ...prev,
                boardName: updatedConfig.boardName,
                projectOwnerName: updatedConfig.ownerName ?? prev.projectOwnerName,
                projectOwnerEmail: updatedConfig.ownerEmail ?? prev.projectOwnerEmail,
                updatedAt: updatedConfig.updatedAt,
              }
            : prev,
        )

        // Image bytes arrive through durable snapshots even during live element sync.
        if (updatedConfig.scene?.files) {
          filesRef.current = { ...filesRef.current, ...updatedConfig.scene.files } as BinaryFiles
          apiRef.current?.addFiles(Object.values(filesRef.current))
        }
        if (updatedConfig.scene && !pendingSceneRef.current && !isLazyCollabActiveRef.current) {
          applySharedSceneSnapshot(refs, updatedConfig.scene, generationChanged)
        }
        if (recoveringAccess) {
          // The denied view unmounts the canvas. Restore current local elements,
          // including pending edits, rather than its original mount snapshot.
          setInitialData((previous) =>
            previous
              ? {
                  ...previous,
                  elements: prepareInitialElements(elementsRef.current),
                  appState: { ...appStateRef.current, theme: resolvedTheme },
                  files: filesRef.current,
                }
              : previous,
          )
        }
        setAccessDenied(false)
      },
      (error) => {
        if (error?.code === 'permission-denied' || error?.code === 'functions/permission-denied') {
          void workspaceApi
            .loadBoardWithProject(boardId)
            .then((local) => {
              if (local?.document.syncStatus === 'sync-blocked') {
                ownedSyncBlockedRef.current = true
                setState('Project deleted')
                setIsReadOnly(true)
                setAccessDenied(false)
              } else setAccessDenied(true)
            })
            .catch(() => setAccessDenied(true))
        }
      },
      () => filesRef.current as BoardScene['files'],
      sharedConfigRef.current,
      () => {
        const document = documentRef.current
        if (!document?.cloudRevisionId || document.cloudGeneration === undefined) return undefined
        const historyReadContext = historyReadContextRef.current
        return {
          scene: document.scene,
          revisionId: document.cloudRevisionId,
          generation: document.cloudGeneration,
          ...(historyReadContext?.generation === document.cloudGeneration
            ? { readContextId: historyReadContext.contextId, notesPageCount: historyReadContext.notesPageCount }
            : {}),
        }
      },
    )
    return () => unsubscribe()
  }, [boardId, isSharedBoard, authUser?.email, authUser?.uid])

  // Owned boards (shared or not) also need durable local hydration for offline reopen (B11).
  useEffect(() => {
    if (
      !initialData ||
      (isSharedBoard && !documentRef.current) ||
      !authUser ||
      authUser.isAnonymous ||
      accessDenied ||
      state === 'Project deleted' ||
      boardNotFound
    )
      return
    return workspaceApi.subscribeToCloudScene(
      boardId,
      (document) => {
        if (
          historyProtocolRef.current &&
          (restoreGateRef.current ||
            (sceneGenerationRef.current !== undefined && document.cloudGeneration !== sceneGenerationRef.current))
        )
          return
        documentRef.current = document
        if (document.syncStatus === 'conflict') {
          generationConflictRef.current = true
          generationConflictReasonRef.current = 'cloud-scene-conflict-status'
          setState('Conflict')
          setIsReadOnly(true)
          return
        }
        const generationChanged =
          sceneGenerationRef.current !== undefined &&
          document.cloudGeneration !== undefined &&
          sceneGenerationRef.current !== document.cloudGeneration
        if (historyProtocolRef.current && (generationChanged || restoreGateRef.current)) return
        if (generationChanged && (pendingSceneRef.current || isLazyCollabActiveRef.current)) {
          generationConflictRef.current = true
          generationConflictReasonRef.current = 'cloud-scene-generation-changed-with-pending-edits'
          setState('Conflict')
          setIsReadOnly(true)
          return
        }
        sceneGenerationRef.current = document.cloudGeneration
        if (isLazyCollabActiveRef.current) return
        if (applyOwnedCloudScene(refs, document, generationChanged)) setState('Synced')
      },
      (error) => {
        if (ownedSyncBlockedRef.current) return
        if ((error as { code?: string })?.code === 'permission-denied') setAccessDenied(true)
        else console.error('Failed to refresh board scene:', error)
      },
    )
  }, [boardId, Boolean(initialData), isSharedBoard, authUser?.uid, accessDenied, boardNotFound, state === 'Project deleted'])

  // Workspace sync status, reconciled on mount and focus (B12, B13).
  useEffect(() => {
    let active = true
    const applySyncStatus = (status: BoardSyncStatus) => {
      // Registered owned boards also have shared scenes. Their private project
      // lifecycle still blocks edits and retains pending bytes until restoration.
      if (isSharedBoard && !documentRef.current && status !== 'sync-blocked' && !ownedSyncBlockedRef.current) return
      ownedSyncBlockedRef.current = status === 'sync-blocked'
      // A shared board's authoritative generation/fence is tracked by the
      // scene-head listener. The workspace outbox can still report a stale
      // metadata conflict after its scene was successfully merged and seeded
      // into RTDB; making the live editor view-only here would strand the
      // owner even though collaboration has already recovered the board.
      const activeSharedScene = isSharedBoard && isLazyCollabActiveRef.current
      if (status === 'conflict' && !activeSharedScene) {
        generationConflictRef.current = true
        generationConflictReasonRef.current = 'workspace-conflict-while-not-active-shared-scene'
      }
      setState(statusLabel(status))
      setIsReadOnly(ownedSyncBlockedRef.current || generationConflictRef.current || !canEditBoardRef.current)
      if (ownedSyncBlockedRef.current) setAccessDenied(false)
    }
    const unsubscribe = workspaceApi.subscribeToBoardSyncStatus(boardId, applySyncStatus)
    // Recover missed acknowledgements on mount/focus without overwriting an
    // in-flight canvas save. Project tombstones must apply even while loading.
    const reconcile = () => {
      void workspaceApi
        .loadBoard(boardId)
        .then((document) => {
          if (!active || !document) return
          if (document.syncStatus === 'sync-blocked') applySyncStatus('sync-blocked')
          else if (initialData && documentRef.current && !pendingSceneRef.current && !restoreGateRef.current) {
            setState((current) =>
              current === 'Saving' || current === 'Local save failed' || generationConflictRef.current
                ? current
                : statusLabel(document.syncStatus),
            )
          }
        })
        .catch((error) => console.error('Failed to reconcile board sync status:', error))
    }
    reconcile()
    window.addEventListener('focus', reconcile)
    return () => {
      active = false
      unsubscribe()
      window.removeEventListener('focus', reconcile)
    }
  }, [boardId, isSharedBoard, Boolean(initialData)])
}
