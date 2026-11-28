/** Renaming the open board (header, MCP bridge). */
import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { getFirebaseAuth } from '../../../lib/firebase'
import { sharingService } from '../../sharing/sharing-service'
import { projectCall } from '../../sharing/project-service'
import { workspaceApi } from '../../workspace/workspace-api'
import type { BoardMeta } from '../editor-types'
import type { V2Access } from './v2/board-access'

/** Renames the board where its name lives for this caller; throws when the caller may not rename it. */
async function renameForAccess(boardId: string, name: string, access: V2Access | null | undefined): Promise<void> {
  const cloud = access?.kind === 'allowed' && access.mode === 'cloud' ? access : null
  if (cloud?.role === 'editor') {
    // Editors rename too: the callable writes the owner's metadata document and the share policy,
    // authorized for the owner and editors.
    await projectCall('renameBoardV2', { boardId, name })
    return
  }
  const saved = await workspaceApi.renameBoard(boardId, name)
  if (cloud?.isShared) await renameSharePolicy(boardId, name, Boolean(saved))
  else if (!saved && cloud) throw new Error('Only the board owner or an editor can rename this board.')
}

async function renameSharePolicy(boardId: string, name: string, savedLocally: boolean): Promise<void> {
  const config = await sharingService.getShareConfig(boardId)
  if (config.ownerId === getFirebaseAuth()?.currentUser?.uid)
    await sharingService.saveShareConfig({ ...config, boardName: name })
  else if (!savedLocally) throw new Error('Only the board owner or an editor can rename a shared board.')
}

const withName = (name: string) => (meta: BoardMeta | null) => (meta ? { ...meta, boardName: name } : meta)

export function useBoardRename(
  boardId: string,
  getAccess: () => V2Access | null | undefined,
  boardEpochRef: MutableRefObject<number>,
  setBoardMeta: Dispatch<SetStateAction<BoardMeta | null>>,
) {
  const queryClient = useQueryClient()
  const renameBoard = useCallback(
    async (trimmed: string, meta: BoardMeta) => {
      setBoardMeta(withName(trimmed))
      const epoch = boardEpochRef.current
      try {
        await renameForAccess(boardId, trimmed, getAccess())
        queryClient.invalidateQueries({ queryKey: ['workspace'] })
      } catch (renameError) {
        console.error('Board rename failed:', renameError)
        if (epoch === boardEpochRef.current) setBoardMeta(withName(meta.boardName))
      }
    },
    [boardId, queryClient],
  )
  const renameBoardFromBridge = useCallback(
    async (targetBoardId: string, newName: string) => {
      await workspaceApi.renameBoard(targetBoardId, newName)
      if (targetBoardId === boardId) setBoardMeta(withName(newName))
      queryClient.invalidateQueries({ queryKey: ['workspace'] })
    },
    [boardId, queryClient],
  )
  return { renameBoard, renameBoardFromBridge }
}
