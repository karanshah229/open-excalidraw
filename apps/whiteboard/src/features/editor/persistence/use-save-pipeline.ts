/**
 * The autosave pipeline (v1 core): 450 ms debounce, one serialized save chain
 * per editor with board/account/epoch checks after every await (B06, B08),
 * guest draft journaling (B68), the remote-convergence mirror (B59) and the
 * solo/collab transition flushes (B57, B58). Internal to `useBoardPersistence`.
 */
import { noteBoardMigratedError } from '../board-upgrade'
import { useCallback, useEffect, useRef } from 'react'
import type { QueryClient } from '@tanstack/react-query'
import type { BoardScene } from '@agentic-whiteboard/storage'
import { boardHistoryStore } from '@agentic-whiteboard/storage'
import { workspaceApi } from '../../workspace/workspace-api'
import { SceneGenerationError } from '../../scenes/scene-service'
import { sharingService } from '../../sharing/sharing-service'
import { acknowledgeSharedSceneDraft, saveSharedSceneDraft } from '../../sharing/shared-scene-drafts'
import type { ActiveSessionRecord } from '../../collaboration'
import { readHistorySnapshot } from '../../history/history-service'
import { assertHistoryMutationAllowed } from '../../history/history-editing-gate'
import { getFirebaseAuth } from '../../../lib/firebase'
import type { EditorRefs } from '../editor-refs'
import type { BoardMeta, BoardSessionSetters, EditorInitialData } from '../editor-types'
import { BoardContextChangedError, statusLabel } from '../editor-status'
import { getSceneSignature } from '../scene-signature'
import { dropForeignPendingScene, setPendingScene } from '../pending-scene'
import { collabDowngradeScene } from './scene-snapshot'

export interface SavePipelineOptions {
  boardId: string
  refs: EditorRefs
  setters: BoardSessionSetters
  queryClient: QueryClient
  isSharedBoard: boolean
  boardMeta: BoardMeta | null
  isReadOnly: boolean
  isTransitioningCollab: boolean
  isLazyCollabActive: boolean
  activeSessions: ActiveSessionRecord[]
  recoveredSharedScene: BoardScene | null
  initialData: EditorInitialData | null
  accessDenied: boolean
  restorationBlocked: boolean
  setRestorationGate: (blocked: boolean) => void
}

