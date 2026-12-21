// Renderer for scripts/v2/verify-boards.mjs (served by Vite from verify-render.html): draws an old
// and a new drawing with the app's Excalidraw (0.18.1, patched) and the app's fonts, then counts
// the pixels that differ. Only counts and, for differing boards, PNG data URLs go back to Node.
import { exportToCanvas, FONT_FAMILY } from '@excalidraw/excalidraw'
import { registerWhiteboardFonts, WHITEBOARD_FONTS } from '../src/features/fonts/whiteboard-fonts'

type Drawing = {
  elements: readonly Record<string, unknown>[]
  appState: Record<string, unknown>
  files: Record<string, { id: string; mimeType: string; dataURL: string; created?: number }>
}

export type RenderOptions = { maxSize: number; tolerance: number; wantImages: boolean }

export type RenderResult = {
  pixels: number
  width: number
  height: number
  sizeDiffers: boolean
  /** A side Excalidraw drew to an empty canvas although it has shown elements. */
  emptyCanvas?: { old: boolean; new: boolean }
  /** Used font families that did not load (text would fall back to another font). */
  fontFailures: string[]
  images?: { old: string; new: string; diff: string | null }
}

const familyById = new Map<number, { family: string; local: boolean }>([
  ...Object.entries(FONT_FAMILY).map(([family, id]) => [Number(id), { family, local: false }] as const),
  ...WHITEBOARD_FONTS.map(
    (font) => [font.id, { family: font.family, local: Boolean('local' in font && font.local) }] as const,
  ),
])

const shown = (drawing: Drawing) => drawing.elements.filter((element) => element.isDeleted !== true)

type Box = { minX: number; minY: number; maxX: number; maxY: number }

/** The box around both drawings' element rectangles (x, y, width, height), or null. */
function unionBox(drawings: Drawing[]): Box | null {
  let box: Box | null = null
  for (const drawing of drawings)
    for (const element of shown(drawing)) {
      const [x, y, w, h] = [element.x, element.y, element.width, element.height].map(Number)
      if (![x, y, w, h].every(Number.isFinite)) continue
      const [x1, x2, y1, y2] = [Math.min(x, x + w), Math.max(x, x + w), Math.min(y, y + h), Math.max(y, y + h)]
      box = box
        ? {
            minX: Math.min(box.minX, x1),
            minY: Math.min(box.minY, y1),
            maxX: Math.max(box.maxX, x2),
            maxY: Math.max(box.maxY, y2),
          }
        : { minX: x1, minY: y1, maxX: x2, maxY: y2 }
    }
  return box
}

/**
 * Two invisible 1×1 rectangles at the corners of `box`. Export crops to the drawn content, so
 * without them a drawing moved as a whole would render to the same pixels; with the same anchors
 * on both sides, both canvases share one origin. Identical drawings still give identical canvases.
 */
function anchors(box: Box): Record<string, unknown>[] {
  const anchor = (id: string, x: number, y: number) => ({
    id,
    type: 'rectangle',
    x,
    y,
    width: 1,
    height: 1,
    angle: 0,
    opacity: 0,
    strokeColor: 'transparent',
    backgroundColor: 'transparent',
    fillStyle: 'solid',
    strokeWidth: 1,
    strokeStyle: 'solid',
    roughness: 0,
    groupIds: [],
    frameId: null,
    roundness: null,
    seed: 1,
    version: 1,
    versionNonce: 1,
    isDeleted: false,
    boundElements: null,
    link: null,
    locked: false,
  })
  return [anchor('__verify_anchor_min', box.minX, box.minY), anchor('__verify_anchor_max', box.maxX - 1, box.maxY - 1)]
}

async function draw(drawing: Drawing, maxSize: number, box: Box | null): Promise<HTMLCanvasElement | null> {
  const elements = shown(drawing)
  if (!elements.length) return null
  return exportToCanvas({
    elements: [...elements, ...(box ? anchors(box) : [])] as any,
    files: drawing.files as any,
    maxWidthOrHeight: maxSize,
    appState: {
      viewBackgroundColor: (drawing.appState.viewBackgroundColor as string) || 'transparent',
      exportBackground: true,
      exportWithDarkMode: false,
      theme: 'light',
    } as any,
  })
}

