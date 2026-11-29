/**
 * The canvas area: drop-capture import, hidden file input, import error, the
 * Excalidraw mount with all its props, the main menu and the Slides panel.
 */
import { memo, useMemo, useRef, useState, type MutableRefObject, type RefObject } from 'react'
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
import { createLazyLibrary } from '../library'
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

/**
 * Re-render the canvas (and with it the whole Excalidraw tree) only when something it shows
 * changes. Callbacks are read through a ref, and the dialog flags only matter when Excalidraw
 * mounts (`autoFocus`), so opening or closing Share / History, or a save-status change, does not
 * re-render a board of hundreds of shapes on the keystroke that closes the dialog.
 */
function canvasPropsEqual(a: BoardCanvasProps, b: BoardCanvasProps) {
  const [pa, pb] = [a.persistence, b.persistence]
  return (
    a.boardId === b.boardId &&
    a.initialData === b.initialData &&
    // useEditorRefs() builds a new holder each render; the refs inside are stable.
    a.refs.apiRef === b.refs.apiRef &&
    a.refs.userHasInteractedRef === b.refs.userHasInteractedRef &&
    a.refs.hasAutoZoomedRef === b.refs.hasAutoZoomedRef &&
    a.resolvedTheme === b.resolvedTheme &&
    a.authUser === b.authUser &&
    a.sceneSession === b.sceneSession &&
    a.editorShellRef === b.editorShellRef &&
    a.importInputRef === b.importInputRef &&
    a.importError === b.importError &&
    pa.load.canvasEpoch === pb.load.canvasEpoch &&
    pa.load.boardMeta === pb.load.boardMeta &&
    pa.load.accessDenied === pb.load.accessDenied &&
    pa.load.presentationConfig === pb.load.presentationConfig &&
    pa.status.isReadOnly === pb.status.isReadOnly &&
    pa.status.isSharedBoard === pb.status.isSharedBoard &&
    pa.status.hasUnsavedChangesRef === pb.status.hasUnsavedChangesRef &&
    pa.room.isSpectator === pb.room.isSpectator &&
    pa.room.isRefreshingAfterReconnect === pb.room.isRefreshingAfterReconnect &&
    pa.history.restorationBlocked === pb.history.restorationBlocked &&
    pa.history.source === pb.history.source &&
    pa.history.isLocal === pb.history.isLocal &&
    pa.history.setOpen === pb.history.setOpen
  )
}

/** Stable callbacks that always call the latest props. */
function useLatestCallbacks(props: BoardCanvasProps) {
  const latest = useRef(props)
  latest.current = props
  return useMemo(
    () => ({
      onChange: (...args: Parameters<BoardPersistence['edits']['onChange']>) =>
        latest.current.persistence.edits.onChange(...args),
      onPointerUpdate: (...args: Parameters<BoardPersistence['room']['onPointerUpdate']>) =>
        latest.current.persistence.room.onPointerUpdate(...args),
      hasPendingSave: () => latest.current.persistence.status.hasPendingSave(),
      importSceneFile: (file: File) => latest.current.importSceneFile(file),
      triggerAutoCenter: () => latest.current.triggerAutoCenter(),
      markSlideInteraction: () => latest.current.markSlideInteraction(),
      sendScene: () => latest.current.sendScene(),
      onOpenShare: () => latest.current.onOpenShare(),
    }),
    [],
  )
}

type BoardMeta = BoardPersistence['load']['boardMeta']
const isLocalBoard = (boardMeta: BoardMeta) => boardMeta?.projectOwnerId === 'local-user'
const slidesIdentity = (boardMeta: BoardMeta, authUser: BoardCanvasProps['authUser']) =>
  isLocalBoard(boardMeta) ? 'local-user' : authUser?.uid || getFirebaseAuth()?.currentUser?.uid || 'local-user'
const slidesInCloud = (boardMeta: BoardMeta, authUser: BoardCanvasProps['authUser']) =>
  Boolean(isFirebaseConfigured && !isLocalBoard(boardMeta) && (authUser || getFirebaseAuth()?.currentUser))

