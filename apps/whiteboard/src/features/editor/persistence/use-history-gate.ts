/**
 * Board history and restore gating (v1 core): history source selection, the
 * restore gate, the single-flight replacement hydrate after a restore, and the
 * `boardScenes/{id}` head listener that drives them. Internal to
 * `useBoardPersistence`.
 */
import { useCallback, useEffect, useRef } from 'react'
import { doc, getDocFromServer, onSnapshot } from 'firebase/firestore'
import type { QueryClient } from '@tanstack/react-query'
import type { BinaryFiles } from '@excalidraw/excalidraw/types'
import type { BoardDocument, BoardScene } from '@agentic-whiteboard/storage'
import { boardHistoryStore } from '@agentic-whiteboard/storage'
import { workspaceApi } from '../../workspace/workspace-api'
import { discardRestoredSharedSceneDraft } from '../../sharing/shared-scene-drafts'
import type { BoardShareConfig } from '../../sharing/sharing-service'
import { hasDirtyBoardNotes, replaceBoardNoteDrafts } from '../../slides/notes-store'
import {
  cloudHistorySource,
  localHistorySource,
  readHistorySnapshot,
  recoverPendingCloudRestore,
} from '../../history/history-service'
import { setHistoryEditingState } from '../../history/history-editing-gate'
import { getFirebaseAuth, getFirestoreDb, isFirebaseConfigured } from '../../../lib/firebase'
import type { useAuth } from '../../../lib/auth-context'
import type { EditorRefs } from '../editor-refs'
import type { BoardMeta, BoardSessionSetters, EditorInitialData } from '../editor-types'
import { BoardContextChangedError } from '../editor-status'
import { getSceneSignature } from '../scene-signature'
import { prepareInitialElements } from '../initial-elements'
import { setPendingScene } from '../pending-scene'

type AuthUser = ReturnType<typeof useAuth>['user']

export interface HistoryGateOptions {
  boardId: string
  refs: EditorRefs
  setters: BoardSessionSetters
  authUser: AuthUser
  boardMeta: BoardMeta | null
  accessDenied: boolean
  presentationConfig: BoardShareConfig | undefined
  isReadOnly: boolean
  initialData: EditorInitialData | null
  historyGeneration: number | undefined
  restorationError: string
  resolvedTheme: string
  sceneSession: { publish(elements: readonly any[], appState: any, files: any): void }
  queryClient: QueryClient
  /** Rename UI state: a restore cancels an in-progress rename and counts it as dirty. */
  isEditingName: boolean
  setIsEditingName: (editing: boolean) => void
}

