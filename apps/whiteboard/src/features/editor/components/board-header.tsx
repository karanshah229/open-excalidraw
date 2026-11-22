/**
 * Header content portalled into the app shell: breadcrumb with inline rename
 * and "copy file name", and the status group (view-only badge / Make a copy,
 * Share, sync status or board info, collaborator avatars).
 */
import { useCallback, useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { Link } from '@tanstack/react-router'
import { Check, Copy, Eye, Pencil, Share2 } from 'lucide-react'
import { BoardInfoDropdown } from '../../../components/board-info-dropdown'
import { SyncStatusDropdown } from '../../../components/sync-status-dropdown'
import { CollaboratorBar } from '../../collaboration'
import type { useAuth } from '../../../lib/auth-context'
import type { BoardPersistence } from '../persistence/use-board-persistence'
import type { NameEditingState } from '../use-name-editing'
import { copyToClipboard, getFilenameWithExtension } from '../filename'
import { isBoardCoreV2 } from '../../board-core/core-flag'

export interface BoardHeaderProps {
  boardId: string
  persistence: BoardPersistence
  nameEditing: NameEditingState
  authUser: ReturnType<typeof useAuth>['user']
  onOpenShare: () => void
  makeCopy: { isCopyingBoard: boolean; handleMakeCopy: () => void }
}

export function BoardHeader({ boardId, persistence, nameEditing, authUser, onOpenShare, makeCopy }: BoardHeaderProps) {
  const { boardMeta } = persistence.load
  const { isReadOnly, isSharedBoard, state, document, getSceneSize, isRestoreGated } = persistence.status
  const { renameBoard, keepLocalConflict, saveConflictAsNewBoard, downloadConflictDraft } = persistence.actions
  const { isEditingName, setIsEditingName, tempName, setTempName, nameInputRef } = nameEditing
  const [copiedFilename, setCopiedFilename] = useState(false)

  const [, setSlotTick] = useState(0)
  useEffect(() => {
    // Trigger re-render to connect portals once header slots mount or re-mount on auth change
    setSlotTick((t) => t + 1)
  }, [authUser])
  const currentNavSlot = typeof window !== 'undefined' ? window.document.getElementById('header-nav-slot') : null
  const currentStatusSlot = typeof window !== 'undefined' ? window.document.getElementById('header-status-slot') : null

  const handleCopyFilename = useCallback(
    async (e: React.MouseEvent) => {
      e.stopPropagation()
      if (!boardMeta?.boardName) return
      const success = await copyToClipboard(getFilenameWithExtension(boardMeta.boardName))
      if (success) {
        setCopiedFilename(true)
        setTimeout(() => setCopiedFilename(false), 1500)
      }
    },
    [boardMeta?.boardName],
  )

  const startEditingName = useCallback(() => {
    if (!boardMeta || isReadOnly || isRestoreGated()) return
    setTempName(boardMeta.boardName)
    setIsEditingName(true)
    setTimeout(() => {
      nameInputRef.current?.focus()
      nameInputRef.current?.select()
    }, 0)
  }, [boardMeta, isReadOnly])

  const finishEditingName = useCallback(async () => {
    if (!isEditingName || !boardMeta || isReadOnly || isRestoreGated()) return
    setIsEditingName(false)
    const trimmed = tempName.trim() || 'Untitled'
    if (trimmed === boardMeta.boardName) return
    await renameBoard(trimmed, boardMeta)
  }, [boardId, boardMeta, isEditingName, isReadOnly, renameBoard, tempName])

  const cancelEditingName = useCallback(() => {
    setIsEditingName(false)
    if (boardMeta) setTempName(boardMeta.boardName)
  }, [boardMeta])

  const copyButton = (
    <button
      type="button"
      className="breadcrumb-copy-btn"
      onClick={handleCopyFilename}
      title={copiedFilename ? 'Copied!' : 'Copy file name'}
      aria-label="Copy file name"
    >
      {copiedFilename ? <Check size={12} className="breadcrumb-copy-check" /> : <Copy size={12} />}
    </button>
  )

  return (
    <>
      {currentNavSlot &&
        createPortal(
          <nav className="header-breadcrumb" aria-label="Breadcrumb">
            <Link to="/" className="breadcrumb-item breadcrumb-link" title="Workspace">
              Workspace
            </Link>
            <span className="breadcrumb-separator" aria-hidden="true">
              /
            </span>
            {boardMeta ? (
              isReadOnly ? (
                <div className="breadcrumb-current-group">
                  <span className="breadcrumb-item breadcrumb-current" title={boardMeta.boardName}>
                    {boardMeta.boardName}
                  </span>
                  {copyButton}
                </div>
              ) : (
                <>
                  <Link
                    to="/"
                    search={{ projectId: boardMeta.projectId || undefined }}
                    className="breadcrumb-item breadcrumb-link"
                    title={`Filter by ${boardMeta.projectName}`}
                  >
                    {boardMeta.projectName}
                  </Link>
                  <span className="breadcrumb-separator" aria-hidden="true">
                    /
                  </span>
                  {isEditingName ? (
                    <form
                      className="breadcrumb-name-form"
                      onSubmit={(e) => {
                        e.preventDefault()
                        finishEditingName()
                      }}
                    >
                      <input
                        ref={nameInputRef}
                        type="text"
                        className="breadcrumb-name-input"
                        value={tempName}
                        onChange={(e) => setTempName(e.target.value)}
                        onBlur={finishEditingName}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') {
                            e.preventDefault()
                            cancelEditingName()
                          }
                        }}
                        maxLength={60}
                        aria-label="Edit board name"
                      />
                    </form>
                  ) : (
                    <div className="breadcrumb-current-group">
                      <span
                        className="breadcrumb-item breadcrumb-current breadcrumb-current--clickable"
                        title={boardMeta.boardName}
                        onClick={startEditingName}
                      >
                        {boardMeta.boardName}
                      </span>
                      <button
                        type="button"
                        className="breadcrumb-edit-btn"
                        onClick={startEditingName}
                        title="Edit board name"
                        aria-label="Edit board name"
                      >
                        <Pencil size={12} />
                      </button>
                      {copyButton}
                    </div>
                  )}
                </>
              )
            ) : (
              <span className="breadcrumb-item breadcrumb-current">Loading…</span>
            )}
          </nav>,
          currentNavSlot,
        )}
      {currentStatusSlot &&
        createPortal(
          <div className="header-status-group">
            {isReadOnly ? (
              <>
                <span className="view-only-badge">
                  <Eye size={13} />
                  <span>View only</span>
                </span>

                <button
                  type="button"
                  className="make-copy-btn"
                  onClick={makeCopy.handleMakeCopy}
                  disabled={makeCopy.isCopyingBoard}
                  title="Make a copy in your workspace"
                >
                  <Copy size={13} />
                  <span>{makeCopy.isCopyingBoard ? 'Copying…' : 'Make a copy'}</span>
                </button>
              </>
            ) : (
              <>
                {(!isSharedBoard || (authUser?.uid && boardMeta?.projectOwnerId === authUser.uid)) && (
                  <button type="button" className="header-share-btn" onClick={onOpenShare} title="Share board">
                    <Share2 size={13} />
                    <span>Share</span>
                  </button>
                )}
              </>
            )}

            {isReadOnly && state !== 'Project deleted' ? (
              <BoardInfoDropdown
                boardName={boardMeta?.boardName || 'Untitled'}
                createdAt={boardMeta?.createdAt}
                updatedAt={boardMeta?.updatedAt}
                projectOwnerId={boardMeta?.projectOwnerId}
                projectOwnerName={boardMeta?.projectOwnerName}
                projectOwnerEmail={boardMeta?.projectOwnerEmail}
                getSceneSize={getSceneSize}
              />
            ) : (
              <SyncStatusDropdown
                state={state}
                boardId={boardId}
                // v2 keeps history in sceneHeads/*/versions; the v1 upload-outbox indicator does not apply.
                cloudHistoryEnabled={!persistence.history.isLocal && !isBoardCoreV2}
                onKeepLocalConflict={keepLocalConflict}
                onSaveConflictAsNewBoard={saveConflictAsNewBoard}
                onDownloadConflictDraft={downloadConflictDraft}
                lastSyncError={document.lastSyncError}
                boardName={boardMeta?.boardName || document.name || 'Untitled'}
                createdAt={boardMeta?.createdAt || document.createdAt}
                updatedAt={boardMeta?.updatedAt || document.updatedAt}
                projectOwnerId={boardMeta?.projectOwnerId}
                projectOwnerName={boardMeta?.projectOwnerName}
                projectOwnerEmail={boardMeta?.projectOwnerEmail}
                version={document.revision}
                getSceneSize={getSceneSize}
              />
            )}

            <CollaboratorBar collaborators={persistence.room.activeCollaborators} />
          </div>,
          currentStatusSlot,
        )}
    </>
  )
}