export function useSavePipeline(options: SavePipelineOptions) {
  const {
    boardId,
    refs,
    setters,
    queryClient,
    isSharedBoard,
    boardMeta,
    isReadOnly,
    isTransitioningCollab,
    isLazyCollabActive,
    activeSessions,
    recoveredSharedScene,
    initialData,
    accessDenied,
    restorationBlocked,
    setRestorationGate,
  } = options
  const { setState, setIsReadOnly, setBoardMeta, setRecoveredSharedScene, setIsTransitioningCollab } = setters
  const {
    sessionIdRef,
    documentRef,
    saveTimer,
    remoteSceneSaveTimer,
    saveChainRef,
    draftChainRef,
    pendingSceneRef,
    committedSignatureRef,
    boardEpochRef,
    sceneGenerationRef,
    generationConflictRef,
    generationConflictReasonRef,
    historyProtocolRef,
    historyHeadRef,
    restoreGateRef,
    restoreHydrateRef,
    baselineInFlightRef,
    userHasInteractedRef,
  } = refs
  const currentOwner = () => ({ boardId, uid: getFirebaseAuth()?.currentUser?.uid })

  /** Queue persistence for the captured board; late completions cannot mutate another editor. */
  const enqueueSceneSave = useCallback(
    (scene: BoardScene) => {
      const expectedGeneration = sceneGenerationRef.current
      const queuedDocument = documentRef.current
      const epoch = boardEpochRef.current
      const queuedUid = getFirebaseAuth()?.currentUser?.uid
      const interacted = userHasInteractedRef.current
      const checkIdentity = () => {
        if (getFirebaseAuth()?.currentUser?.uid !== queuedUid) throw new BoardContextChangedError()
        if (epoch !== boardEpochRef.current || restoreGateRef.current) throw new BoardContextChangedError()
      }
      const task = saveChainRef.current
        .then(async () => {
          checkIdentity()
          if (epoch !== boardEpochRef.current) throw new BoardContextChangedError()
          assertHistoryMutationAllowed(boardId)
          const document = queuedDocument
          if (document) {
            if (document.id !== boardId) throw new BoardContextChangedError()
            const latest = await workspaceApi.loadBoard(boardId)
            checkIdentity()
            if (latest?.cloudGeneration !== undefined && (expectedGeneration ?? 1) !== latest.cloudGeneration)
              throw new SceneGenerationError()
            const docToSave = {
              ...(latest ?? document),
              scene,
              revision: document.revision,
              cloudGeneration: expectedGeneration ?? document.cloudGeneration,
            }
            const saved = await workspaceApi.saveBoard(docToSave)
            checkIdentity()
            if (epoch === boardEpochRef.current) {
              documentRef.current = saved
              committedSignatureRef.current = getSceneSignature(saved.scene)
              setBoardMeta((prev) => (prev ? { ...prev, updatedAt: saved.updatedAt } : prev))
            }
            // The loaded board already established whether a share exists.
            // Avoid an extra Firestore existence read on every drag/save.
            if (isSharedBoard) await sharingService.updateSharedScene(boardId, scene, expectedGeneration)
            queryClient.invalidateQueries({ queryKey: ['workspace'] })
            if (epoch === boardEpochRef.current) setState(isSharedBoard ? 'Synced' : statusLabel(saved.syncStatus))
            return
          }

          if (!interacted && scene.elements.length === 0) {
            return
          }

          const uid = getFirebaseAuth()?.currentUser?.uid
          if (!uid) throw new Error('Shared edits require an authenticated guest session.')
          await draftChainRef.current
          checkIdentity()
          const draft = await saveSharedSceneDraft(boardId, uid, scene, expectedGeneration)
          checkIdentity()
          await baselineInFlightRef.current
          if (epoch !== boardEpochRef.current) throw new BoardContextChangedError()
          assertHistoryMutationAllowed(boardId)
          let baseline = await boardHistoryStore.getCommittedContent(boardId)
          checkIdentity()
          if (epoch !== boardEpochRef.current || restoreGateRef.current) throw new BoardContextChangedError()
          if (historyProtocolRef.current) {
            // A public-link editor may have no owner workspace row to seed
            // history during hydration. Before its first mutation, bind a
            // complete authoritative cloud snapshot (including readable
            // notes) as the local base so the save cannot silently skip
            // version capture or overwrite protected note content.
            if (!baseline) {
              const snapshot = await readHistorySnapshot(boardId, undefined, false, true)
              checkIdentity()
              if (epoch !== boardEpochRef.current || restoreGateRef.current) throw new BoardContextChangedError()
              const now = new Date().toISOString()
              await boardHistoryStore.initialize(
                {
                  id: boardId,
                  projectId: boardMeta?.projectId ?? '',
                  name: snapshot.entry.name,
                  active: true,
                  createdAt: boardMeta?.createdAt || now,
                  updatedAt: boardMeta?.updatedAt || now,
                  syncStatus: 'synced',
                  revision: 0,
                  baseRevision: 0,
                  cloudRevisionId: snapshot.revisionId,
                  cloudGeneration: snapshot.generation,
                  cloudVersionId: snapshot.currentVersionId ?? undefined,
                  cloudRestoreFence: snapshot.restoreFence ?? 0,
                  cloudNameRevision: snapshot.nameRevision ?? 0,
                  syncAttempts: 0,
                  nextSyncAt: null,
                  lastSyncError: null,
                  formatVersion: 1,
                  scene: snapshot.scene,
                },
                snapshot.notes,
              )
              baseline = await boardHistoryStore.getCommittedContent(boardId)
            }
            if (!baseline) throw new Error('Load the complete board history before saving.')
            await boardHistoryStore.save(
              { ...baseline.document, scene: draft.scene },
              {
                changedFields: { scene: true },
                expectedFence: historyHeadRef.current?.restoreFence ?? 0,
                sourceBaseVersionId: historyHeadRef.current?.currentVersionId,
              },
            )
            window.dispatchEvent(new CustomEvent('board-history-local-save', { detail: { boardId } }))
          }
          await sharingService.updateSharedScene(boardId, draft.scene, draft.generation)
          if (epoch !== boardEpochRef.current || restoreGateRef.current) throw new BoardContextChangedError()
          await acknowledgeSharedSceneDraft(draft)
          if (epoch === boardEpochRef.current) {
            committedSignatureRef.current = getSceneSignature(draft.scene)
            setState('Synced')
          }
        })
        .catch((error) => {
          if (epoch !== boardEpochRef.current || getFirebaseAuth()?.currentUser?.uid !== queuedUid)
            throw new BoardContextChangedError()
          throw error
        })

      // Keep the queue live after an error while preserving that error for the caller.
      saveChainRef.current = task.catch(() => {})
      return task
    },
    [boardId, isSharedBoard, queryClient],
  )

  const handleSaveFailure = useCallback(
    (scene: BoardScene, error: unknown) => {
      if (error instanceof BoardContextChangedError) return
      if (!pendingSceneRef.current) setPendingScene(refs, scene, currentOwner())
      console.error('Failed to save scene:', error)
      if (noteBoardMigratedError(boardId, error)) {
        // Rollout gate: the board now belongs to the v2 core; stop saving and ask for a reload.
        setIsReadOnly(true)
        setState('Sync failed')
        return
      }
      if (error instanceof SceneGenerationError || (error instanceof Error && error.message === 'BOARD_GENERATION_CONFLICT')) {
        generationConflictRef.current = true
        generationConflictReasonRef.current = 'scene-save-generation-conflict'
        setState('Conflict')
        if (historyProtocolRef.current) {
          setRestorationGate(true)
          void restoreHydrateRef.current().catch(() => {})
          return
        }
        setIsReadOnly(true)
        return
      }
      setState(documentRef.current ? 'Local save failed' : 'Sync failed')
    },
    [setRestorationGate, boardId],
  )

  // Replay a guest draft that was merged at load (B68).
  useEffect(() => {
    if (!recoveredSharedScene || !initialData || isReadOnly || accessDenied) return
    const scene = recoveredSharedScene
    setRecoveredSharedScene(null)
    setPendingScene(refs, scene, currentOwner())
    void enqueueSceneSave(scene)
      .then(() => {
        if (pendingSceneRef.current === scene) setPendingScene(refs, null, currentOwner())
      })
      .catch((error) => handleSaveFailure(scene, error))
  }, [recoveredSharedScene, initialData, isReadOnly, accessDenied, enqueueSceneSave, handleSaveFailure])

  const flushSave = useCallback(async () => {
    if (isReadOnly || restoreGateRef.current) return
    if (saveTimer.current) {
      window.clearTimeout(saveTimer.current)
      saveTimer.current = undefined
    }
    // Never flush a scene captured for another board or account (risk H2).
    dropForeignPendingScene(refs, currentOwner())
    const scene = pendingSceneRef.current
    if (!scene) return
    setPendingScene(refs, null, currentOwner())

    try {
      await enqueueSceneSave(scene)
    } catch (error) {
      handleSaveFailure(scene, error)
    }
  }, [enqueueSceneSave, handleSaveFailure, isReadOnly])

  useCollabTransitions({
    refs,
    initialData,
    isLazyCollabActive,
    setIsTransitioningCollab,
    flushSave,
    enqueueSceneSave,
    handleSaveFailure,
  })

  const scheduleSave = useCallback(
    (scene: BoardScene) => {
      if (isReadOnly || isTransitioningCollab || restoreGateRef.current) return
      setPendingScene(refs, scene, currentOwner())
      // Journal bytes immediately; the network save remains debounced.
      const uid = getFirebaseAuth()?.currentUser?.uid
      const generation = sceneGenerationRef.current
      if (!documentRef.current && uid) {
        draftChainRef.current = draftChainRef.current
          .catch(() => {})
          .then(() => saveSharedSceneDraft(boardId, uid, scene, generation))
        void draftChainRef.current.catch((error) => handleSaveFailure(scene, error))
      }
      if (saveTimer.current) window.clearTimeout(saveTimer.current)
      setState('Saving')
      saveTimer.current = window.setTimeout(async () => {
        saveTimer.current = undefined
        if (restoreGateRef.current) return
        setPendingScene(refs, null, currentOwner())
        try {
          await enqueueSceneSave(scene)
        } catch (error) {
          handleSaveFailure(scene, error)
        }
      }, 450)
    },
    [boardId, enqueueSceneSave, handleSaveFailure, isReadOnly, isTransitioningCollab],
  )

  // Remote LWW reconciliation is canonical shared state, not a user action.
  // Persist it to the shared scene without manufacturing another local history
  // entry for every peer that applies the same collaboration update.
  refs.persistRemoteSceneRef.current = (scene) => {
    if (isReadOnly || !isSharedBoard || restoreGateRef.current) return
    // Let one deterministic non-owner editor mirror remote LWW convergence to
    // Firestore. Every peer sees the same RTDB deltas; letting each write a
    // full scene creates competing chunk uploads and rapid-change rejections.
    const ownerId = boardMeta?.projectOwnerId
    const peers = activeSessions
      .filter((session) => session.sceneGeneration === (sceneGenerationRef.current ?? 1) && session.userId !== ownerId)
      .sort((a, b) => a.joinedAt - b.joinedAt || a.sessionId.localeCompare(b.sessionId))
    const leader = peers[0] ?? activeSessions.find((session) => session.userId === ownerId)
    if (leader && leader.sessionId !== sessionIdRef.current) return
    if (remoteSceneSaveTimer.current) window.clearTimeout(remoteSceneSaveTimer.current)
    const epoch = boardEpochRef.current
    const generation = sceneGenerationRef.current
    const uid = getFirebaseAuth()?.currentUser?.uid
    remoteSceneSaveTimer.current = window.setTimeout(async () => {
      remoteSceneSaveTimer.current = undefined
      try {
        if (!uid || getFirebaseAuth()?.currentUser?.uid !== uid || epoch !== boardEpochRef.current) return
        const currentDocument = documentRef.current
        if (currentDocument?.id === boardId) {
          const latest = await workspaceApi.loadBoard(boardId)
          if (epoch !== boardEpochRef.current) return
          if (latest) {
            const saved = await workspaceApi.saveBoard({
              ...latest,
              scene,
              revision: currentDocument.revision,
              cloudGeneration: generation ?? currentDocument.cloudGeneration,
            })
            if (epoch === boardEpochRef.current) documentRef.current = saved
          }
        }
        if (epoch !== boardEpochRef.current || restoreGateRef.current) return
        await sharingService.updateSharedScene(boardId, scene, generation)
        if (epoch === boardEpochRef.current) setState('Synced')
      } catch (error) {
        handleSaveFailure(scene, error)
      }
    }, 2000)
  }

  // Resume a pending save once the restore gate or read-only state lifts.
  useEffect(() => {
    dropForeignPendingScene(refs, currentOwner())
    if (!restorationBlocked && pendingSceneRef.current && !isReadOnly) scheduleSave(pendingSceneRef.current)
  }, [restorationBlocked, isReadOnly, scheduleSave])

  return { enqueueSceneSave, handleSaveFailure, flushSave, scheduleSave }
}

