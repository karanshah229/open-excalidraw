/**
 * Header content portalled into the app shell: breadcrumb with inline rename
 * and "copy file name", and the status group (view-only badge / Make a copy,
 * Share, sync status or board info, collaborator avatars).
 */
import { useEffect, useState } from 'react'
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

export interface BoardHeaderProps {
  boardId: string
  persistence: BoardPersistence
  nameEditing: NameEditingState
  authUser: ReturnType<typeof useAuth>['user']
  onOpenShare: () => void
  makeCopy: { isCopyingBoard: boolean; handleMakeCopy: () => void }
}

type BoardMeta = NonNullable<BoardPersistence['load']['boardMeta']>

function CopyFilenameButton({ boardName }: { boardName: string | undefined }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    if (!boardName) return
    if (await copyToClipboard(getFilenameWithExtension(boardName))) {
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    }
  }
  return (
    <button
      type="button"
      className="breadcrumb-copy-btn"
      onClick={(e) => {
        e.stopPropagation()
        void copy()
      }}
      title={copied ? 'Copied!' : 'Copy file name'}
      aria-label="Copy file name"
    >
      {copied ? <Check size={12} className="breadcrumb-copy-check" /> : <Copy size={12} />}
    </button>
  )
}

function useRename(persistence: BoardPersistence, nameEditing: NameEditingState) {
  const { boardMeta } = persistence.load
  const { isReadOnly, isRestoreGated } = persistence.status
  const { isEditingName, setIsEditingName, tempName, setTempName, nameInputRef } = nameEditing
  const locked = () => !boardMeta || isReadOnly || isRestoreGated()
  return {
    start() {
      if (locked()) return
      setTempName(boardMeta!.boardName)
      setIsEditingName(true)
      setTimeout(() => {
        nameInputRef.current?.focus()
        nameInputRef.current?.select()
      }, 0)
    },
    async finish() {
      if (!isEditingName || locked()) return
      setIsEditingName(false)
      const trimmed = tempName.trim() || 'Untitled'
      if (trimmed !== boardMeta!.boardName) await persistence.actions.renameBoard(trimmed, boardMeta!)
    },
    cancel() {
      setIsEditingName(false)
      if (boardMeta) setTempName(boardMeta.boardName)
    },
  }
}

function EditableName({
  boardMeta,
  persistence,
  nameEditing,
}: {
  boardMeta: BoardMeta
  persistence: BoardPersistence
  nameEditing: NameEditingState
}) {
  const rename = useRename(persistence, nameEditing)
  const { isEditingName, tempName, setTempName, nameInputRef } = nameEditing
  if (isEditingName)
    return (
      <form
        className="breadcrumb-name-form"
        onSubmit={(e) => {
          e.preventDefault()
          void rename.finish()
        }}
      >
        <input
          ref={nameInputRef}
          type="text"
          className="breadcrumb-name-input"
          value={tempName}
          onChange={(e) => setTempName(e.target.value)}
          onBlur={() => void rename.finish()}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault()
              rename.cancel()
            }
          }}
          maxLength={60}
          aria-label="Edit board name"
        />
      </form>
    )
  return (
    <div className="breadcrumb-current-group">
      <button
        type="button"
        className="breadcrumb-item breadcrumb-current breadcrumb-current--clickable"
        title={boardMeta.boardName}
        onClick={rename.start}
      >
        {boardMeta.boardName}
      </button>
      <button
        type="button"
        className="breadcrumb-edit-btn"
        onClick={rename.start}
        title="Edit board name"
        aria-label="Edit board name"
      >
        <Pencil size={12} />
      </button>
      <CopyFilenameButton boardName={boardMeta.boardName} />
    </div>
  )
}

function BoardTrail({ persistence, nameEditing }: { persistence: BoardPersistence; nameEditing: NameEditingState }) {
  const { boardMeta } = persistence.load
  if (!boardMeta) return <span className="breadcrumb-item breadcrumb-current">Loading…</span>
  if (persistence.status.isReadOnly)
    return (
      <div className="breadcrumb-current-group">
        <span className="breadcrumb-item breadcrumb-current" title={boardMeta.boardName}>
          {boardMeta.boardName}
        </span>
        <CopyFilenameButton boardName={boardMeta.boardName} />
      </div>
    )
  return (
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
      <EditableName boardMeta={boardMeta} persistence={persistence} nameEditing={nameEditing} />
    </>
  )
}

function StatusActions({
  persistence,
  authUser,
  onOpenShare,
  makeCopy,
}: Pick<BoardHeaderProps, 'persistence' | 'authUser' | 'onOpenShare' | 'makeCopy'>) {
  const { boardMeta } = persistence.load
  const { isReadOnly, isSharedBoard } = persistence.status
  if (isReadOnly)
    return (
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
    )
  const ownsSharedBoard = Boolean(authUser?.uid && boardMeta?.projectOwnerId === authUser.uid)
  if (isSharedBoard && !ownsSharedBoard) return null
  return (
    <button type="button" className="header-share-btn" onClick={onOpenShare} title="Share board">
      <Share2 size={13} />
      <span>Share</span>
    </button>
  )
}

function BoardStatus({ persistence }: { persistence: BoardPersistence }) {
  const { boardMeta } = persistence.load
  const { isReadOnly, state, document, getSceneSize } = persistence.status
  const details = {
    boardName: boardMeta?.boardName || 'Untitled',
    createdAt: boardMeta?.createdAt,
    updatedAt: boardMeta?.updatedAt,
    projectOwnerId: boardMeta?.projectOwnerId,
    projectOwnerName: boardMeta?.projectOwnerName,
    projectOwnerEmail: boardMeta?.projectOwnerEmail,
    getSceneSize,
  }
  if (isReadOnly && state !== 'Project deleted') return <BoardInfoDropdown {...details} />
  return (
    <SyncStatusDropdown
      {...details}
      state={state}
      cloudSync={!persistence.history.isLocal}
      onResolveConflict={persistence.actions.resolveConflict}
      lastSyncError={document.lastSyncError}
      version={document.revision}
    />
  )
}

export function BoardHeader({ persistence, nameEditing, authUser, onOpenShare, makeCopy }: BoardHeaderProps) {
  const [, setSlotTick] = useState(0)
  useEffect(() => {
    // Trigger re-render to connect portals once header slots mount or re-mount on auth change
    setSlotTick((t) => t + 1)
  }, [authUser])
  const navSlot = typeof window === 'undefined' ? null : window.document.getElementById('header-nav-slot')
  const statusSlot = typeof window === 'undefined' ? null : window.document.getElementById('header-status-slot')

  return (
    <>
      {navSlot &&
        createPortal(
          <nav className="header-breadcrumb" aria-label="Breadcrumb">
            <Link to="/" className="breadcrumb-item breadcrumb-link" title="Workspace">
              Workspace
            </Link>
            <span className="breadcrumb-separator" aria-hidden="true">
              /
            </span>
            <BoardTrail persistence={persistence} nameEditing={nameEditing} />
          </nav>,
          navSlot,
        )}
      {statusSlot &&
        createPortal(
          <div className="header-status-group">
            <StatusActions
              persistence={persistence}
              authUser={authUser}
              onOpenShare={onOpenShare}
              makeCopy={makeCopy}
            />
            <BoardStatus persistence={persistence} />
            <CollaboratorBar collaborators={persistence.room.activeCollaborators} />
          </div>,
          statusSlot,
        )}
    </>
  )
}