/** Opens board history (shown once the board has cloud history or a history source). */
function HistoryButton({ history }: { history: BoardPersistence['history'] }) {
  if (!history.source && history.isLocal) return null
  return (
    <button
      type="button"
      className="sidebar-trigger board-panel-button"
      data-testid="board-history-open"
      aria-label="Board history"
      onClick={() => history.setOpen(true)}
      disabled={history.restorationBlocked || !history.source}
      title={history.source ? 'Board history' : 'Board history requires a server update'}
    >
      <History size={19} />
    </button>
  )
}

export const BoardCanvas = memo(function BoardCanvas(props: BoardCanvasProps) {
  const { boardId, initialData, refs, persistence, resolvedTheme, authUser, sceneSession, editorShellRef } = props
  const { importInputRef, importError, isShareModalOpen } = props
  const { importSceneFile, triggerAutoCenter, markSlideInteraction, sendScene, onOpenShare, onChange, ...callbacks } =
    useLatestCallbacks(props)
  const { onPointerUpdate, hasPendingSave } = callbacks
  const { apiRef, userHasInteractedRef, hasAutoZoomedRef } = refs
  const { canvasEpoch, boardMeta, accessDenied, presentationConfig } = persistence.load
  const { isReadOnly, isSharedBoard, hasUnsavedChangesRef } = persistence.status
  const { isSpectator, isRefreshingAfterReconnect } = persistence.room
  const history = persistence.history
  const restorationBlocked = history.restorationBlocked
  const [isSlideStageOpen, setIsSlideStageOpen] = useState(false)
  // One per Excalidraw mount (same key as <Excalidraw>).
  const library = useMemo(createLazyLibrary, [boardId, canvasEpoch])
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
            if (!api || isReadOnly || isSpectator || accessDenied) return false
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
            const source = getSlides(previous).find(
              (slide) => slideMetadata(slide)!.orderKey === slideMetadata(copy)!.orderKey,
            )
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
        viewModeEnabled={isReadOnly || isSpectator || isRefreshingAfterReconnect || restorationBlocked}
        detectScroll
        // Read by Excalidraw when it mounts (a new board or canvas epoch re-renders this component).
        autoFocus={!isShareModalOpen && !history.open && !restorationBlocked}
        // Excalidraw binds its document key listener on mount and on view-mode changes only (the
        // restoration lock is part of view mode); the dialogs trap focus and stop their own keys.
        handleKeyboardGlobally={!isSlideStageOpen && !restorationBlocked}
        objectsSnapModeEnabled
        aiEnabled={false}
        validateEmbeddable={validateEmbeddable}
        UIOptions={{
          tools: { image: true },
          canvasActions: {
            changeViewBackgroundColor: !isReadOnly && !isSpectator && !isRefreshingAfterReconnect,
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
          library.attach(api)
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
            ;(window as any).__pendingScene = () => (hasPendingSave() ? { pending: true } : null)
            ;(window as any).__triggerSceneChange = (elements: any[]) => {
              userHasInteractedRef.current = true
              onChange(elements, api.getAppState())
            }
          }
          sendScene()
          triggerAutoCenter()
        }}
        onLibraryChange={library.onLibraryChange}
      >
        <BoardMainMenu canEdit={canEditMenu} onOpenFile={() => importInputRef.current?.click()} />
        <SlidesPanel
          key={`${boardId}:${canvasEpoch}`}
          onSharePresentation={onOpenShare}
          footerActions={!isReadOnly && !presentationConfig ? <HistoryButton history={history} /> : null}
          session={sceneSession}
          containerRef={editorShellRef}
          apiRef={apiRef}
          boardId={boardId}
          projectId={boardMeta?.projectId || ''}
          identity={slidesIdentity(boardMeta, authUser)}
          cloud={slidesInCloud(boardMeta, authUser)}
          canEdit={!isReadOnly && !isSpectator && !isRefreshingAfterReconnect && !accessDenied && !restorationBlocked}
          onInteraction={markSlideInteraction}
          onStageChange={setIsSlideStageOpen}
        />
      </Excalidraw>
    </div>
  )
}, canvasPropsEqual)