export function useHistoryGate(options: HistoryGateOptions) {
  const {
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
  } = options
  const {
    setRestorationBlocked,
    setRestorationError,
    setHistorySource,
    setHistoryGeneration,
    setHistoryFence,
    setIsReadOnly,
    setState,
    setAccessDenied,
    setRecoveredSharedScene,
    setInitialData,
    setBoardMeta,
    setCanvasEpoch,
    setHistoryOpen,
  } = setters
  const {
    apiRef,
    documentRef,
    elementsRef,
    filesRef,
    appStateRef,
    saveTimer,
    remoteSceneSaveTimer,
    savedSignature,
    committedSignatureRef,
    boardEpochRef,
    sceneGenerationRef,
    generationConflictRef,
    generationConflictReasonRef,
    historyProtocolRef,
    historyHeadRef,
    restoreGateRef,
    restoreGateBaseRef,
    restoreHydrateRef,
    baselineInFlightRef,
    historyBaselineSceneRef,
    historyReadContextRef,
    importRequestRef,
    awaitingInitialSceneRef,
    userHasInteractedRef,
    hasAutoZoomedRef,
    ownedSyncBlockedRef,
    accessDeniedRef,
    canEditBoardRef,
    pendingSceneRef,
  } = refs
  const hydrationInFlightRef = useRef<Promise<void>>()

  const setRestorationGate = useCallback(
    (blocked: boolean) => {
      if (blocked && !restoreGateRef.current) {
        restoreGateBaseRef.current = {
          generation: historyHeadRef.current?.generation,
          restoreFence: historyHeadRef.current?.restoreFence ?? 0,
          currentVersionId: historyHeadRef.current?.currentVersionId,
        }
      }
      if (!blocked) restoreGateBaseRef.current = undefined
      restoreGateRef.current = blocked
      const head = historyHeadRef.current
      setHistoryEditingState(boardId, {
        blocked,
        ...(historyProtocolRef.current ? { generation: head?.generation, restoreFence: head?.restoreFence } : {}),
      })
      setRestorationBlocked(blocked)
      if (blocked) {
        if (saveTimer.current) window.clearTimeout(saveTimer.current)
        saveTimer.current = undefined
        if (remoteSceneSaveTimer.current) window.clearTimeout(remoteSceneSaveTimer.current)
        remoteSceneSaveTimer.current = undefined
        ++importRequestRef.current
      }
    },
    [boardId],
  )

  const historyIsLocal = boardMeta?.projectOwnerId === 'local-user' || !isFirebaseConfigured
  const noteIdentity =
    boardMeta?.projectOwnerId === 'local-user'
      ? 'local-user'
      : authUser?.uid || getFirebaseAuth()?.currentUser?.uid || 'local-user'

  useEffect(() => {
    if (!boardMeta || accessDenied || presentationConfig || isReadOnly || (!historyIsLocal && historyGeneration === undefined))
      return
    let active = true
    if (historyIsLocal)
      void localHistorySource(boardId).then((source) => {
        if (active) setHistorySource(source)
      })
    else
      setHistorySource(
        cloudHistorySource(boardId, () => historyHeadRef.current ?? { generation: sceneGenerationRef.current ?? 1 }),
      )
    return () => {
      active = false
      setHistorySource(undefined)
    }
  }, [
    boardId,
    Boolean(boardMeta),
    historyIsLocal,
    historyGeneration !== undefined,
    authUser?.uid,
    accessDenied,
    Boolean(presentationConfig),
    isReadOnly,
  ])

  restoreHydrateRef.current = () => {
    if (hydrationInFlightRef.current) return hydrationInFlightRef.current
    const epoch = ++boardEpochRef.current
    const user = getFirebaseAuth()?.currentUser?.uid
    setRestorationGate(true)
    setRestorationError('')
    ++importRequestRef.current
    const task = (async () => {
      let head = historyHeadRef.current
      if (!historyIsLocal) {
        const db = getFirestoreDb()
        if (!db) throw new Error('Cloud board is unavailable.')
        const fresh = await getDocFromServer(doc(db, 'boardScenes', boardId))
        if (!fresh.exists()) throw new Error('This board is no longer available.')
        head = fresh.data() as any
        historyHeadRef.current = head
        if (head?.restoreOperationId)
          throw new Error('Restoration is still in progress. Waiting for the replacement to be published.')
      }
      const before = await boardHistoryStore.getCommittedContent(boardId)
      if (!historyIsLocal && head) {
        const gateBase = restoreGateBaseRef.current
        const generationAdvanced =
          (sceneGenerationRef.current !== undefined && head.generation > sceneGenerationRef.current) ||
          (before?.document.cloudGeneration !== undefined && head.generation > before.document.cloudGeneration) ||
          (gateBase?.generation !== undefined && head.generation > gateBase.generation)
        const replacementPublished =
          generationAdvanced || Boolean(gateBase?.currentVersionId && head.currentVersionId !== gateBase.currentVersionId)
        if (!replacementPublished) {
          // No successful replacement: a failed same-generation restore must preserve every draft.
          generationConflictRef.current = false
          generationConflictReasonRef.current = null
          setIsReadOnly(ownedSyncBlockedRef.current || accessDeniedRef.current || !canEditBoardRef.current)
          setRestorationGate(false)
          window.dispatchEvent(
            new CustomEvent('board-history-fence-refreshed', {
              detail: { boardId, generation: head.generation, restoreFence: head.restoreFence ?? 0 },
            }),
          )
          return
        }
      }
      const local = historyIsLocal ? await boardHistoryStore.getCommittedContent(boardId) : undefined
      const replacement = local
        ? {
            scene: local.document.scene,
            notes: local.notes,
            entry: { name: local.document.name },
            generation: local.version.generation,
            revisionId: '',
            noteRevisions: {},
          }
        : await readHistorySnapshot(boardId, undefined, true, canEditBoardRef.current)
      if (epoch !== boardEpochRef.current || user !== getFirebaseAuth()?.currentUser?.uid)
        throw new BoardContextChangedError()
      if (
        !historyIsLocal &&
        head &&
        (replacement.generation !== head.generation ||
          (historyHeadRef.current && historyHeadRef.current.generation !== replacement.generation))
      )
        throw new Error('A newer restoration is loading. Retry loading the board.')
      const ownedDocument = documentRef.current
      const nativeCurrent = await boardHistoryStore.getCommittedContent(boardId)
      const documentBase = ownedDocument ?? nativeCurrent?.document
      if (documentBase && !historyIsLocal && (documentBase.cloudGeneration ?? 1) < replacement.generation) {
        const verified = await getDocFromServer(doc(getFirestoreDb()!, 'boardScenes', boardId))
        const published = verified.data()
        if (
          !published ||
          published.restoreOperationId ||
          published.generation !== replacement.generation ||
          published.restoreFence !== head?.restoreFence
        )
          throw new Error('A newer restoration is being published. Waiting to reload the board.')
        const document = {
          ...documentBase,
          name: replacement.entry.name,
          scene: replacement.scene,
          cloudGeneration: replacement.generation,
          cloudRevisionId: replacement.revisionId,
          cloudVersionId: head?.currentVersionId,
          cloudRestoreFence: head?.restoreFence ?? 0,
          cloudNameRevision: head?.nameRevision ?? 0,
          syncStatus: 'synced' as const,
        }
        const committed = await boardHistoryStore.applyCloudRestore(document, {
          notes: replacement.notes,
          restoreFence: head?.restoreFence ?? 0,
          currentVersionId: head?.currentVersionId,
        })
        if (ownedDocument) documentRef.current = committed.document
      } else if (ownedDocument && local) documentRef.current = local.document
      if (user && !historyIsLocal) await discardRestoredSharedSceneDraft(boardId, user, replacement.generation)
      await replaceBoardNoteDrafts(noteIdentity, boardId, replacement.notes, replacement.noteRevisions)
      if (epoch !== boardEpochRef.current) throw new BoardContextChangedError()
      setPendingScene(refs, null, { boardId, uid: user })
      setRecoveredSharedScene(null)
      setIsEditingName(false)
      generationConflictRef.current = false
      sceneGenerationRef.current = historyIsLocal ? local?.document.cloudGeneration : replacement.generation
      elementsRef.current = prepareInitialElements(replacement.scene.elements)
      filesRef.current = (replacement.scene.files ?? {}) as BinaryFiles
      appStateRef.current = { ...replacement.scene.appState, theme: resolvedTheme }
      savedSignature.current = getSceneSignature(replacement.scene)
      committedSignatureRef.current = savedSignature.current
      awaitingInitialSceneRef.current = true
      userHasInteractedRef.current = false
      hasAutoZoomedRef.current = false
      apiRef.current?.history.clear()
      apiRef.current = null
      sceneSession.publish(elementsRef.current, appStateRef.current as any, filesRef.current)
      setInitialData({
        elements: elementsRef.current,
        appState: appStateRef.current,
        files: filesRef.current,
        libraryItems: initialData?.libraryItems ?? Promise.resolve([]),
        scrollToContent: true,
      })
      setBoardMeta((previous) => (previous ? { ...previous, boardName: replacement.entry.name } : previous))
      setCanvasEpoch((value) => value + 1)
      setHistoryOpen(false)
      queryClient.invalidateQueries({ queryKey: ['workspace'] })
      // Wait for the replacement canvas, not merely the network response, before enabling edits.
      await new Promise<void>((resolve, reject) => {
        const deadline = performance.now() + 15000
        const ready = () => {
          if (epoch !== boardEpochRef.current) {
            reject(new BoardContextChangedError())
            return
          }
          if (apiRef.current) {
            resolve()
            return
          }
          if (performance.now() > deadline) {
            reject(new Error('The restored canvas did not finish loading. Retry loading it.'))
            return
          }
          requestAnimationFrame(ready)
        }
        requestAnimationFrame(ready)
      })
      if (!historyIsLocal && historyHeadRef.current?.generation !== replacement.generation)
        throw new Error('A newer restoration replaced this board. Retry loading it.')
      if (!historyHeadRef.current?.restoreOperationId) {
        setRestorationGate(false)
        setIsReadOnly(ownedSyncBlockedRef.current || accessDeniedRef.current || !canEditBoardRef.current)
        setState(historyIsLocal ? 'Synced locally' : 'Synced')
      }
    })()
      .catch((error) => {
        if (epoch === boardEpochRef.current && !(error instanceof BoardContextChangedError))
          setRestorationError(error instanceof Error ? error.message : 'Could not load the restored board.')
        throw error
      })
      .finally(() => {
        if (hydrationInFlightRef.current === task) hydrationInFlightRef.current = undefined
      })
    hydrationInFlightRef.current = task
    return task
  }

  // The `boardScenes/{id}` head: history protocol, baseline seeding, generation/fence and restore gating.
  useEffect(() => {
    if (!initialData || historyIsLocal || accessDenied || presentationConfig) return
    const db = getFirestoreDb()
    if (!db) return
    return onSnapshot(
      doc(db, 'boardScenes', boardId),
      { includeMetadataChanges: true },
      (snapshot) => {
        if (!snapshot.exists() || snapshot.metadata.fromCache) return
        const head = snapshot.data()
        if (head.historyProtocolVersion !== 1) return
        historyProtocolRef.current = true
        historyHeadRef.current = head as any
        if (!isReadOnly && !head.restoreOperationId && !baselineInFlightRef.current) {
          const baselineEpoch = boardEpochRef.current
          const baselineUser = getFirebaseAuth()?.currentUser?.uid
          const timestamp = new Date().toISOString()
          const seedDocument: BoardDocument = documentRef.current ?? {
            id: boardId,
            projectId: boardMeta?.projectId ?? '',
            name: head.boardName ?? boardMeta?.boardName ?? 'Untitled',
            active: true,
            createdAt: boardMeta?.createdAt ?? timestamp,
            updatedAt: boardMeta?.updatedAt ?? timestamp,
            syncStatus: 'synced',
            revision: 0,
            baseRevision: 0,
            cloudRevisionId: head.headRevisionId,
            cloudGeneration: head.generation,
            cloudVersionId: head.currentVersionId ?? undefined,
            cloudRestoreFence: head.restoreFence ?? 0,
            cloudNameRevision: head.nameRevision ?? 0,
            syncAttempts: 0,
            nextSyncAt: null,
            lastSyncError: null,
            formatVersion: 1,
            scene: historyBaselineSceneRef.current ?? {
              elements: elementsRef.current,
              appState: appStateRef.current,
              files: filesRef.current as BoardScene['files'],
            },
          }
          const seedRead =
            historyReadContextRef.current?.generation === head.generation ? historyReadContextRef.current : undefined
          const task = workspaceApi
            .loadDeferredCloudNotes(boardId, seedDocument, seedRead)
            .then(() => {
              if (
                baselineEpoch !== boardEpochRef.current ||
                baselineUser !== getFirebaseAuth()?.currentUser?.uid ||
                restoreGateRef.current
              )
                return
            })
            .catch((error) => console.error('Could not initialize complete board history:', error))
            .finally(() => {
              if (baselineInFlightRef.current === task) baselineInFlightRef.current = undefined
            })
          baselineInFlightRef.current = task
        }
        setHistoryGeneration(head.generation)
        setHistoryFence(head.restoreFence ?? 0)
        if (head.restoreOperationId) setRestorationGate(true)
        else if (
          restoreGateBaseRef.current &&
          ((restoreGateBaseRef.current.generation !== undefined &&
            head.generation > restoreGateBaseRef.current.generation) ||
            (head.restoreFence ?? 0) > (restoreGateBaseRef.current.restoreFence ?? 0))
        ) {
          // A restore may already have advanced the local scene/document
          // metadata before its replacement chunks finish loading. The remote
          // generation/fence is authoritative: keep every editor blocked until
          // restoreHydrateRef applies the full replacement scene.
          void restoreHydrateRef.current().catch(() => {})
        } else if (
          (sceneGenerationRef.current !== undefined && sceneGenerationRef.current !== head.generation) ||
          (documentRef.current?.cloudGeneration !== undefined && documentRef.current.cloudGeneration !== head.generation) ||
          generationConflictRef.current
        ) {
          void restoreHydrateRef.current().catch(() => {})
        } else if (restoreGateRef.current && !hydrationInFlightRef.current) {
          // A same-generation abort retains drafts. Refresh the fence before producers resume.
          generationConflictRef.current = false
          generationConflictReasonRef.current = null
          setIsReadOnly(ownedSyncBlockedRef.current || accessDeniedRef.current || !canEditBoardRef.current)
          setRestorationGate(false)
          window.dispatchEvent(
            new CustomEvent('board-history-fence-refreshed', {
              detail: { boardId, generation: head.generation, restoreFence: head.restoreFence ?? 0 },
            }),
          )
        } else
          setHistoryEditingState(boardId, {
            blocked: restoreGateRef.current,
            generation: head.generation,
            restoreFence: head.restoreFence ?? 0,
          })
      },
      (error) => {
        if ((error as { code?: string }).code === 'permission-denied')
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
        else if (restoreGateRef.current)
          setRestorationError('Connection lost while restoring. Waiting to verify the current board.')
      },
    )
  }, [boardId, Boolean(initialData), historyIsLocal, accessDenied, Boolean(presentationConfig), setRestorationGate])

  useEffect(() => {
    if (!initialData || historyIsLocal || accessDenied || presentationConfig) return
    // The canvas has committed its initial render before this effect runs;
    // protected speaker-note history is intentionally outside the drawing path.
    const load = () => void workspaceApi.loadDeferredCloudNotes(boardId)
    load()
    window.addEventListener('online', load)
    return () => window.removeEventListener('online', load)
  }, [boardId, Boolean(initialData), historyIsLocal, accessDenied, Boolean(presentationConfig)])

  useEffect(() => {
    const retry = () => {
      if (restoreGateRef.current && restorationError) void restoreHydrateRef.current().catch(() => {})
    }
    window.addEventListener('online', retry)
    return () => window.removeEventListener('online', retry)
  }, [restorationError])

  // History dialog callbacks.
  const isDirty = async () =>
    Boolean(
      pendingSceneRef.current ||
      isEditingName ||
      (!historyIsLocal && documentRef.current && documentRef.current.syncStatus !== 'synced') ||
      (await hasDirtyBoardNotes(noteIdentity, boardId)) ||
      (!historyIsLocal && (await boardHistoryStore.listOutbox(boardId)).length),
    )
  const onRestoreStart = () => setRestorationGate(true)
  const onRestoreComplete = () => restoreHydrateRef.current()
  const onRestoreFailed = () => {
    if (historyIsLocal) {
      setRestorationGate(false)
      return
    }
    const db = getFirestoreDb()
    if (db)
      void recoverPendingCloudRestore(boardId)
        .then(() => getDocFromServer(doc(db, 'boardScenes', boardId)))
        .then((snapshot) => {
          const head = snapshot.data()
          if (head && !head.restoreOperationId && head.generation === sceneGenerationRef.current)
            setRestorationGate(false)
          else if (head) {
            historyHeadRef.current = head as any
            if (!head.restoreOperationId) void restoreHydrateRef.current().catch(() => {})
          }
        })
        .catch(() =>
          setRestorationError('Could not verify restore status. Editing remains paused until the board is verified.'),
        )
  }
  const retryRestore = () => void restoreHydrateRef.current().catch(() => {})

  return {
    setRestorationGate,
    historyIsLocal,
    noteIdentity,
    dialog: { isDirty, onRestoreStart, onRestoreComplete, onRestoreFailed, retryRestore },
  }
}
