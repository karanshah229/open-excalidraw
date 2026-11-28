/**
 * Board thumbnails for the workspace cards.
 *
 * A thumbnail is drawn into one <canvas> per card instead of an inline SVG: an SVG export of a
 * board with a few hundred shapes adds about a thousand DOM nodes per card (twice for a board
 * shown under "Last 7 days" and its project), which made the workspace page build 9x more nodes.
 * The editor library loads on demand, so the workspace page does not download it up front.
 */
import type { BinaryFiles } from '@excalidraw/excalidraw/types'
import type { BoardScene } from '@agentic-whiteboard/storage'
import { withSlideLabels } from '../slides/slide-model'
import { ensureWhiteboardFonts } from '../../lib/excalidraw-runtime'

/** Card width in device pixels the source is drawn for (cards are at most ~430 CSS px wide). */
const SOURCE_WIDTH = Math.round(440 * Math.min(window.devicePixelRatio || 1, 2))
/** One thumbnail at a time, each in its own idle period. */
let queue: Promise<unknown> = Promise.resolve()
function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.catch(() => undefined).then(task)
  queue = run
  return run
}
const CACHE_LIMIT = 200
const sources = new Map<string, Promise<Thumbnail | null>>()

/**
 * Thumbnails are drawn once the user has paused (no key, pointer or wheel input for a moment) and
 * the page is idle: evaluating the editor library and drawing a board are long tasks, and running
 * them while the user types or clicks would delay that input's next frame (INP).
 */
const QUIET_MS = 1_500
let lastInput = 0
const noteInput = () => {
  lastInput = performance.now()
}
for (const type of ['keydown', 'pointerdown', 'wheel', 'input'])
  window.addEventListener(type, noteInput, { capture: true, passive: true })
const idleCallback = () =>
  new Promise<void>((resolve) => {
    if ('requestIdleCallback' in window) window.requestIdleCallback(() => resolve(), { timeout: 3_000 })
    else setTimeout(resolve, 200)
  })
async function whenIdle() {
  for (;;) {
    const sinceInput = performance.now() - lastInput
    if (sinceInput >= QUIET_MS) {
      await idleCallback()
      if (performance.now() - lastInput >= QUIET_MS) return
    } else await new Promise((resolve) => setTimeout(resolve, QUIET_MS - sinceInput))
  }
}
let exportLibrary: Promise<typeof import('@excalidraw/excalidraw')> | undefined
const loadExportLibrary = () => {
  exportLibrary ??= whenIdle().then(() =>
    Promise.all([import('@excalidraw/excalidraw'), ensureWhiteboardFonts()]).then(([library]) => library),
  )
  exportLibrary.catch(() => {
    exportLibrary = undefined
  })
  return exportLibrary
}

export interface ThumbnailRequest {
  key: string
  scene: BoardScene
  dark: boolean
}

export interface Thumbnail {
  /** The board drawn at about the card's pixel size (rasterising a full-size export is the costly part). */
  canvas: HTMLCanvasElement
  /** Canvas pixels per scene pixel. */
  scale: number
  /** Short id of the drawn scene version (changes when the drawing changes). */
  version: string
  /** Titles drawn on frames ("Slide N" for slides), in scene order. */
  frameLabels: string[]
}

function shortHash(text: string) {
  let hash = 5381
  for (let index = 0; index < text.length; index++) hash = (hash * 33) ^ (text.codePointAt(index) ?? 0)
  return (hash >>> 0).toString(36)
}

/** Render (once per key) the board at about card size; null for an empty board. */
export function thumbnailSource({ key, scene, dark }: ThumbnailRequest): Promise<Thumbnail | null> {
  const cached = sources.get(key)
  if (cached) return cached
  const elements = (scene.elements ?? []).filter((element: any) => !element.isDeleted)
  const pending: Promise<Thumbnail | null> = elements.length
    ? enqueue(async (): Promise<Thumbnail> => {
        const { exportToCanvas } = await loadExportLibrary()
        await whenIdle()
        // Slides are labelled "Slide N" like the editor, not with the default frame title "Frame".
        const labelled = withSlideLabels(elements as any[]) as any[]
        let drawnScale = 1
        const canvas = await exportToCanvas({
          elements: labelled,
          appState: { exportBackground: false, exportWithDarkMode: dark, theme: dark ? 'dark' : 'light' },
          files: (scene.files ?? {}) as BinaryFiles,
          exportPadding: 16,
          // Same view as before, rendered small: the card shows the width plus 8 % padding a side.
          getDimensions: (width: number, height: number) => {
            const scale = Math.min(1, SOURCE_WIDTH / (width + 2 * Math.max(width * 0.08, 24)))
            drawnScale = scale
            return {
              width: Math.max(1, Math.round(width * scale)),
              height: Math.max(1, Math.round(height * scale)),
              scale,
            }
          },
        })
        const frameLabels: string[] = labelled
          .filter((element) => element.type === 'frame' || element.type === 'magicframe')
          .map((element) => element.name || 'Frame')
        return { canvas, scale: drawnScale, version: shortHash(key), frameLabels }
      })
    : Promise.resolve(null)
  if (sources.size >= CACHE_LIMIT) sources.clear()
  sources.set(key, pending)
  pending.catch(() => sources.delete(key))
  return pending
}

/**
 * Draw the source into the card canvas: horizontally padded (8 %, at least 24 px), cropped to the
 * card's aspect ratio from the top (the old SVG's `xMidYMin slice` view box).
 */
export function paintThumbnail(target: HTMLCanvasElement, { canvas: source, scale: sourceScale }: Thumbnail) {
  // The canvas is hidden until its first paint: measure the preview box around it.
  const box = (target.parentElement ?? target).getBoundingClientRect()
  const ratio = window.devicePixelRatio || 1
  const width = Math.max(1, Math.round((box.width || 320) * ratio))
  const height = Math.max(1, Math.round((box.height || 126) * ratio))
  target.width = width
  target.height = height
  const context = target.getContext('2d')
  if (!context) return
  context.clearRect(0, 0, width, height)
  const contentWidth = source.width
  const contentHeight = source.height
  if (!contentWidth || !contentHeight) return
  // Minimum paddings are 24 / 16 scene pixels.
  const padX = Math.max(contentWidth * 0.08, 24 * sourceScale)
  const padY = Math.max(contentHeight * 0.08, 16 * sourceScale)
  const viewWidth = contentWidth + padX * 2
  const viewHeight = viewWidth * (height / width)
  const viewX = -padX
  const viewY = contentHeight < viewHeight ? -(viewHeight - contentHeight) / 2 : -padY
  const scale = width / viewWidth
  context.imageSmoothingQuality = 'high'
  context.drawImage(source, -viewX * scale, -viewY * scale, contentWidth * scale, contentHeight * scale)
}
