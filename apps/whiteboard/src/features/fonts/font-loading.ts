import { loadCustomFonts } from '@excalidraw/excalidraw'
import { WHITEBOARD_FONTS } from './whiteboard-fonts'

export type FontLoadState = 'idle' | 'loading' | 'loaded' | 'error'
const bundled = WHITEBOARD_FONTS.filter((font) => font.uri !== 'local:')
const listeners = new Set<() => void>()
let snapshot = {
  online: navigator.onLine,
  states: Object.fromEntries(bundled.map((font) => [font.id, 'idle' as FontLoadState])),
}
const pending = new Map<number, Promise<boolean>>()
let backgroundStarted = false

function updateSnapshot() {
  const faces = [...document.fonts]
  const states = Object.fromEntries(
    bundled.map((font) => {
      const matching = faces.filter((face) => face.family.replace(/^["']|["']$/g, '') === font.family)
      const state: FontLoadState = matching.some((face) => face.status === 'loading')
        ? 'loading'
        : matching.some((face) => face.status === 'error')
          ? 'error'
          : matching.length && matching.every((face) => face.status === 'loaded')
            ? 'loaded'
            : 'idle'
      return [font.id, state]
    }),
  )
  if (snapshot.online === navigator.onLine && bundled.every((font) => snapshot.states[font.id] === states[font.id]))
    return
  snapshot = { online: navigator.onLine, states }
  for (const listener of listeners) listener()
}

export function getFontLoadSnapshot() {
  return snapshot
}

function onOnline() {
  updateSnapshot()
  if (backgroundStarted) void retryFailedFonts()
}

export function subscribeToFontLoading(listener: () => void) {
  if (!listeners.size) {
    document.fonts.addEventListener('loading', updateSnapshot)
    document.fonts.addEventListener('loadingdone', updateSnapshot)
    document.fonts.addEventListener('loadingerror', updateSnapshot)
    window.addEventListener('online', onOnline)
    window.addEventListener('offline', updateSnapshot)
  }
  listeners.add(listener)
  updateSnapshot()
  return () => {
    listeners.delete(listener)
    if (!listeners.size) {
      document.fonts.removeEventListener('loading', updateSnapshot)
      document.fonts.removeEventListener('loadingdone', updateSnapshot)
      document.fonts.removeEventListener('loadingerror', updateSnapshot)
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', updateSnapshot)
    }
  }
}

async function loadQueue(ids: number[], retry = false) {
  let next = 0
  async function worker() {
    while (next < ids.length) {
      const id = ids[next++]
      let task = pending.get(id)
      if (!task) {
        task = loadCustomFonts([id], retry)
        pending.set(id, task)
        updateSnapshot()
      }
      try {
        await task
      } finally {
        pending.delete(id)
        updateSnapshot()
      }
    }
  }
  await Promise.all([worker(), worker()])
}

export function retryFailedFonts() {
  updateSnapshot()
  return loadQueue(
    bundled.filter((font) => snapshot.states[font.id] === 'error').map((font) => font.id),
    true,
  )
}

/**
 * The background preload starts this long after the editor's first paint, so a board's own load
 * gets the network and the main thread first: the ten files are 1.28 MB, and each one that arrives
 * redraws the scene (Lighthouse 2026-12-06: they pushed a phone's interactive board out by seconds).
 * Fonts a board's text uses load with the scene (Excalidraw), and opening the font picker loads the
 * rest at once (`loadAllWhiteboardFonts`).
 */
const BACKGROUND_PRELOAD_DELAY_MS = 15_000

/** Data saver or a 2G connection: no background preload (the picker still loads fonts on demand). */
function constrainedConnection() {
  const connection = (navigator as { connection?: { saveData?: boolean; effectiveType?: string } }).connection
  return Boolean(connection?.saveData) || /(^|-)2g$/.test(connection?.effectiveType ?? '')
}

/** The font picker shows every font in its own face: load them all now (no-op once queued). */
export function loadAllWhiteboardFonts() {
  if (backgroundStarted) return
  backgroundStarted = true
  void loadQueue(bundled.map((font) => font.id))
}

// After the editor's first paint and a delay, use idle time; never gate rendering on fonts.
export function scheduleWhiteboardFontPreload() {
  if (backgroundStarted) return () => {}
  let cancelled = false
  let frame = 0
  let idle: number | undefined
  let timer: number | undefined
  const start = () => {
    if (cancelled) return
    loadAllWhiteboardFonts()
  }
  frame = requestAnimationFrame(() => {
    frame = requestAnimationFrame(() => {
      timer = window.setTimeout(() => {
        if (cancelled || constrainedConnection()) return
        if (typeof window.requestIdleCallback === 'function') idle = window.requestIdleCallback(start, { timeout: 3000 })
        else timer = window.setTimeout(start, 1000)
      }, BACKGROUND_PRELOAD_DELAY_MS)
    })
  })
  return () => {
    cancelled = true
    cancelAnimationFrame(frame)
    if (idle !== undefined) window.cancelIdleCallback(idle)
    if (timer !== undefined) window.clearTimeout(timer)
  }
}
