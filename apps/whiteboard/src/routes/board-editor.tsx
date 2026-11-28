/**
 * The `/boards/$boardId` route: composition only.
 *
 * - Persistence, sync, history and collaboration go through one boundary,
 *   `useBoardPersistence` (features/editor/persistence), on the ADR 008
 *   `BoardSession` (features/board-core).
 * - Editor concerns (interaction tracking, import, leave guard, MCP bridge,
 *   header, banners, dialogs, canvas) live in features/editor and
 *   features/mcp-bridge.
 *
 * The component instance survives board changes (no remount key on the route),
 * so every hook resets its per-board state on `boardId`.
 */
import { useMemo, useRef, useState, type ReactNode } from 'react'
import { useParams } from '@tanstack/react-router'
import { PresentationView } from './presentation'
import { registerWhiteboardFonts } from '../features/fonts/whiteboard-fonts'
import { FontLoadingFeedback } from '../features/fonts/font-loading-feedback'
import { BoardLoading } from '../components/board-loading'
import { useTheme } from '../lib/theme-context'
import { useAuth } from '../lib/auth-context'
import { createSceneSession } from '../features/scene/scene-session'
import { useEditorRefs } from '../features/editor/editor-refs'
import { useCanvasInteraction } from '../features/editor/use-canvas-interaction'
import { useNameEditingState } from '../features/editor/use-name-editing'
import { useBoardPersistence } from '../features/editor/persistence/use-board-persistence'
import { useEditorEnvironment } from '../features/editor/use-editor-environment'
import { useSceneImport } from '../features/editor/use-scene-import'
import { useLeaveGuard } from '../features/editor/use-leave-guard'
import { useMakeCopy } from '../features/editor/use-make-copy'
import { useMcpBridge, useMcpBridgeSender } from '../features/mcp-bridge/use-mcp-bridge'
import { BoardHeader } from '../features/editor/components/board-header'
import { EditorBanners } from '../features/editor/components/editor-banners'
import { BoardDialogs } from '../features/editor/components/board-dialogs'
import { BoardCanvas } from '../features/editor/components/board-canvas'
import {
  BoardAccessDeniedScreen,
  BoardLoadFailedScreen,
  BoardNotFoundScreen,
} from '../features/editor/components/board-status-screens'

// The app shell does not load the editor library; register the custom fonts before any board renders.
registerWhiteboardFonts()

export function BoardEditor() {
  const { boardId } = useParams({ from: '/boards/$boardId' })
  const { resolvedTheme } = useTheme()
  const { user: authUser, isLoading: isAuthLoading, signInWithGoogle } = useAuth()
  const refs = useEditorRefs()
  const editorShellRef = useRef<HTMLElement | null>(null)
  const sceneSession = useMemo(createSceneSession, [boardId])
  const [isShareModalOpen, setIsShareModalOpen] = useState(false)

  const { triggerAutoCenter, markSlideInteraction } = useCanvasInteraction(boardId, refs)
  const nameEditing = useNameEditingState()
  const bridgeSender = useMcpBridgeSender(boardId, refs)

  const persistence = useBoardPersistence({
    boardId,
    refs,
    authUser,
    isAuthLoading,
    resolvedTheme,
    sceneSession,
    triggerAutoCenter,
    sendScene: bridgeSender.sendScene,
  })
  const { initialData, boardMeta, accessDenied, boardNotFound, boardLoadFailed, presentationConfig } = persistence.load
  const { isReadOnly, hasUnsavedChanges, hasUnsavedChangesRef } = persistence.status
  const { isSpectator, isTransitioningCollab, isRefreshingAfterReconnect } = persistence.room

  useMcpBridge({ boardId, refs, sender: bridgeSender, persistence, authUser, boardMeta, resolvedTheme })
  useEditorEnvironment(refs.apiRef, resolvedTheme, initialData)

  const { importInputRef, importError, importSceneFile } = useSceneImport({
    apiRef: refs.apiRef,
    imports: persistence.edits.imports,
    canImport: Boolean(
      initialData &&
      !isReadOnly &&
      !isRefreshingAfterReconnect &&
      !isSpectator &&
      !isTransitioningCollab &&
      !accessDenied &&
      !presentationConfig &&
      !boardNotFound,
    ),
  })

  useLeaveGuard({
    flushSave: persistence.edits.flush,
    hasUnsavedChanges,
    hasUnsavedChangesRef,
    isReadOnly,
    isPresentation: Boolean(presentationConfig),
    accessDenied,
    isRefreshingAfterReconnect,
  })

  const makeCopy = useMakeCopy({
    authUser,
    signInWithGoogle,
    boardName: boardMeta?.boardName,
    getScene: persistence.edits.getScene,
  })

  const withDialogs = (content: ReactNode) => (
    <>
      {content}
      <FontLoadingFeedback />
      <BoardDialogs
        boardId={boardId}
        persistence={persistence}
        authUid={authUser?.uid}
        isShareModalOpen={isShareModalOpen}
        setIsShareModalOpen={setIsShareModalOpen}
      />
    </>
  )

  if (presentationConfig && !accessDenied) return <PresentationView boardId={boardId} config={presentationConfig} />
  if (accessDenied) return withDialogs(<BoardAccessDeniedScreen />)
  if (boardNotFound) return withDialogs(<BoardNotFoundScreen />)
  if (!initialData && boardLoadFailed) return withDialogs(<BoardLoadFailedScreen onRetry={persistence.load.retry} />)
  if (!initialData) return withDialogs(<BoardLoading />)

  return withDialogs(
    <main ref={editorShellRef} className="editor-shell">
      <BoardHeader
        boardId={boardId}
        persistence={persistence}
        nameEditing={nameEditing}
        authUser={authUser}
        onOpenShare={() => setIsShareModalOpen(true)}
        makeCopy={makeCopy}
      />
      <EditorBanners
        isSpectator={isSpectator}
        isTransitioningCollab={isTransitioningCollab}
        isRefreshingAfterReconnect={isRefreshingAfterReconnect}
      />
      <BoardCanvas
        boardId={boardId}
        initialData={initialData}
        refs={refs}
        persistence={persistence}
        resolvedTheme={resolvedTheme}
        authUser={authUser}
        sceneSession={sceneSession}
        editorShellRef={editorShellRef}
        importInputRef={importInputRef}
        importError={importError}
        importSceneFile={importSceneFile}
        triggerAutoCenter={triggerAutoCenter}
        markSlideInteraction={markSlideInteraction}
        sendScene={() => bridgeSender.sendScene()}
        isShareModalOpen={isShareModalOpen}
        onOpenShare={() => setIsShareModalOpen(true)}
      />
    </main>,
  )
}
