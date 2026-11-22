/**
 * Dialogs rendered alongside every editor screen: Share, board history and
 * restoration progress.
 */
import { Suspense } from 'react'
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

export function BoardDialogs({ boardId, persistence, authUid, isShareModalOpen, setIsShareModalOpen }: BoardDialogsProps) {
  const { boardMeta, boardNotFound, accessDenied, presentationConfig } = persistence.load
  const { isReadOnly, markShared } = persistence.status
  const history = persistence.history
  return (
    <>
      {/* Header and Slides share one board-access dialog. */}
      {boardMeta && (
        <ShareModal
          open={isShareModalOpen && !boardNotFound && (!accessDenied || boardMeta.projectOwnerId === authUid)}
          onOpenChange={setIsShareModalOpen}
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
            onOpenChange={history.setOpen}
            source={history.source}
            canRestore={!isReadOnly && !accessDenied && !presentationConfig && !history.restorationBlocked}
            isDirty={history.isDirty}
            onRestoreStart={history.onRestoreStart}
            onRestoreComplete={history.onRestoreComplete}
            onRestoreFailed={history.onRestoreFailed}
          />
        </Suspense>
      ) : null}
      <RestorationProgress
        open={history.restorationBlocked}
        error={history.restorationError || undefined}
        onRetry={history.retryRestore}
      />
    </>
  )
}
