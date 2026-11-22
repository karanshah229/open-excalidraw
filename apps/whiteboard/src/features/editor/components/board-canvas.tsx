/**
 * The canvas area: drop-capture import, hidden file input, import error, the
 * Excalidraw mount with all its props, the main menu and the Slides panel.
 */
import { useState, type MutableRefObject, type RefObject } from 'react'
import { History } from 'lucide-react'
import { Excalidraw } from '@excalidraw/excalidraw'
import { getFirebaseAuth, isFirebaseConfigured } from '../../../lib/firebase'
import type { useAuth } from '../../../lib/auth-context'
import { getSlides, newSlideData, slideLabel, slideMetadata } from '../../slides/slide-model'
import { convertSelectedFramesToSlides, normalizeDuplicatedSlides } from '../../slides/slide-commands'
import { copySlideNotes } from '../../slides/notes-store'
import { readSidebarPinned } from '../../sidebar/sidebar-preferences'
import { SlidesPanel } from '../../slides/slides-panel'
import type { createSceneSession } from '../../scene/scene-session'
import type { EditorRefs } from '../editor-refs'
import type { EditorInitialData } from '../editor-types'
import type { BoardPersistence } from '../persistence/use-board-persistence'
import { saveLibraryItems } from '../library'
import { isBoardCoreV2 } from '../../board-core/core-flag'
import { BoardMainMenu } from './board-main-menu'

const slideFrameTool = { label: 'Slide', createCustomData: newSlideData }
const IMPORT_FILE_PATTERN = /\.(excalidraw|json)$/i

function validateEmbeddable(url: string) {
  try {
    return new URL(url).protocol === 'https:'
  } catch {
    return false
  }
}

export interface BoardCanvasProps {
  boardId: string
  initialData: EditorInitialData
  refs: EditorRefs
  persistence: BoardPersistence
  resolvedTheme: 'light' | 'dark'
  authUser: ReturnType<typeof useAuth>['user']
  sceneSession: ReturnType<typeof createSceneSession>
  editorShellRef: RefObject<HTMLElement>
  importInputRef: MutableRefObject<HTMLInputElement | null>
  importError: string | null
  importSceneFile: (file: File) => Promise<void>
  triggerAutoCenter: () => void
  markSlideInteraction: () => void
  sendScene: () => void
  isShareModalOpen: boolean
  onOpenShare: () => void
}