/** Solo <-> collab transitions: brief view-only on upgrade (B55, B57) and a "last person standing" flush (B58). */
function useCollabTransitions({
  refs,
  initialData,
  isLazyCollabActive,
  setIsTransitioningCollab,
  flushSave,
  enqueueSceneSave,
  handleSaveFailure,
}: {
  refs: EditorRefs
  initialData: EditorInitialData | null
  isLazyCollabActive: boolean
  setIsTransitioningCollab: (value: boolean) => void
  flushSave: () => Promise<void>
  enqueueSceneSave: (scene: BoardScene) => Promise<void>
  handleSaveFailure: (scene: BoardScene, error: unknown) => void
}) {
  const { pendingSceneRef, elementsRef } = refs
  const prevLazyActiveRef = useRef(false)
  const hasEstablishedSoloRef = useRef(false)
  const transitionTimerRef = useRef<number | null>(null)

  // Track established solo mode: only trigger the "Connecting to live collaboration..." transition
  // banner if the user was actively working in solo mode and another collaborator joins.
  // Never trigger on initial page load / refresh.
  useEffect(() => {
    if (!initialData) return
    if (!isLazyCollabActive) {
      const timer = window.setTimeout(() => {
        hasEstablishedSoloRef.current = true
      }, 1000)
      return () => window.clearTimeout(timer)
    } else {
      hasEstablishedSoloRef.current = false
    }
  }, [initialData, isLazyCollabActive])

  // Cleanup transition timer on unmount
  useEffect(() => {
    return () => {
      if (transitionTimerRef.current) {
        window.clearTimeout(transitionTimerRef.current)
      }
    }
  }, [])

  useEffect(() => {
    if (isLazyCollabActive && !prevLazyActiveRef.current) {
      prevLazyActiveRef.current = true

      // Flipping from individual to collab mode:
      // 1. Temporarily put board in read-only mode so user cannot make edits in between,
      //    ONLY if the user was already established in solo mode.
      if (hasEstablishedSoloRef.current) {
        setIsTransitioningCollab(true)
        if (transitionTimerRef.current) {
          window.clearTimeout(transitionTimerRef.current)
        }
        transitionTimerRef.current = window.setTimeout(() => {
          setIsTransitioningCollab(false)
          transitionTimerRef.current = null
        }, 700)
      }

      // 2. Flush any pending local save so peers get latest state
      if (pendingSceneRef.current) {
        void flushSave()
      }
    } else if (!isLazyCollabActive && prevLazyActiveRef.current) {
      prevLazyActiveRef.current = false
      if (transitionTimerRef.current) {
        window.clearTimeout(transitionTimerRef.current)
        transitionTimerRef.current = null
      }
      setIsTransitioningCollab(false)

      // Transitioning back to solo: flush the collab scene to storage so it is persisted
      if (elementsRef.current && elementsRef.current.length > 0) {
        // Persist the current appState and deletion ledger, and surface a failure
        // like any other save instead of leaving an unhandled rejection (risk H1).
        const scene = collabDowngradeScene(refs)
        void enqueueSceneSave(scene).catch((error) => handleSaveFailure(scene, error))
      }
    }
  }, [isLazyCollabActive, flushSave, enqueueSceneSave, handleSaveFailure])
}
