import { usePresentationDataBridge } from '../features/mcp-bridge/presentation-data-bridge'
import { useAppChrome } from '../lib/app-chrome-context'
import { getFirebaseAuth } from '../lib/firebase'
import { ensureAuthenticatedUser } from '../features/collaboration/anonymous-user'
import { useEffect, useLayoutEffect, useState, useRef } from 'react'
import { createPortal, flushSync } from 'react-dom'
import { useSpeakerWindow } from '../features/slides/speaker-view'
import { useParams } from '@tanstack/react-router'
import { ChevronDown, Maximize, Presentation, PanelRightClose } from 'lucide-react'
import { sharingService, type BoardShareConfig } from '../features/sharing/sharing-service'
import { useAuth } from '../lib/auth-context'
import { getSlides } from '../features/slides/slide-model'
import { renderSlide, slideRenderKey } from '../features/slides/slide-renderer'
import { callNote } from '../features/slides/notes-store'
import {
  formatClock,
  navigationTarget,
  presentationRole,
  presentationScene,
  presentationTheme,
  renderOrder,
} from '../features/slides/presentation-model'
import {
  SharedPresenterView,
  SlideshowControls,
  SlideStage,
  type DisplayedPage,
  type RenderedPage,
} from '../features/slides/shared-presenter-view'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import { useTheme } from '../lib/theme-context'

type PresentationManifest = { title: string; count: number }

export function PresentationPage() {
  const { boardId } = useParams({ from: '/presentations/$boardId' })
  return <PresentationView boardId={boardId} />
}

