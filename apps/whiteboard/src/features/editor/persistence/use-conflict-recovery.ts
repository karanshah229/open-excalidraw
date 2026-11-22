/**
 * Conflict recovery actions shown in the sync-status menu: keep local, save
 * the local draft as a new board, or download it. Internal to
 * `useBoardPersistence`.
 */
import { useCallback } from 'react'
import type { QueryClient } from '@tanstack/react-query'
import type { useNavigate } from '@tanstack/react-router'
import type { BinaryFiles } from '@excalidraw/excalidraw/types'
import type { BoardScene } from '@agentic-whiteboard/storage'
import { workspaceApi, workspaceStore } from '../../workspace/workspace-api'
import { readSharedSceneDraft } from '../../sharing/shared-scene-drafts'
import { getFirebaseAuth } from '../../../lib/firebase'
import type { EditorRefs } from '../editor-refs'
import type { BoardSessionSetters } from '../editor-types'
import { recoveredDraftFilename } from '../filename'

export function useConflictRecovery({
  boardId,
  refs,
  boardName,
  navigate,
  queryClient,
  setState,
}: {
  boardId: string
  refs: EditorRefs
  boardName: string | undefined
  navigate: ReturnType<typeof useNavigate>
  queryClient: QueryClient
  setState: BoardSessionSetters['setState']
}) {
  const { documentRef, sceneGenerationRef } = refs

  const keepLocalConflict = useCallback(async () => {
    await workspaceApi.keepLocalConflict(boardId)
    queryClient.invalidateQueries({ queryKey: ['workspace'] })
  }, [boardId, queryClient])

  const getRecoverableConflictScene = useCallback(async (): Promise<BoardScene> => {
    const local = await workspaceApi.loadBoard(boardId)
    if (
      local?.scene?.elements &&
      (local.syncStatus === 'conflict' || (local.cloudGeneration ?? 1) !== (sceneGenerationRef.current ?? 1))
    )
      return local.scene
    const uid = getFirebaseAuth()?.currentUser?.uid
    if (uid) {
      const draft = await readSharedSceneDraft(boardId, uid)
      if (draft?.scene?.elements) return draft.scene
    }
    throw new Error('No recoverable local draft was found for this board.')
  }, [boardId])

  const saveConflictAsNewBoard = useCallback(async () => {
    try {
      const scene = await getRecoverableConflictScene()
      const uid = getFirebaseAuth()?.currentUser?.uid ?? 'local-user'
      const workspace = await workspaceApi.listWorkspace()
      let project = workspace.projects.find((item) => item.ownerId === uid && !item.deletedAt && !item.isShared)
      if (!project) project = await workspaceApi.createProject('Recovered boards')
      const name = `${boardName || documentRef.current?.name || 'Board'} (Recovered)`
      const board = await workspaceApi.createBoard(project.id, name)
      const blank = await workspaceStore.loadBoard(board.id)
      if (!blank) throw new Error('Could not open the new recovery board.')
      await workspaceApi.saveBoard({
        ...blank,
        name,
        scene,
        revision: blank.revision + 1,
        cloudGeneration: 1,
        cloudScenePending: false,
        syncStatus: 'local-only',
        nextSyncAt: null,
        lastSyncError: null,
      })
      await workspaceApi.flushCloud()
      await queryClient.invalidateQueries({ queryKey: ['workspace'] })
      await navigate({ to: '/boards/$boardId', params: { boardId: board.id } })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not save the local draft as a new board.'
      if (documentRef.current) documentRef.current.lastSyncError = message
      setState('Sync failed')
    }
  }, [boardName, getRecoverableConflictScene, navigate, queryClient])

  const downloadConflictDraft = useCallback(async () => {
    try {
      const scene = await getRecoverableConflictScene()
      const { serializeAsJSON } = await import('@excalidraw/excalidraw')
      const json = serializeAsJSON(scene.elements as any, scene.appState as any, (scene.files ?? {}) as BinaryFiles, 'local')
      const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }))
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = recoveredDraftFilename(boardName)
      anchor.click()
      URL.revokeObjectURL(url)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not export the local draft.'
      if (documentRef.current) documentRef.current.lastSyncError = message
      setState('Sync failed')
    }
  }, [boardName, getRecoverableConflictScene])

  return { keepLocalConflict, saveConflictAsNewBoard, downloadConflictDraft }
}