/** Families of the shown text elements whose web font has no loaded face (system fonts excluded). */
function fontFailures(drawings: Drawing[]): string[] {
  const used = new Set<string>()
  for (const drawing of drawings)
    for (const element of shown(drawing)) {
      if (element.type !== 'text') continue
      const font = familyById.get(Number(element.fontFamily))
      if (font && !font.local) used.add(font.family)
    }
  const loaded = new Set<string>()
  document.fonts.forEach((face) => {
    if (face.status === 'loaded') loaded.add(face.family.replace(/^["']|["']$/g, ''))
  })
  return [...used].filter((family) => !loaded.has(family)).sort()
}

function pixelsOf(canvas: HTMLCanvasElement): ImageData {
  return canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height)
}

/** Differing pixels (sum of channel differences above `tolerance`) and a diff image. */
function diffCanvases(a: HTMLCanvasElement, b: HTMLCanvasElement, tolerance: number) {
  const left = pixelsOf(a)
  const right = pixelsOf(b)
  const diff = document.createElement('canvas')
  diff.width = a.width
  diff.height = a.height
  const context = diff.getContext('2d')!
  const out = context.createImageData(a.width, a.height)
  let pixels = 0
  for (let index = 0; index < left.data.length; index += 4) {
    let delta = 0
    for (let channel = 0; channel < 4; channel++)
      delta += Math.abs(left.data[index + channel] - right.data[index + channel])
    const gray = (left.data[index] + left.data[index + 1] + left.data[index + 2]) / 3
    if (delta > tolerance) {
      pixels++
      out.data.set([255, 0, 0, 255], index)
    } else out.data.set([gray, gray, gray, 60], index)
  }
  context.putImageData(out, 0, 0)
  return { pixels, diff }
}

export async function renderPair(old: Drawing, next: Drawing, options: RenderOptions): Promise<RenderResult> {
  const box = unionBox([old, next])
  const [a, b] = [await draw(old, options.maxSize, box), await draw(next, options.maxSize, box)]
  const failures = fontFailures([old, next])
  if (!a && !b) return { pixels: 0, width: 0, height: 0, sizeDiffers: false, fontFailures: failures }
  const blank = document.createElement('canvas')
  blank.width = 0
  blank.height = 0
  const left = a ?? blank
  const right = b ?? blank
  const sizeDiffers = left.width !== right.width || left.height !== right.height
  // Excalidraw can return an empty canvas (e.g. elements with unusable coordinates): two empty
  // canvases are equal; one empty canvas differs by the other's area.
  const empty = left.width * left.height === 0
  const compared = sizeDiffers || empty ? null : diffCanvases(left, right, options.tolerance)
  const pixels = compared
    ? compared.pixels
    : sizeDiffers
      ? Math.max(left.width * left.height, right.width * right.height, 1)
      : 0
  const result: RenderResult = {
    pixels,
    width: Math.max(left.width, right.width),
    height: Math.max(left.height, right.height),
    sizeDiffers,
    fontFailures: failures,
  }
  const emptyOld = Boolean(a) && left.width * left.height === 0
  const emptyNew = Boolean(b) && right.width * right.height === 0
  if (emptyOld || emptyNew) result.emptyCanvas = { old: emptyOld, new: emptyNew }
  if (options.wantImages || pixels > 0)
    result.images = {
      old: left.toDataURL('image/png'),
      new: right.toDataURL('image/png'),
      diff: compared && pixels > 0 ? compared.diff.toDataURL('image/png') : null,
    }
  return result
}

export function installVerifyRenderer() {
  registerWhiteboardFonts()
  ;(window as unknown as { __verifyRender: typeof renderPair }).__verifyRender = renderPair
}