export function PresentationView({ boardId, config: providedConfig }: { boardId: string; config?: BoardShareConfig }) {
  const { user } = useAuth()
  const { setPresentationActive } = useAppChrome()
  useLayoutEffect(() => {
    setPresentationActive(true)
    return () => setPresentationActive(false)
  }, [setPresentationActive])
  const { resolvedTheme: appTheme } = useTheme()
  const [presenterMode, setPresenterMode] = useState(false)
  const [manifest, setManifest] = useState<PresentationManifest | null>(null)
  const [index, setIndex] = useState(0)
  const [displayed, setDisplayed] = useState<DisplayedPage | null>(null)
  const [pages, setPages] = useState<Record<number, RenderedPage>>({})
  const cache = useRef(new Map<string, Promise<Blob>>())
  const [config, setConfig] = useState<BoardShareConfig | undefined>(providedConfig)
  const [notes, setNotes] = useState<Record<string, string>>({})
  const [notesRevision, setNotesRevision] = useState(0)
  useEffect(() => {
    const updated = (event: Event) => {
      if ((event as CustomEvent).detail?.boardId === boardId) setNotesRevision((value) => value + 1)
    }
    window.addEventListener('slide-notes-updated', updated)
    return () => window.removeEventListener('slide-notes-updated', updated)
  }, [boardId])
  const urls = useRef(new Set<string>())
  const [error, setError] = useState('')
  const speaker = useSpeakerWindow()
  const [started, setStarted] = useState(false)
  const [fullscreenError, setFullscreenError] = useState('')
  const [fullscreen, setFullscreen] = useState(false)
  const [notesSize, setNotesSize] = useState(20)
  const [seconds, setSeconds] = useState(0)
  const [paused, setPaused] = useState(false)
  const stage = useRef<HTMLDivElement>(null)
  useEffect(() => {
    setDisplayed(null)
    setPages({})
    setNotes({})
    setIndex(0)
    setStarted(false)
    speaker.close()
  }, [boardId])
  useEffect(() => {
    if (providedConfig) {
      setConfig(providedConfig)
      setError('')
      return
    }
    setConfig(undefined)
    setError('')
    return sharingService.subscribeToSharedBoard(boardId, setConfig, () => {
      speaker.close()
      setStarted(false)
      setPages({})
      setConfig(undefined)
      setDisplayed(null)
      setNotes({})
      setError('This presentation is unavailable or access has been removed.')
    })
  }, [boardId, providedConfig, user?.uid])
  const scene = presentationScene(config, appTheme)
  const resolvedTheme = presentationTheme(scene, appTheme)
  usePresentationDataBridge(
    config && scene
      ? {
          boardId,
          projectId: config.projectId ?? '',
          identity: user?.uid ?? 'local-user',
          role: presentationRole(config, user?.uid),
          local: false,
          scene,
          config,
        }
      : null,
  )
  const slides = scene ? getSlides(scene.elements) : []
  useEffect(() => {
    setManifest(config ? { title: config.boardName, count: slides.length } : null)
    if (config && !slides.length) setError('This board has no slides yet.')
    setIndex((value) => Math.min(value, Math.max(0, slides.length - 1)))
  }, [config])
  useEffect(() => {
    return () => {
      for (const url of urls.current) URL.revokeObjectURL(url)
      urls.current.clear()
      cache.current.clear()
    }
  }, [boardId])
  useEffect(() => {
    const visible = new Set([
      ...Object.values(pages).map((page) => page.image),
      ...(displayed ? [displayed.page.image] : []),
    ])
    for (const url of urls.current)
      if (!visible.has(url)) {
        URL.revokeObjectURL(url)
        urls.current.delete(url)
      }
  }, [pages, displayed])
  useEffect(() => {
    if (!scene || !slides.length) return
    let current = true
    const activeIndex = Math.min(index, slides.length - 1)
    const indices = renderOrder(activeIndex, slides.length)
    const keep = new Set(indices.map((i) => slideRenderKey(slides[i], scene)))
    for (const key of cache.current.keys()) if (!keep.has(key)) cache.current.delete(key)
    const cachedRender = (i: number, key: string) => {
      if (!cache.current.has(key)) cache.current.set(key, renderSlide(slides[i], scene, 1920))
      return cache.current.get(key)!
    }
    const show = (i: number, blob: Blob, key: string) => {
      const page = { image: URL.createObjectURL(blob), key }
      urls.current.add(page.image)
      setPages((previous) => ({
        ...Object.fromEntries(Object.entries(previous).filter(([n]) => indices.includes(Number(n)))),
        [i]: page,
      }))
      if (i === activeIndex) {
        setDisplayed({ index: i, page })
        setError('')
      }
    }
    void (async () => {
      for (const i of indices) {
        if (!current) return
        const key = slideRenderKey(slides[i], scene)
        try {
          const blob = await cachedRender(i, key)
          if (!current) return
          show(i, blob, key)
        } catch {
          cache.current.delete(key)
          if (current && i === activeIndex) setError('This slide could not be rendered.')
        }
      }
    })()
    return () => {
      current = false
    }
  }, [config, index, appTheme])
  const slideId = slides[index]?.id
  useEffect(() => {
    if (!started || !presenterMode || !slideId || !config?.projectId) return
    let current = true
    const auth = getFirebaseAuth()
    const read = async () => {
      if (auth && !auth.currentUser) await ensureAuthenticatedUser(auth)
      return callNote('read', boardId, config.projectId!, slideId)
    }
    read()
      .then((note) => {
        if (current) setNotes((previous) => ({ ...previous, [slideId]: note.text }))
      })
      .catch(() => {
        if (current) setNotes((previous) => ({ ...previous, [slideId]: '' }))
      })
    return () => {
      current = false
    }
  }, [
    started,
    presenterMode,
    notesRevision,
    slideId,
    boardId,
    config?.accessRevision,
    config?.projectPolicy?.accessRevision,
    user?.uid,
  ])
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if ((event.target as HTMLElement).closest('textarea, input, button')) return
      const next = navigationTarget(event.key, index, manifest?.count ?? 1)
      if (next !== null) {
        event.preventDefault()
        setIndex(Math.max(0, Math.min((manifest?.count ?? 1) - 1, next)))
      }
    }
    window.addEventListener('keydown', key)
    speaker.host?.window.document.addEventListener('keydown', key)
    return () => {
      window.removeEventListener('keydown', key)
      speaker.host?.window.document.removeEventListener('keydown', key)
    }
  }, [manifest, index, speaker.host])
  useEffect(() => {
    if (paused || !started) return
    const clockStarted = Date.now()
    // Elapsed timestamps keep the timer correct when the tab is in the background.
    let previous = clockStarted
    const clock = window.setInterval(() => {
      const now = Date.now()
      setSeconds((value) => value + (now - previous) / 1000)
      previous = now
    }, 500)
    return () => window.clearInterval(clock)
  }, [paused, started])
  useEffect(() => {
    const changed = () => setFullscreen(document.fullscreenElement === stage.current)
    document.addEventListener('fullscreenchange', changed)
    return () => document.removeEventListener('fullscreenchange', changed)
  }, [])
  useEffect(() => {
    if (speaker.host) speaker.host.window.document.documentElement.dataset.theme = resolvedTheme
    if (started && presenterMode && !speaker.host) {
      setStarted(false)
      if (document.fullscreenElement === stage.current) void document.exitFullscreen().catch(() => {})
    }
  }, [speaker.host, resolvedTheme, started, presenterMode])
  const end = () => {
    speaker.close()
    setStarted(false)
    setFullscreenError('')
    if (document.fullscreenElement === stage.current) void document.exitFullscreen().catch(() => {})
  }
  const go = (next: number) => {
    setIndex(next)
  }
  const enterFullscreen = () => {
    setFullscreenError('')
    void stage.current
      ?.requestFullscreen?.()
      .catch(() => setFullscreenError('Click Fullscreen to expand the slide window.'))
  }
  const start = (withPresenter: boolean) => {
    if (!stage.current) return
    let opened = false
    flushSync(() => {
      opened = !withPresenter || speaker.open(stage.current!)
      if (opened) {
        setPresenterMode(withPresenter)
        setStarted(true)
        setSeconds(0)
        setPaused(false)
      }
    })
    if (opened) enterFullscreen()
    else setFullscreenError('Allow popups to open speaker notes, then try again.')
  }
  const count = manifest?.count
  const presenter = (
    <SharedPresenterView
      theme={resolvedTheme}
      error={error}
      displayed={displayed}
      pages={pages}
      navigation={{ index, count, go }}
      timer={{
        time: formatClock(seconds),
        paused,
        onTogglePause: () => setPaused((value) => !value),
        onReset: () => setSeconds(0),
      }}
      notes={notes[slideId ?? ''] ?? ''}
      notesSize={notesSize}
      setNotesSize={setNotesSize}
      onEnd={end}
    />
  )
  return (
    <div
      ref={stage}
      tabIndex={-1}
      className={`excalidraw shared-presentation-host${resolvedTheme === 'dark' ? ' theme--dark' : ''}`}
      aria-label="Shared presentation"
    >
      {started ? (
        <div className="fullscreen-slides shared-presentation">
          <div className="fullscreen-slide-content">
            <SlideStage error={error} displayed={displayed} />
          </div>
          {!presenterMode && <SlideshowControls index={index} count={count} go={go} onEnd={end} />}
          {!fullscreen && (
            <button className="shared-fullscreen-button" aria-label="Fullscreen presentation" onClick={enterFullscreen}>
              <Maximize size={18} /> Fullscreen
            </button>
          )}
        </div>
      ) : (
        <div className="shared-presentation-landing">
          <Presentation size={40} />
          <h1>{manifest?.title ?? 'Presentation'}</h1>
          <p>Present your slides, or open Presenter View for speaker notes and controls.</p>
          <div className="shared-presentation-start">
            <button
              className="shared-slideshow-start"
              disabled={!displayed || Boolean(error)}
              onClick={() => start(false)}
            >
              <Presentation size={18} /> Slideshow
            </button>
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <button aria-label="Presentation options" disabled={!displayed || Boolean(error)}>
                  <ChevronDown size={16} />
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal container={stage.current}>
                <DropdownMenu.Content
                  className="slides-presentation-menu"
                  align="end"
                  sideOffset={6}
                  onCloseAutoFocus={(event) => event.preventDefault()}
                >
                  <DropdownMenu.Item onSelect={() => start(false)}>
                    <Presentation size={17} /> Slideshow
                  </DropdownMenu.Item>
                  <DropdownMenu.Item onSelect={() => start(true)}>
                    <PanelRightClose size={17} /> Presenter View
                  </DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          </div>
          {(error || fullscreenError) && <p role="alert">{error || fullscreenError}</p>}
        </div>
      )}
      {speaker.host && createPortal(presenter, speaker.host.root)}
    </div>
  )
}
