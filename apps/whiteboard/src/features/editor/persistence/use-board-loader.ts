/**
 * Board load (v1 core): read the local board and the authorized cloud share in
 * parallel, merge per element, hydrate images, then hand Excalidraw its
 * `initialData`. Internal to `useBoardPersistence`.
 *
 * Case 1: the cloud share is authoritative (merged with local doc and guest draft).
 * Case 2: local-only board. Case 3: not found.
 */
import { noteBoardMigratedError } from '../board-upgrade'
import { useEffect, type MutableRefObject } from 'react'
import type { BinaryFiles } from '@excalidraw/excalidraw/types'
import { workspaceApi, workspaceStore } from '../../workspace/workspace-api'
import { restoreSceneAssets } from '../../assets/scene-assets'
import { sharingService } from '../../sharing/sharing-service'
import { resolveBoardSharing } from '../../workspace/board-loading'
import { readSharedSceneDraft } from '../../sharing/shared-scene-drafts'
import { reconcileElementsAndDeletionLedger } from '../../collaboration/reconcile'
import { getFirebaseAuth } from '../../../lib/firebase'
import type { useAuth } from '../../../lib/auth-context'
import type { EditorRefs } from '../editor-refs'
import type { BoardSessionSetters } from '../editor-types'
import { statusLabel } from '../editor-status'
import { getSceneSignature } from '../scene-signature'
import { prepareInitialElements } from '../initial-elements'
import { loadLibraryItems } from '../library'

type AuthUser = ReturnType<typeof useAuth>['user']

export interface BoardLoaderOptions {
  boardId: string
  refs: EditorRefs
  setters: BoardSessionSetters
  authUser: AuthUser
  accessRevision: number
  accessDenied: boolean
  isSharedBoard: boolean
  resolvedThemeRef: MutableRefObject<string>
  triggerAutoCenter: () => void
  setRestorationGate: (blocked: boolean) => void
  /** Called at the start of every (re)load, before any read; see risk H2. */
  onLoadStart?: () => void
}

