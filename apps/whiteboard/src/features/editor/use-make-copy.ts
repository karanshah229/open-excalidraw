/**
 * "Make a copy" for read-only viewers: a workspace-level action that creates a
 * new board in the viewer's own workspace from the current scene mirror.
 */
import { useCallback, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import type { BoardScene } from '@agentic-whiteboard/storage'
import { workspaceApi } from '../workspace/workspace-api'
import { isBoardCoreV2 } from '../board-core/core-flag'
import { sceneReader } from '../scenes/scene-reader'
import type { useAuth } from '../../lib/auth-context'

type Auth = ReturnType<typeof useAuth>

export function useMakeCopy({
  authUser,
  signInWithGoogle,
  boardName,
  getScene,
}: {
  authUser: Auth['user']
  signInWithGoogle: Auth['signInWithGoogle']
  boardName: string | undefined
  getScene: () => { elements: any[]; appState: Record<string, unknown>; files: unknown }
}) {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [isCopyingBoard, setIsCopyingBoard] = useState(false)

  const handleMakeCopy = useCallback(async () => {
    if (!authUser) {
      await signInWithGoogle()
      return
    }
    setIsCopyingBoard(true)
    try {
      const { projects } = await workspaceApi.listWorkspace()
      let targetProjectId = projects[0]?.id
      let targetOwnerId = projects[0]?.ownerId ?? authUser.uid
      if (!targetProjectId) {
        const newProj = await workspaceApi.createProject('General')
        targetProjectId = newProj.id
        targetOwnerId = newProj.ownerId
      }
      const copyName = `Copy of ${boardName || 'Untitled'}`
      const newBoard = await workspaceApi.createBoard(targetProjectId, copyName)
      const current = getScene()
      const scene: BoardScene = {
        elements: current.elements,
        files: current.files as BoardScene['files'],
        appState: current.appState,
      }
      if (isBoardCoreV2) {
        // The first v2 head needs the board metadata in the cloud (rules bind it, B20).
        await workspaceApi.ensureBoardInCloud(newBoard.id)
        await sceneReader.seedNewBoard(newBoard.id, scene, { ownerId: targetOwnerId, projectId: targetProjectId })
      } else {
        await workspaceApi.saveBoard({ ...newBoard, scene })
      }
      queryClient.invalidateQueries({ queryKey: ['workspace'] })
      navigate({ to: '/boards/$boardId', params: { boardId: newBoard.id } })
    } catch (err) {
      console.error('Failed to make copy:', err)
    } finally {
      setIsCopyingBoard(false)
    }
  }, [authUser, boardName, navigate, queryClient, signInWithGoogle])

  return { isCopyingBoard, handleMakeCopy }
}
