// Pieces of the Slides sidebar (slides-panel.tsx): presentation controls, per-slide actions and
// the slideshow stage.
import type { KeyboardEvent, ReactNode, RefObject } from 'react'
import { ArrowDown, ArrowUp, ChevronDown, Copy, PanelRightClose, Presentation, Share2, Trash2 } from 'lucide-react'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import type { SceneSnapshot } from '../scene/scene-session'
import type { Slide } from './slide-model'
import { SlidePreview } from './slide-preview'
import { navigationTarget } from './presentation-model'

/** Slideshow button, its options menu (Presenter view for editors) and Share. */
export function PresentControls({
  container,
  canEdit,
  menuOpen,
  onMenuOpenChange,
  onPresent,
  stageRef,
  onShare,
}: {
  container: HTMLElement
  canEdit: boolean
  menuOpen: boolean
  onMenuOpenChange: (open: boolean) => void
  onPresent: (presenter?: boolean) => void
  stageRef: RefObject<HTMLDivElement>
  onShare: () => void
}) {
  return (
    <>
      <div className="slides-present-split">
        <button
          className="slides-present sidebar-trigger"
          aria-label="Present slides"
          title="Start fullscreen slideshow"
          onClick={() => onPresent()}
        >
          Slideshow
        </button>
        <DropdownMenu.Root open={menuOpen} onOpenChange={onMenuOpenChange}>
          <DropdownMenu.Trigger asChild>
            <button className="slides-present-options sidebar-trigger" aria-label="Presentation options">
              <ChevronDown size={14} />
            </button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal container={container}>
            <DropdownMenu.Content
              className="slides-presentation-menu"
              data-prevent-outside-click
              align="end"
              sideOffset={6}
              onCloseAutoFocus={(event) => {
                if (stageRef.current) event.preventDefault()
              }}
            >
              <DropdownMenu.Item onSelect={() => onPresent()}>
                <Presentation size={17} /> Slideshow
              </DropdownMenu.Item>
              {canEdit && (
                <DropdownMenu.Item onSelect={() => onPresent(true)}>
                  <PanelRightClose size={17} /> Presenter view
                </DropdownMenu.Item>
              )}
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      </div>
      {canEdit && (
        <button
          className="sidebar-trigger slides-share-presentation"
          aria-label="Share board"
          title="Share board"
          onClick={onShare}
        >
          <Share2 size={18} />
        </button>
      )}
    </>
  )
}

/** Reorder, duplicate and remove the active slide, and toggle its notes. */
export function SlideActions({
  position,
  count,
  notes,
  onMove,
  onDuplicate,
  onRemove,
  onToggleNotes,
}: {
  position: number
  count: number
  notes: boolean
  onMove: (offset: -1 | 1) => void
  onDuplicate: () => void
  onRemove: () => void
  onToggleNotes: () => void
}) {
  return (
    <div className="slide-actions">
      <button aria-label="Move slide earlier" disabled={position === 0} onClick={() => onMove(-1)}>
        <ArrowUp size={16} />
      </button>
      <button aria-label="Move slide later" disabled={position === count - 1} onClick={() => onMove(1)}>
        <ArrowDown size={16} />
      </button>
      <button aria-label="Duplicate slide" onClick={onDuplicate}>
        <Copy size={16} />
      </button>
      <button aria-label="Remove slide boundary, keep drawings" onClick={onRemove}>
        <Trash2 size={16} />
      </button>
      <button onClick={onToggleNotes} aria-expanded={notes}>
        Notes
      </button>
    </div>
  )
}

/** The in-page slideshow: the active slide, keyboard navigation and a status line. */
export function SlideshowStage({
  stageRef,
  active,
  position,
  count,
  scene,
  message,
  onGo,
  onClose,
}: {
  stageRef: RefObject<HTMLDivElement>
  active: Slide
  position: number
  count: number
  scene: SceneSnapshot
  message: ReactNode
  onGo: (index: number) => void
  onClose: () => void
}) {
  const keyDown = (event: KeyboardEvent) => {
    event.stopPropagation()
    if (event.key === 'Escape') {
      event.preventDefault()
      onClose()
      return
    }
    if (event.key === 'Tab') {
      event.preventDefault()
      return
    }
    const next = navigationTarget(event.key, position, count)
    if (next === null) return
    event.preventDefault()
    onGo(next)
  }
  return (
    <div
      ref={stageRef}
      className="fullscreen-slides"
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label="Slideshow"
      data-slide-number={position + 1}
      onKeyDown={keyDown}
    >
      <div className="presentation-body">
        <div className="fullscreen-slide-content">
          <SlidePreview key={active.id} slide={active} scene={scene} large />
        </div>
      </div>
      {message && (
        <p role="status" className="presentation-message">
          {message}
        </p>
      )}
    </div>
  )
}