export function useBoardLoader(options: BoardLoaderOptions) {
  const {
    boardId,
    refs,
    setters,
    authUser,
    accessRevision,
    accessDenied,
    isSharedBoard,
    resolvedThemeRef,
    triggerAutoCenter,
    setRestorationGate,
    onLoadStart,
  } = options
  const {
    setState,
    setIsReadOnly,
    setAccessDenied,
    setBoardNotFound,
    setBoardLoadFailed,
    setAccessRevision,
    setIsSharedBoard,
    setPresentationConfig,
    setInitialData,
    setBoardMeta,
    setRecoveredSharedScene,
    setHistoryOpen,
    setHistoryGeneration,
    setHistoryFence,
  } = setters
  const {
    documentRef,
    elementsRef,
    deletionLedgerRef,
    filesRef,
    appStateRef,
    saveTimer,
    saveChainRef,
    savedSignature,
    committedSignatureRef,
    boardEpochRef,
    sceneGenerationRef,
    generationConflictRef,
    generationConflictReasonRef,
    historyProtocolRef,
    historyHeadRef,
    historyBaselineSceneRef,
    historyReadContextRef,
    awaitingInitialSceneRef,
    hasAutoZoomedRef,
    ownedSyncBlockedRef,
    canEditBoardRef,
    sharedConfigRef,
  } = refs

  useEffect(() => {
    boardEpochRef.current++
    onLoadStart?.()
    historyProtocolRef.current = false
    historyHeadRef.current = undefined
    historyBaselineSceneRef.current = undefined
    historyReadContextRef.current = undefined
    setHistoryGeneration(undefined)
    setHistoryFence(undefined)
    setHistoryOpen(false)
    setRestorationGate(false)
    hasAutoZoomedRef.current = false
    sceneGenerationRef.current = undefined
    generationConflictRef.current = false
    generationConflictReasonRef.current = null
    setInitialData(null)
    setRecoveredSharedScene(null)
    documentRef.current = null
    elementsRef.current = []
    deletionLedgerRef.current = []
    filesRef.current = {}
    setIsSharedBoard(false)
    ownedSyncBlockedRef.current = false
    canEditBoardRef.current = false
    setPresentationConfig(undefined)
    sharedConfigRef.current = undefined
    setAccessDenied(false)
    setBoardNotFound(false)
    setBoardLoadFailed(false)
    setState('Loading board')
    let active = true
    const localDetails = workspaceApi.loadBoardWithProject(boardId)
    const canonicalFromLocal = localDetails
      .then((details) =>
        navigator.onLine && details?.document.cloudRevisionId && details.document.cloudGeneration !== undefined
          ? {
              scene: details.document.scene,
              revisionId: details.document.cloudRevisionId,
              generation: details.document.cloudGeneration,
            }
          : undefined,
      )
      .catch(() => undefined)
    const sharedRead = sharingService
      .getSharedBoard(boardId, authUser?.email, authUser?.uid, undefined, true, canonicalFromLocal)
      .then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      )
    // The library is an editor enhancement, not a prerequisite for showing the
    // scene. Excalidraw accepts a promise and can hydrate it after first paint.
    const libraryItems = loadLibraryItems()
    Promise.all([localDetails, sharedRead])
      .then(async ([details, sharedResult]) => {
        if (!active) return
        // A deleted project's scene reads are intentionally denied. Its retained
        // owner draft must still mount in the explicit read-only recovery view.
        const shared =
          details?.document.syncStatus === 'sync-blocked'
            ? { status: 'not-found' as const }
            : await resolveBoardSharing(details?.project.ownerId, authUser?.uid, () => {
                if (!sharedResult.ok) throw sharedResult.error
                return Promise.resolve(sharedResult.value)
              })

        if (shared.status === 'restricted') {
          const isLocalOwner = Boolean(
            details &&
            (!shared.config ||
              shared.config.ownerId === details.project.ownerId ||
              details.project.ownerId === 'local-user'),
          )
          if (!isLocalOwner) {
            // The access snapshot may resolve after the parent-project
            // listener has already marked this owner's local copy recoverable.
            // Recheck durable local status before replacing it with denial UI.
            const refreshed = await workspaceApi.loadBoardWithProject(boardId).catch(() => null)
            if (!active) return
            if (refreshed?.document.syncStatus !== 'sync-blocked') {
              setAccessDenied(true)
              return
            }
            details = refreshed
            setAccessDenied(false)
            setBoardNotFound(false)
          }
        }

        // Case 1: Board exists in Firebase (authoritative single source of truth)
        if (shared.status === 'allowed' && shared.config) {
          const config = shared.config
          sharedConfigRef.current = config
          historyReadContextRef.current =
            config.historyReadContextId && config.historyNotesPageCount !== undefined && config.sceneGeneration !== undefined
              ? {
                  contextId: config.historyReadContextId,
                  notesPageCount: config.historyNotesPageCount,
                  generation: config.sceneGeneration,
                }
              : undefined
          setPresentationConfig(config.effectiveRole === 'presentation' ? config : undefined)
          const cloudScene = config.scene ?? {
            elements: [],
            appState: { viewBackgroundColor: 'transparent' },
          }
          historyBaselineSceneRef.current = cloudScene

          // If local edits also exist, reconcile elements via LWW
          let finalScene = cloudScene
          const ownedGenerationConflict = Boolean(
            details?.document &&
            (details.document.syncStatus === 'conflict' ||
              (config.sceneGeneration !== undefined &&
                (details.document.cloudGeneration ?? 1) !== config.sceneGeneration &&
                details.document.syncStatus !== 'synced')),
          )
          if (!ownedGenerationConflict && details?.document?.scene?.elements?.length) {
            const merged = reconcileElementsAndDeletionLedger(
              details.document.scene.elements,
              cloudScene.elements ?? [],
              details.document.scene.deletionLedger ?? [],
              cloudScene.deletionLedger ?? [],
            )
            finalScene = {
              ...cloudScene,
              elements: merged.elements,
              deletionLedger: merged.deletionLedger,
              files: { ...cloudScene.files, ...details.document.scene.files },
            }
          }
          // Shared recipients have no owned workspace document. Recover only
          // after the server has authorized this identity to read the board.
          const uid = getFirebaseAuth()?.currentUser?.uid
          const draft = !details?.document && uid ? await readSharedSceneDraft(boardId, uid) : undefined
          if (!active) return
          const draftConflict = Boolean(
            draft && config.sceneGeneration !== undefined && (draft.generation ?? 1) !== config.sceneGeneration,
          )
          generationConflictRef.current = draftConflict || ownedGenerationConflict
          if (draft && !draftConflict) {
            const merged = reconcileElementsAndDeletionLedger(
              finalScene.elements,
              draft.scene.elements,
              finalScene.deletionLedger ?? [],
              draft.scene.deletionLedger ?? [],
            )
            finalScene = {
              ...finalScene,
              elements: merged.elements,
              deletionLedger: merged.deletionLedger,
              files: { ...finalScene.files, ...draft.scene.files },
            }
          }
          // Local cloud descriptors must not replace already-hydrated bytes.
          finalScene = await restoreSceneAssets(finalScene, cloudScene.files)

          setIsSharedBoard(true)
          const isOwner = Boolean(
            (authUser?.uid && config.ownerId === authUser.uid) || (config.ownerId === 'local-user' && !authUser),
          )
          const isGeneralEditor = config.generalAccess === 'anyone_with_link' && config.generalRole === 'editor'
          const userEmail = authUser?.email?.trim().toLowerCase()
          const isCollabEditor = Boolean(userEmail && config.collaborators?.[userEmail]?.role === 'editor')
          const canEdit = config.effectiveRole
            ? config.effectiveRole === 'owner' || config.effectiveRole === 'editor'
            : isOwner || isGeneralEditor || isCollabEditor

          ownedSyncBlockedRef.current = details?.document?.syncStatus === 'sync-blocked'
          canEditBoardRef.current = canEdit
          setIsReadOnly(ownedSyncBlockedRef.current || !canEdit || generationConflictRef.current)
          if (draft && !draftConflict) setRecoveredSharedScene(finalScene)
          awaitingInitialSceneRef.current = true
          savedSignature.current = getSceneSignature(finalScene)
          committedSignatureRef.current = savedSignature.current
          filesRef.current = (finalScene.files ?? {}) as BinaryFiles
          elementsRef.current = finalScene.elements
          deletionLedgerRef.current = finalScene.deletionLedger ?? []
          appStateRef.current = finalScene.appState

          // Update local IndexedDB with authoritative cloud/merged state
          documentRef.current = details?.document ?? null
          sceneGenerationRef.current = config.sceneGeneration
          if (
            details?.document &&
            !ownedSyncBlockedRef.current &&
            !ownedGenerationConflict &&
            config.sceneRevisionId &&
            config.sceneGeneration !== undefined
          ) {
            saveChainRef.current = saveChainRef.current
              .then(async () => {
                await workspaceStore.applyCloudBoardScene(
                  details.document.id,
                  finalScene,
                  config.sceneRevisionId!,
                  config.sceneGeneration!,
                  { expectedCloudRevisionId: details.document.cloudRevisionId },
                )
                if (active) documentRef.current = await workspaceApi.loadBoard(details.document.id)
              })
              .catch((err) => {
                console.error('Failed to update local board on mount:', err)
              })
          }

          setBoardMeta({
            boardName: config.boardName,
            projectId: details?.project.id ?? config.projectId ?? '',
            projectName: details?.project.name ?? config.projectPolicy?.name ?? 'Shared board',
            projectOwnerId: config.ownerId,
            projectOwnerName: config.ownerName,
            projectOwnerEmail: config.ownerEmail,
            createdAt: config.createdAt,
            updatedAt: config.updatedAt,
          })
          setInitialData({
            elements: prepareInitialElements(finalScene.elements),
            files: (finalScene.files ?? {}) as BinaryFiles,
            appState: {
              ...finalScene.appState,
              theme: resolvedThemeRef.current,
              viewBackgroundColor: finalScene.appState?.viewBackgroundColor || 'transparent',
            },
            libraryItems,
          })
          triggerAutoCenter()
          setState(
            ownedSyncBlockedRef.current
              ? 'Project deleted'
              : generationConflictRef.current
                ? 'Conflict'
                : draft
                  ? 'Saving'
                  : 'Synced',
          )
          return
        }

        // Case 2: Board only in local IndexedDB (freshly created prior to cloud sync)
        if (details) {
          const { document, project } = details
          canEditBoardRef.current = true
          if (document.syncStatus !== 'sync-blocked') document.scene = await restoreSceneAssets(document.scene)
          // The board read already established that no sharing document exists.
          // Keep this verified default so opening Share needs no second read.
          if (shared.status === 'not-found')
            sharingService.rememberShareConfig(
              {
                boardId: document.id,
                projectId: project.id,
                boardName: document.name,
                ownerId: project.ownerId,
                ownerName: '',
                generalAccess: 'restricted',
                generalRole: 'viewer',
                collaborators: {},
                invitedEmails: [],
                inheritProjectAccess: true,
                createdAt: document.createdAt,
                updatedAt: document.updatedAt,
              },
              authUser?.uid ?? 'local-user',
            )
          documentRef.current = document
          sceneGenerationRef.current = document.cloudGeneration
          filesRef.current = (document.scene.files ?? {}) as BinaryFiles
          elementsRef.current = document.scene.elements
          deletionLedgerRef.current = document.scene.deletionLedger ?? []
          appStateRef.current = document.scene.appState
          savedSignature.current = getSceneSignature(document.scene)
          committedSignatureRef.current = savedSignature.current
          awaitingInitialSceneRef.current = true
          generationConflictRef.current = document.syncStatus === 'conflict'
          ownedSyncBlockedRef.current = document.syncStatus === 'sync-blocked'
          setIsReadOnly(document.syncStatus === 'sync-blocked' || generationConflictRef.current)
          setBoardMeta({
            boardName: document.name,
            projectId: project.id,
            projectName: project.name,
            projectOwnerId: project.ownerId,
            createdAt: document.createdAt,
            updatedAt: document.updatedAt,
          })

          setInitialData({
            elements: prepareInitialElements(document.scene.elements),
            files: (document.scene.files ?? {}) as BinaryFiles,
            appState: {
              ...document.scene.appState,
              theme: resolvedThemeRef.current,
              viewBackgroundColor: document.scene.appState.viewBackgroundColor || 'transparent',
            },
            libraryItems,
          })
          triggerAutoCenter()
          setState(shared.status === 'unavailable' ? 'Synced locally' : statusLabel(document.syncStatus))
          if (
            shared.status !== 'unavailable' &&
            authUser &&
            !authUser.isAnonymous &&
            !generationConflictRef.current &&
            !ownedSyncBlockedRef.current
          )
            void sharingService
              .syncBoardSceneToShare(boardId, document.scene, document.name, document.cloudGeneration)
              .catch(console.error)
          return
        }

        // Case 3: Board not found in Firebase and not in local IndexedDB
        setBoardNotFound(true)
      })
      .catch((error) => {
        console.error('Failed to load board:', error)
        noteBoardMigratedError(boardId, error)
        if (active) setBoardLoadFailed(true)
      })
    return () => {
      active = false
      if (saveTimer.current) window.clearTimeout(saveTimer.current)
    }
  }, [boardId, authUser?.email, authUser?.uid, accessRevision])

  // A recipient may already have a restricted link open when invited. The
  // denied Firestore listener needs reauthorization, just like a revoked one.
  useEffect(() => {
    if (!accessDenied || isSharedBoard) return
    return sharingService.subscribeToSharedBoard(boardId, () => setAccessRevision((revision) => revision + 1))
  }, [boardId, accessDenied, isSharedBoard, authUser?.uid])
}