export function BoardCanvas(props: BoardCanvasProps) {
  const {
    boardId,
    initialData,
    refs,
    persistence,
    resolvedTheme,
    authUser,
    sceneSession,
    editorShellRef,
    importInputRef,
    importError,
    importSceneFile,
    triggerAutoCenter,
    markSlideInteraction,
    sendScene,
    isShareModalOpen,
    onOpenShare,
  } = props
  const { apiRef, userHasInteractedRef, hasAutoZoomedRef, pendingSceneRef } = refs
  const { canvasEpoch, boardMeta, accessDenied, presentationConfig } = persistence.load
  const { isReadOnly, isSharedBoard, hasUnsavedChangesRef } = persistence.status
  const { onChange } = persistence.edits
  const { onPointerUpdate, isSpectator, isRefreshingAfterReconnect } = persistence.room
  // v1 freezes the canvas while live collaboration connects (its reconnect barrier needs it);
  // v2 merges by LWW at any time, so its banner is informational and edits are never dropped.
  const isTransitioningCollab = persistence.room.isTransitioningCollab && !isBoardCoreV2
  const history = persistence.history
  const restorationBlocked = history.restorationBlocked
  const [isSlideStageOpen, setIsSlideStageOpen] = useState(false)
  const canEditMenu = !isReadOnly && !isSpectator

  return (
    <div
      className="board-canvas"
      onDropCapture={(event) => {
        const file = Array.from(event.dataTransfer.files).find((item) => IMPORT_FILE_PATTERN.test(item.name))
        if (!file) return
        event.preventDefault()
        event.stopPropagation()
        void importSceneFile(file)
      }}
    >
      <input
        ref={importInputRef}
        type="file"
        accept=".excalidraw,.json,.png,.svg"
        aria-label="Import board file"
        hidden
        onChange={(event) => {
          const file = event.currentTarget.files?.[0]
          event.currentTarget.value = ''
          if (file) void importSceneFile(file)
        }}
      />
      {importError && <div role="alert">{importError}</div>}
      <Excalidraw
        key={`${boardId}:${canvasEpoch}`}
        theme={resolvedTheme}
        initialData={{
          ...initialData,
          appState: { ...initialData.appState, defaultSidebarDockedPreference: readSidebarPinned() },
        }}
        onChange={onChange}
        onPointerUpdate={onPointerUpdate}
        frameTool={{
          ...slideFrameTool,
          onSelect: () => {
            const api = apiRef.current
            if (!api || isReadOnly || isSpectator || isTransitioningCollab || accessDenied) return false
            const frames = convertSelectedFramesToSlides(api)
            if (!frames.length) return false
            markSlideInteraction()
            return true
          },
        }}
        getFrameLabel={slideLabel}
        onDuplicate={(next, previous) => {
          const known = new Set(previous.map((element) => element.id))
          for (const copy of getSlides(next).filter((slide) => !known.has(slide.id))) {
            const source = getSlides(previous).find((slide) => slideMetadata(slide)!.orderKey === slideMetadata(copy)!.orderKey)
            if (source)
              void copySlideNotes(
                {
                  identity: authUser?.uid || 'local-user',
                  boardId,
                  projectId: boardMeta?.projectId || '',
                  cloud: Boolean(isFirebaseConfigured && (isSharedBoard || (authUser && !authUser.isAnonymous))),
                },
                source.id,
                copy.id,
              ).catch(console.error)
          }
          return normalizeDuplicatedSlides(next, previous)
        }}
        viewModeEnabled={isReadOnly || isSpectator || isTransitioningCollab || isRefreshingAfterReconnect || restorationBlocked}
        detectScroll
        autoFocus={!isShareModalOpen && !history.open && !restorationBlocked}
        handleKeyboardGlobally={!isShareModalOpen && !isSlideStageOpen && !history.open && !restorationBlocked}
        objectsSnapModeEnabled
        aiEnabled={false}
        validateEmbeddable={validateEmbeddable}
        UIOptions={{
          tools: { image: true },
          canvasActions: {
            changeViewBackgroundColor: !isReadOnly && !isSpectator && !isTransitioningCollab && !isRefreshingAfterReconnect,
            clearCanvas: !isReadOnly && !isSpectator,
            export: { saveFileToDisk: true },
            loadScene: false,
            saveToActiveFile: !isReadOnly && !isSpectator,
            saveAsImage: true,
            toggleTheme: false,
          },
        }}
        excalidrawAPI={(api) => {
          apiRef.current = api
          if (import.meta.env.DEV) {
            ;(window as any).__excalidrawAPI = api
            ;(window as any).__centerBoardContent = () => {
              hasAutoZoomedRef.current = false
              triggerAutoCenter()
            }
            ;(window as any).__setUserInteracted = () => {
              userHasInteractedRef.current = true
            }
            ;(window as any).__hasUserInteracted = () => userHasInteractedRef.current
            ;(window as any).__hasUnsavedChanges = () => hasUnsavedChangesRef.current
            ;(window as any).__pendingScene = () => pendingSceneRef.current
            ;(window as any).__triggerSceneChange = (elements: any[]) => {
              userHasInteractedRef.current = true
              onChange(elements, api.getAppState())
            }
          }
          sendScene()
          triggerAutoCenter()
        }}
        onLibraryChange={saveLibraryItems}
      >
        <BoardMainMenu canEdit={canEditMenu} onOpenFile={() => importInputRef.current?.click()} />
        <SlidesPanel
          key={`${boardId}:${canvasEpoch}`}
          onSharePresentation={onOpenShare}
          footerActions={
            <>
              {!isReadOnly && !presentationConfig && (history.source || !history.isLocal) && (
                <button
                  type="button"
                  className="sidebar-trigger board-panel-button"
                  data-testid="board-history-open"
                  aria-label="Board history"
                  onClick={() => history.setOpen(true)}
                  disabled={restorationBlocked || !history.source}
                  title={history.source ? 'Board history' : 'Board history requires a server update'}
                >
                  <History size={19} />
                </button>
              )}
            </>
          }
          session={sceneSession}
          containerRef={editorShellRef}
          apiRef={apiRef}
          boardId={boardId}
          projectId={boardMeta?.projectId || ''}
          identity={
            boardMeta?.projectOwnerId === 'local-user'
              ? 'local-user'
              : authUser?.uid || getFirebaseAuth()?.currentUser?.uid || 'local-user'
          }
          cloud={Boolean(
            isFirebaseConfigured && boardMeta?.projectOwnerId !== 'local-user' && (authUser || getFirebaseAuth()?.currentUser),
          )}
          canEdit={
            !isReadOnly && !isSpectator && !isTransitioningCollab && !isRefreshingAfterReconnect && !accessDenied && !restorationBlocked
          }
          onInteraction={markSlideInteraction}
          onStageChange={setIsSlideStageOpen}
        />
      </Excalidraw>
    </div>
  )
}
