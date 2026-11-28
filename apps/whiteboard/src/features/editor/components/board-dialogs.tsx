/**
 * Dialogs rendered alongside every editor screen: Share, board history and
 * restoration progress.
 */
import { startTransition, Suspense } from 'react'
import { ShareModal } from '../../../components/share-modal'
import { RestorationProgress } from '../../history/restoration-progress'
// History stays in the board route bundle so an editor that goes offline after
// loading the canvas can still open its local version history without a failed
// lazy-chunk request taking down the whole board route (B27).
import HistoryDialog from '../../history/history-dialog'
import type { BoardPersistence } from '../persistence/use-board-persistence'

export interface BoardDialogsProps {
  boardId: string
  persistence: BoardPersistence
  authUid: string | undefined
  isShareModalOpen: boolean
  setIsShareModalOpen: (open: boolean) => void
}

/**
 * Closing a dialog re-renders the editor and unmounts the dialog (the history preview is a whole
 * Excalidraw instance). Run that as a transition so the key press that closes it gets its next
 * frame first; opening stays urgent.
 */
const closeAsTransition = (setOpen: (open: boolean) => void) => (open: boolean) => {
  if (open) setOpen(true)
  else startTransition(() => setOpen(false))
}

export function BoardDialogs({
  boardId,
  persistence,
  authUid,
  isShareModalOpen,
  setIsShareModalOpen,
}: BoardDialogsProps) {
  const { boardMeta, boardNotFound, accessDenied, presentationConfig } = persistence.load
  const { isReadOnly, markShared } = persistence.status
  const history = persistence.history
  return (
    <>
      {/* Header and Slides share one board-access dialog. */}
      {boardMeta && (
        <ShareModal
          open={isShareModalOpen && !boardNotFound && (!accessDenied || boardMeta.projectOwnerId === authUid)}
          onOpenChange={closeAsTransition(setIsShareModalOpen)}
          onShareConfigSaved={markShared}
          boardId={boardId}
          boardName={boardMeta.boardName}
          ownerId={boardMeta.projectOwnerId}
          scene={persistence.edits.getScene()}
        />
      )}
      {history.source ? (
        <Suspense fallback={null}>
          <HistoryDialog
            open={history.open}
            onOpenChange={closeAsTransition(history.setOpen)}
            source={history.source}
            canRestore={!isReadOnly && !accessDenied && !presentationConfig && !history.restorationBlocked}
            isDirty={history.isDirty}
            onRestoreStart={history.onRestoreStart}
            onRestoreComplete={history.onRestoreComplete}
            onRestoreFailed={history.onRestoreFailed}
          />
        </Suspense>
      ) : null}
      <RestorationProgress open={history.restorationBlocked} />
    </>
  )
}
