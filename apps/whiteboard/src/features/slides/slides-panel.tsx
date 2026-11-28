import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MutableRefObject,
} from 'react'
import { createPortal, flushSync } from 'react-dom'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import type { ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types'
import type { createSceneSession } from '../scene/scene-session'
import { activeSlideAfterChange, getSlides } from './slide-model'
import { commitSlideCommand, duplicateSlide } from './slide-commands'
import { SlidePreview, SlidePreviewCacheContext } from './slide-preview'
import { createSlidePreviewCache } from './slide-preview-cache'
import { SlideNotes } from './slide-notes'
import { copySlideNotes } from './notes-store'
import { SpeakerView, useSpeakerWindow } from './speaker-view'
import { BoardSidebar } from '../sidebar/board-sidebar'
import { PresentControls, SlideActions, SlideshowStage } from './slides-panel-parts'
import type { ReactNode } from 'react'

export function SlidesPanel({
  session,
  containerRef,
  apiRef,
  boardId,
  projectId,
  identity,
  cloud,
  canEdit,
  onInteraction,
  onStageChange,
  onSharePresentation,
  footerActions,
}: {
  session: ReturnType<typeof createSceneSession>
  containerRef: MutableRefObject<HTMLElement | null>
  apiRef: MutableRefObject<ExcalidrawImperativeAPI | null>
  boardId: string
  projectId: string
  identity: string
  cloud: boolean
  canEdit: boolean
  onInteraction: () => void
  onStageChange: (open: boolean) => void
  onSharePresentation: () => void
  footerActions?: ReactNode
}) {
  const previewCache = useMemo(createSlidePreviewCache, [boardId, identity])
  useEffect(() => () => previewCache.clear(), [previewCache])
  const api = apiRef.current
  const scene = useSyncExternalStore(session.subscribe, session.getSnapshot)
  const slides = useMemo(() => getSlides(scene.elements), [scene.elements])
  const [open, setOpen] = useState(false),
    [activeId, setActiveId] = useState<string | null>(null)
  const [warmPreviews, setWarmPreviews] = useState(false)
  const [notes, setNotes] = useState(false),
    [stage, setStage] = useState(false),
    [presentationMenu, setPresentationMenu] = useState(false),
    [message, setMessage] = useState('')
  useEffect(() => {
    setWarmPreviews(false)
    if (!open || stage) return
    const timer = window.setTimeout(() => setWarmPreviews(true), 1000)
    return () => window.clearTimeout(timer)
  }, [open, stage])
  const speaker = useSpeakerWindow()
  const previous = useRef(slides),
    panelRef = useRef<HTMLElement>(null),
    scrollPosition = useRef(0),
    stageRef = useRef<HTMLDivElement>(null),
    enteredFullscreen = useRef(false),
    opener = useRef<HTMLElement | null>(null)
  const active = slides.find((slide) => slide.id === activeId) ?? slides[0]
  const position = active ? slides.indexOf(active) : -1
  useEffect(() => {
    const prior = previous.current
    setActiveId((id) => activeSlideAfterChange(prior, slides, id))
    previous.current = slides
  }, [slides])
  useEffect(() => {
    if (!slides.length || !canEdit) {
      setNotes(false)
      speaker.close()
    }
    if (!slides.length && stage) closeStage()
  }, [slides.length, canEdit, stage])
  useEffect(() => () => onStageChange(false), [onStageChange])
  function go(index: number, moveCamera = true, focusStage = true) {
    const slide = slides[index]
    if (!slide) return
    setActiveId(slide.id)
    if (!moveCamera && focusStage) stageRef.current?.focus()
    if (moveCamera && api) {
      onInteraction()
      const state = api.getAppState()
      const panel = panelRef.current?.getBoundingClientRect()
      // Fit in the canvas left of the native sidebar; the rail has its own layout space.
      const right = panel ? Math.max(0, state.offsetLeft + state.width - panel.left) : 0
      api.scrollToContent(slide, {
        fitToViewport: true,
        viewportZoomFactor: 0.8,
        canvasOffsets: { right },
        animate: true,
        duration: 250,
      })
    }
  }
  function closeStage() {
    speaker.close()
    enteredFullscreen.current = false
    if (document.fullscreenElement === stageRef.current) void document.exitFullscreen().catch(() => {})
    setStage(false)
    onStageChange(false)
    opener.current?.focus()
  }
  function openStage(presenter = false) {
    opener.current = containerRef.current?.querySelector<HTMLElement>('.slides-present') ?? null
    enteredFullscreen.current = false
    flushSync(() => {
      setPresentationMenu(false)
      setMessage('')
      setStage(true)
      onStageChange(true)
    })
    stageRef.current?.focus()
    if (presenter) {
      const source = containerRef.current?.querySelector<HTMLElement>('.excalidraw')
      if (!source || !speaker.open(source)) {
        closeStage()
        setMessage('Allow popups to open presenter view, then try again.')
      }
    } else {
      const fullscreenRequest = stageRef.current?.requestFullscreen?.() ?? Promise.reject(new Error('Unavailable'))
      void fullscreenRequest
        .then(() => {
          if (stageRef.current) enteredFullscreen.current = true
        })
        .catch(() => setMessage('Fullscreen unavailable · showing a windowed presentation'))
    }
  }
  useEffect(() => {
    if (!stage) return
    const fullscreenChange = () => {
      if (stageRef.current && document.fullscreenElement === stageRef.current) enteredFullscreen.current = true
      else if (enteredFullscreen.current) closeStage()
    }
    document.addEventListener('fullscreenchange', fullscreenChange)
    return () => document.removeEventListener('fullscreenchange', fullscreenChange)
  }, [stage])

  async function duplicate() {
    if (!api || !active || !canEdit) return
    onInteraction()
    const copiedId = duplicateSlide(api, active.id)
    if (!copiedId) return
    try {
      await copySlideNotes({ identity, boardId, projectId, cloud }, active.id, copiedId)
    } catch {
      setMessage('Slide copied · speaker notes could not sync. Reopen its notes to retry.')
    } finally {
      setActiveId(copiedId)
    }
  }

  const container = containerRef.current?.querySelector<HTMLElement>('.excalidraw')
  // Excalidraw closes an undocked sidebar on any pointerdown outside it, and drawing a slide
  // happens on the canvas: the panel closed under the slide just drawn. While the Slides tab is
  // open, pointerdowns that draw with the frame tool or pick the Slide tool count as inside
  // (`data-prevent-outside-click`, honoured by Excalidraw's outside-click check for this event only).
  useEffect(() => {
    if (!open || !container) return
    const keepOpen = (event: Event) => {
      const target = event.target instanceof Element ? event.target : null
      if (!target || !container.contains(target)) return
      const drawingFrame =
        apiRef.current?.getAppState().activeTool.type === 'frame' && target.closest('.excalidraw__canvas')
      const pickingSlideTool = target.closest('.App-toolbar__extra-tools-trigger, [data-testid="toolbar-slide"]')
      if (!drawingFrame && !pickingSlideTool) return
      container.dataset.preventOutsideClick = ''
      window.setTimeout(() => delete container.dataset.preventOutsideClick)
    }
    window.addEventListener('pointerdown', keepOpen, true)
    window.addEventListener('touchstart', keepOpen, true)
    return () => {
      window.removeEventListener('pointerdown', keepOpen, true)
      window.removeEventListener('touchstart', keepOpen, true)
      delete container.dataset.preventOutsideClick
    }
  }, [open, container, apiRef])
  if (!container) return null
  const command = (change: { type: 'move'; offset: -1 | 1 } | { type: 'remove' }) => {
    onInteraction()
    if (api && active) commitSlideCommand(api, { ...change, id: active.id })
  }

  return (
    <SlidePreviewCacheContext.Provider value={previewCache}>
      <BoardSidebar
        api={api}
        containerRef={containerRef}
        slideCount={slides.length}
        theme={scene.theme}
        footerActions={footerActions}
        onSlidesVisibilityChange={setOpen}
        slidesHeader={
          slides.length ? (
            <PresentControls
              container={container}
              canEdit={canEdit}
              menuOpen={presentationMenu}
              onMenuOpenChange={setPresentationMenu}
              onPresent={openStage}
              stageRef={stageRef}
              onShare={onSharePresentation}
            />
          ) : null
        }
      >
        <SlidesTab panelRef={panelRef} scrollPosition={scrollPosition}>
          {!slides.length ? (
            <div className="slides-empty">
              <h2>Slides</h2>
              <p>Turn any part of your board into a presentation.</p>
              <button
                className="slides-create"
                disabled={!canEdit}
                onClick={() => {
                  onInteraction()
                  const tool = { type: 'frame', frameVariant: 'slide' } as const
                  api?.setActiveTool(tool)
                  container.querySelector<HTMLElement>('.excalidraw-container')?.focus()
                }}
              >
                Create slide
              </button>
            </div>
          ) : (
            <>
              <div
                className="slide-navigation"
                role="toolbar"
                aria-label="Slide navigation"
                onKeyDown={(event) => {
                  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                    event.preventDefault()
                    event.stopPropagation()
                    go(position + (event.key === 'ArrowLeft' ? -1 : 1))
                  }
                }}
              >
                <button aria-label="Previous slide" disabled={position <= 0} onClick={() => go(position - 1)}>
                  <ChevronLeft size={18} />
                </button>
                <span>
                  {position + 1} / {slides.length}
                </span>
                <button
                  aria-label="Next slide"
                  disabled={position >= slides.length - 1}
                  onClick={() => go(position + 1)}
                >
                  <ChevronRight size={18} />
                </button>
              </div>
              <div className="slides-list">
                {slides.map((slide, index) => (
                  <button
                    key={slide.id}
                    className={`slide-card ${slide.id === active?.id ? 'selected' : ''}`}
                    onClick={() => go(index)}
                    aria-label={`Go to slide ${index + 1}`}
                    aria-current={slide.id === active?.id ? 'true' : undefined}
                  >
                    <SlidePreview slide={slide} scene={scene} preload={warmPreviews && !stage} />
                    <span>Slide {index + 1}</span>
                  </button>
                ))}
              </div>
              {active && canEdit && (
                <div className="slide-properties">
                  <SlideActions
                    position={position}
                    count={slides.length}
                    notes={notes}
                    onMove={(offset) => command({ type: 'move', offset })}
                    onDuplicate={() => void duplicate()}
                    onRemove={() => command({ type: 'remove' })}
                    onToggleNotes={() => setNotes(!notes)}
                  />
                  {notes && !stage && (
                    <SlideNotes
                      key={`${identity}:${active.id}`}
                      boardId={boardId}
                      projectId={projectId}
                      slideId={active.id}
                      identity={identity}
                      cloud={cloud}
                    />
                  )}
                </div>
              )}
            </>
          )}
          {message && (
            <p role="status" className="slides-message">
              {message}
            </p>
          )}
        </SlidesTab>
      </BoardSidebar>
      {createPortal(
        <>
          {stage && active && canEdit && speaker.host && (
            <SpeakerView
              host={speaker.host}
              slides={slides}
              active={active}
              scene={scene}
              onGo={(index) => go(index, false, false)}
              onEnd={closeStage}
              boardId={boardId}
              projectId={projectId}
              identity={identity}
              cloud={cloud}
            />
          )}
          {stage && active && (
            <SlideshowStage
              stageRef={stageRef}
              active={active}
              position={position}
              count={slides.length}
              scene={scene}
              message={message}
              onGo={(index) => go(index, false)}
              onClose={closeStage}
            />
          )}
        </>,
        container,
      )}
    </SlidePreviewCacheContext.Provider>
  )
}

function SlidesTab({
  children,
  panelRef,
  scrollPosition,
}: {
  children: ReactNode
  panelRef: MutableRefObject<HTMLElement | null>
  scrollPosition: MutableRefObject<number>
}) {
  useLayoutEffect(() => {
    const list = panelRef.current?.querySelector<HTMLElement>('.slides-list')
    if (!list) return
    const previous = scrollPosition.current
    list.scrollTop = previous
    const restore = requestAnimationFrame(() => {
      list.scrollTop = previous
    })
    return () => cancelAnimationFrame(restore)
  }, [panelRef, scrollPosition])
  return (
    <aside
      ref={panelRef}
      id="slides-panel"
      className="slides-panel"
      aria-label="Slides"
      onScrollCapture={(event) => {
        const target = event.target as HTMLElement
        if (target.classList.contains('slides-list')) scrollPosition.current = target.scrollTop
      }}
    >
      {children}
    </aside>
  )
}
