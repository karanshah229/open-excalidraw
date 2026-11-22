/**
 * Board rename across the three v1 storage paths: owned document
 * (`workspaceApi.renameBoard` with name revision and fence), history-protocol
 * shared board (`boardHistoryStore.save` + `updateBoardContent`), and legacy
 * shared board (direct `boardShares` update). Internal to `useBoardPersistence`.
 */
import { useCallback } from 'react'
import { doc, updateDoc } from 'firebase/firestore'
import type { QueryClient } from '@tanstack/react-query'
import { boardHistoryStore } from '@agentic-whiteboard/storage'
import { projectCall } from '../../sharing/project-service'
import { workspaceApi } from '../../workspace/workspace-api'
import { sharingService } from '../../sharing/sharing-service'
import { readHistorySnapshot } from '../../history/history-service'
import { assertHistoryMutationAllowed } from '../../history/history-editing-gate'
import { getFirestoreDb } from '../../../lib/firebase'
import type { EditorRefs } from '../editor-refs'
import type { BoardMeta, BoardSessionSetters } from '../editor-types'

export function useBoardRename({
  boardId,
  refs,
  setBoardMeta,
  queryClient,
}: {
  boardId: string
  refs: EditorRefs
  setBoardMeta: BoardSessionSetters['setBoardMeta']
  queryClient: QueryClient
}) {
  const { documentRef, boardEpochRef, restoreGateRef, historyProtocolRef, historyHeadRef, sceneGenerationRef } = refs

  /** Optimistically renames the board; reverts the name in the UI if the write fails. */
  const renameBoard = useCallback(
    async (trimmed: string, boardMeta: BoardMeta) => {
      setBoardMeta((prev) => (prev ? { ...prev, boardName: trimmed } : prev))
      if (documentRef.current) {
        documentRef.current = { ...documentRef.current, name: trimmed }
      }
      const epoch = boardEpochRef.current
      try {
        assertHistoryMutationAllowed(boardId)
        const saved = documentRef.current
          ? await workspaceApi.renameBoard(boardId, trimmed, {
              nameRevision: historyHeadRef.current?.nameRevision,
              expectedFence: historyHeadRef.current?.restoreFence,
            })
          : null
        if (epoch !== boardEpochRef.current || restoreGateRef.current) return
        if (saved) {
          documentRef.current = saved
          setBoardMeta((prev) => (prev ? { ...prev, updatedAt: saved.updatedAt } : prev))
          void sharingService
            .syncBoardSceneToShare(boardId, saved.scene, trimmed, sceneGenerationRef.current)
            .catch(console.error)
        } else {
          if (historyProtocolRef.current) {
            let current = await boardHistoryStore.getCommittedContent(boardId)
            if (!current) {
              // A shared editor may have no local history record until their
              // first edit. Seed the version store from the authorized cloud
              // snapshot so a rename preserves the board and speaker notes.
              const cloud = await readHistorySnapshot(boardId, undefined, false, true)
              const head = historyHeadRef.current
              const document = documentRef.current ?? {
                id: boardId,
                projectId: boardMeta.projectId,
                name: cloud.entry.name,
                active: true,
                createdAt: boardMeta.createdAt ?? cloud.entry.createdAt,
                updatedAt: boardMeta.updatedAt ?? cloud.entry.createdAt,
                syncStatus: 'synced' as const,
                revision: 0,
                baseRevision: 0,
                syncAttempts: 0,
                nextSyncAt: null,
                lastSyncError: null,
                formatVersion: 1 as const,
                scene: cloud.scene,
              }
              current = await boardHistoryStore.initialize(
                {
                  ...document,
                  name: cloud.entry.name,
                  syncStatus: 'synced',
                  cloudRevisionId: cloud.revisionId,
                  cloudGeneration: cloud.generation,
                  cloudVersionId: cloud.entry.id,
                  cloudRestoreFence: head?.restoreFence ?? 0,
                  cloudNameRevision: head?.nameRevision ?? 0,
                },
                cloud.notes,
              )
            }
            if (!current) throw new Error('Load the complete board before renaming it.')
            if (epoch !== boardEpochRef.current || restoreGateRef.current) return
            const head = historyHeadRef.current
            const capture = await boardHistoryStore.save(
              { ...current.document, name: trimmed },
              {
                changedFields: { name: true },
                fieldBases: { nameRevision: head?.nameRevision ?? 0 },
                expectedFence: head?.restoreFence ?? 0,
              },
            )
            window.dispatchEvent(new CustomEvent('board-history-local-save', { detail: { boardId } }))
            if (navigator.onLine)
              await projectCall('updateBoardContent', {
                boardId,
                name: trimmed,
                mutationId: capture.version.localVersionId,
                generation: head?.generation ?? 1,
                expectedFence: head?.restoreFence ?? 0,
                nameRevision: head?.nameRevision ?? 0,
              })
          } else {
            const db = getFirestoreDb()
            if (!db) throw new Error('Cloud board is unavailable.')
            await updateDoc(doc(db, 'boardShares', boardId), { boardName: trimmed, updatedAt: new Date().toISOString() })
          }
        }
        queryClient.invalidateQueries({ queryKey: ['workspace'] })
      } catch (error) {
        console.error('Board rename failed:', error)
        if (epoch !== boardEpochRef.current || restoreGateRef.current) return
        setBoardMeta((prev) => (prev ? { ...prev, boardName: boardMeta.boardName } : prev))
        if (documentRef.current) {
          documentRef.current = { ...documentRef.current, name: boardMeta.boardName }
        }
      }
    },
    [boardId, queryClient],
  )

  /** MCP `rename_board`: unfenced workspace rename (risk R8, kept as-is). */
  const renameBoardFromBridge = useCallback(
    async (targetBoardId: string, newName: string) => {
      await workspaceApi.renameBoard(targetBoardId, newName)
      if (targetBoardId === boardId) {
        setBoardMeta((prev) => (prev ? { ...prev, boardName: newName } : prev))
        if (documentRef.current) {
          documentRef.current = { ...documentRef.current, name: newName }
        }
      }
      queryClient.invalidateQueries({ queryKey: ['workspace'] })
    },
    [boardId, queryClient],
  )

  return { renameBoard, renameBoardFromBridge }
}
