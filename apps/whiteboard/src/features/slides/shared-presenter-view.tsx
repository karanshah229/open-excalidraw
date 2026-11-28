// Views of the shared presentation route (routes/presentation.tsx): the slide stage, the
// slideshow controls and the Presenter View rendered into the speaker window.
import type { Dispatch, SetStateAction } from 'react'
import { AArrowDown, AArrowUp, ChevronLeft, ChevronRight, Pause, Play, RotateCcw, X } from 'lucide-react'

export type RenderedPage = { image: string; key: string }
export type DisplayedPage = { index: number; page: RenderedPage }

export function SlideStage({ error, displayed }: { error: string; displayed: DisplayedPage | null }) {
  if (error) return <p role="alert">{error}</p>
  if (displayed) return <img src={displayed.page.image} alt={`Slide ${displayed.index + 1}`} />
  return <p>Loading presentation…</p>
}

type Navigation = { index: number; count: number | undefined; go: (index: number) => void }

function SlideCounter({ index, count }: Pick<Navigation, 'index' | 'count'>) {
  return (
    <span>
      {index + 1} / {count ?? '–'}
    </span>
  )
}

/** On-slide controls of a slideshow without Presenter View. */
export function SlideshowControls({ index, count, go, onEnd }: Navigation & { onEnd: () => void }) {
  return (
    <nav aria-label="Presentation controls">
      <button aria-label="Previous slide" disabled={!index} onClick={() => go(index - 1)}>
        <ChevronLeft size={18} />
      </button>
      <SlideCounter index={index} count={count} />
      <button
        aria-label="Next slide"
        disabled={count === undefined || index >= count - 1}
        onClick={() => go(index + 1)}
      >
        <ChevronRight size={18} />
      </button>
      <button aria-label="End presentation" onClick={onEnd}>
        <X size={18} />
      </button>
    </nav>
  )
}

type Timer = { time: string; paused: boolean; onTogglePause: () => void; onReset: () => void }

function PresenterClock({ time, paused, onTogglePause, onReset }: Timer) {
  return (
    <div className="speaker-view-clock">
      <output aria-label="Presentation timer">{time}</output>
      <button aria-label={paused ? 'Resume timer' : 'Pause timer'} onClick={onTogglePause}>
        {paused ? <Play size={16} /> : <Pause size={16} />}
      </button>
      <button aria-label="Reset timer" onClick={onReset}>
        <RotateCcw size={16} />
      </button>
    </div>
  )
}

function PresenterNotes({
  text,
  size,
  setSize,
}: {
  text: string
  size: number
  setSize: Dispatch<SetStateAction<number>>
}) {
  return (
    <aside className="presenter-notes" aria-label="Presenter speaker notes" style={{ fontSize: size }}>
      <div className="slide-notes">
        <label htmlFor="shared-presenter-notes">Speaker notes</label>
        <textarea id="shared-presenter-notes" readOnly value={text} placeholder="No speaker notes for this slide." />
      </div>
      <footer className="speaker-notes-footer">
        <span>Speaker notes · View only</span>
        <button
          aria-label="Decrease notes text size"
          disabled={size <= 14}
          onClick={() => setSize((value) => value - 2)}
        >
          <AArrowDown size={18} />
        </button>
        <button
          aria-label="Increase notes text size"
          disabled={size >= 36}
          onClick={() => setSize((value) => value + 2)}
        >
          <AArrowUp size={18} />
        </button>
      </footer>
    </aside>
  )
}

/** Presenter View of a shared presentation, portalled into the speaker window. */
export function SharedPresenterView({
  theme,
  error,
  displayed,
  pages,
  navigation,
  timer,
  notes,
  notesSize,
  setNotesSize,
  onEnd,
}: {
  theme: 'light' | 'dark'
  error: string
  displayed: DisplayedPage | null
  pages: Record<number, RenderedPage>
  navigation: Navigation
  timer: Timer
  notes: string
  notesSize: number
  setNotesSize: Dispatch<SetStateAction<number>>
  onEnd: () => void
}) {
  const { index, count, go } = navigation
  return (
    <div
      className={`excalidraw speaker-view shared-presenter${theme === 'dark' ? ' theme--dark' : ''}`}
      aria-label="Shared presentation"
    >
      <section className="speaker-view-layout">
        <div className="speaker-view-body">
          <div className="speaker-view-preview">
            <SlideStage error={error} displayed={displayed} />
          </div>
          <div className="speaker-view-controls">
            <button aria-label="End presentation" onClick={onEnd}>
              <X size={18} /> End
            </button>
            <nav aria-label="Presentation controls">
              <button aria-label="Previous slide" disabled={!index} onClick={() => go(index - 1)}>
                <ChevronLeft size={18} />
              </button>
              <SlideCounter index={index} count={count} />
              <button
                aria-label="Next slide"
                disabled={count === undefined || index === count - 1}
                onClick={() => go(index + 1)}
              >
                <ChevronRight size={18} />
              </button>
            </nav>
            <PresenterClock {...timer} />
          </div>
          <div className="speaker-filmstrip" aria-label="Slides">
            {Array.from({ length: count ?? 0 }, (_, i) => (
              <button
                key={i}
                aria-label={`Go to slide ${i + 1}`}
                aria-current={i === index ? 'true' : undefined}
                onClick={() => go(i)}
              >
                <span>{i + 1}</span>
                {pages[i] && <img src={pages[i].image} alt={`Slide ${i + 1} thumbnail`} />}
              </button>
            ))}
          </div>
          <PresenterNotes text={notes} size={notesSize} setSize={setNotesSize} />
        </div>
      </section>
    </div>
  )
}
