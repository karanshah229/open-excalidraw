/**
 * "Make a copy" for read-only viewers: a workspace-level action that creates a
 * new board in the viewer's own workspace from the current scene mirror.
 */
import { useCallback, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import type { BoardScene } from '@agentic-whiteboard/storage'
import { workspaceApi } from '../workspace/workspace-api'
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
      // The copy goes into a project the viewer owns; projects shared with them (often the
      // source board's own project) do not let a viewer create boards.
      const own = projects.find((project) => project.ownerId === authUser.uid)
      let targetProjectId = own?.id
      let targetOwnerId = own?.ownerId ?? authUser.uid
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
      // The first head needs the board metadata in the cloud (rules bind it, B20).
      await workspaceApi.ensureBoardInCloud(newBoard.id)
      await sceneReader.seedNewBoard(newBoard.id, scene, { ownerId: targetOwnerId, projectId: targetProjectId })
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
