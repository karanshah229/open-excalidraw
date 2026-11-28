import type { BoardScene } from '@agentic-whiteboard/storage'
import { getFirebaseAuth } from '../../lib/firebase'
import {
  captureBoard,
  enumerateExportBoards,
  type Capture,
  type ExportBoard,
  type ExportVariant,
} from './export-board-source'

export const exportFormats = ['excalidraw', 'svg', 'png'] as const
export type ExportFormat = (typeof exportFormats)[number]
export type ExportFailure = {
  boardId: string
  boardName: string
  format: ExportFormat
  message: string
  variant?: 'local' | 'cloud'
}
export type ExportResult = {
  files: Record<string, Uint8Array>
  fileNames: string[]
  archiveCount: number
  failures: ExportFailure[]
  captures: { boardId: string; name: string; capturedAt: string; localEdits: boolean; variants: string[] }[]
}
/** Drops leading dots and trailing dots/spaces (names Windows cannot extract). */
function trimDots(value: string) {
  let start = 0
  while (value[start] === '.') start++
  let end = value.length
  while (end > start && (value[end - 1] === '.' || value[end - 1] === ' ')) end--
  return value.slice(start, end)
}
// Strip control bytes and path separators from user-provided archive names.
const safeName = (value: string) =>
  // eslint-disable-next-line no-control-regex
  trimDots(value.replace(/[\x00-\x1f<>:"/\\|?*]/g, '_')).slice(0, 100) || 'Untitled'

// ---------------------------------------------------------------------------------------------
// Rendering and archiving

type ExportOptions = {
  projectId?: string
  formats: ExportFormat[]
  includeShared?: boolean
  maxArchiveBytes?: number
  onArchiveReady?: (part: ExportResult, partNumber: number, multipart: boolean) => Promise<void>
  signal?: AbortSignal
  onProgress?: (completed: number, total: number) => void
  previous?: ExportResult
}
type Renderer = typeof import('@excalidraw/excalidraw')
type RenderInput = { elements: any; appState: any; files: any }

class ArchiveDownloadError extends Error {}

const failureMessage = (error: unknown, fallback: string) => (error instanceof Error ? error.message : fallback)

/**
 * Whether this run must produce the file: always on a fresh run; on a retry only what failed
 * before. `variant` undefined matches failures of any variant.
 */
function needsExport(previous: ExportResult | undefined, boardId: string, format: ExportFormat, variant?: string) {
  if (!previous) return true
  return previous.failures.some(
    (failure) =>
      failure.boardId === boardId &&
      failure.format === format &&
      (variant === undefined || !failure.variant || failure.variant === variant),
  )
}

function renderInput(renderer: Renderer, scene: BoardScene): RenderInput {
  const visible = scene.elements.filter((element) => !element.isDeleted)
  const elements = visible.length
    ? visible
    : renderer.convertToExcalidrawElements([{ type: 'rectangle', x: 0, y: 0, width: 800, height: 600, opacity: 0 }])
  const background = scene.appState.viewBackgroundColor
  const appState = {
    ...scene.appState,
    exportBackground: true,
    exportWithDarkMode: false,
    viewBackgroundColor: !background || background === 'transparent' ? '#ffffff' : background,
  }
  return { elements, appState, files: scene.files ?? {} }
}

async function renderFormat(renderer: Renderer, format: ExportFormat, scene: BoardScene, input: RenderInput) {
  if (format === 'excalidraw')
    return new TextEncoder().encode(
      renderer.serializeAsJSON(scene.elements as any, scene.appState, input.files, 'local'),
    )
  if (format === 'svg') return new TextEncoder().encode((await renderer.exportToSvg(input)).outerHTML)
  const png = await renderer.exportToBlob({ ...input, mimeType: 'image/png', maxWidthOrHeight: 8192 })
  return new Uint8Array(await png.arrayBuffer())
}

const archivePath = (board: ExportBoard, variant: ExportVariant, format: ExportFormat) =>
  `${safeName(board.project.name)}-${board.projectId.slice(0, 8)}/${safeName(board.name)}-${board.id}${variant ? `-${variant}` : ''}.${format}`

/** One export run: renders boards serially and hands out ZIP parts no larger than `limit`. */
class ExportRun {
  readonly result: ExportResult
  private pending: Record<string, Uint8Array> = {}
  private size = 0

  constructor(
    private readonly options: ExportOptions,
    private readonly identity: string | undefined,
    private readonly renderer: Renderer,
    private readonly limit: number,
  ) {
    const previous = options.previous
    this.result = {
      files: { ...previous?.files },
      fileNames: [...(previous?.fileNames ?? [])],
      archiveCount: 0,
      failures: [],
      captures: [...(previous?.captures ?? [])],
    }
  }

  private ensureActive() {
    this.options.signal?.throwIfAborted()
    if (getFirebaseAuth()?.currentUser?.uid !== this.identity)
      throw new Error('Your account changed. Start the download again.')
  }

  private async flush(final = false) {
    const { onArchiveReady } = this.options
    const hasPart = Object.keys(this.pending).length > 0 || (final && !this.result.archiveCount)
    if (!onArchiveReady || !hasPart) return
    this.ensureActive()
    const partNumber = this.result.archiveCount + 1
    try {
      await onArchiveReady({ ...this.result, files: this.pending }, partNumber, !final || partNumber > 1)
    } catch (cause) {
      throw new ArchiveDownloadError('ZIP download failed. Start the download again.', { cause })
    }
    this.ensureActive()
    this.result.archiveCount = partNumber
    this.pending = {}
    this.size = 0
  }

  private async add(path: string, output: Uint8Array) {
    if (output.byteLength > this.limit)
      throw new Error('This individual file exceeds the ZIP part size limit. Try another format.')
    if (this.size + output.byteLength > this.limit) await this.flush()
    this.ensureActive()
    this.size += output.byteLength
    if (this.options.onArchiveReady) this.pending[path] = output
    else this.result.files[path] = output
    if (!this.result.fileNames.includes(path)) this.result.fileNames.push(path)
  }

  private async exportFormat(
    board: ExportBoard,
    scene: BoardScene,
    input: RenderInput,
    variant: ExportVariant,
    format: ExportFormat,
  ) {
    try {
      this.ensureActive()
      const output = await renderFormat(this.renderer, format, scene, input)
      this.ensureActive()
      await this.add(archivePath(board, variant, format), output)
    } catch (error) {
      if (error instanceof ArchiveDownloadError) throw error
      this.ensureActive()
      this.result.failures.push({
        boardId: board.id,
        boardName: board.name,
        format,
        ...(variant ? { variant } : {}),
        message: failureMessage(error, 'Export failed.'),
      })
    }
  }

  private recordCapture(board: ExportBoard, captured: Capture) {
    this.result.captures = this.result.captures.filter((item) => item.boardId !== board.id)
    this.result.captures.push({
      boardId: board.id,
      name: board.name,
      capturedAt: new Date().toISOString(),
      localEdits: captured.localEdits,
      variants: captured.scenes.map((item) => item.variant || 'current'),
    })
  }

  private async exportBoard(board: ExportBoard, formats: ExportFormat[]) {
    try {
      const captured = await captureBoard(board)
      this.ensureActive()
      this.recordCapture(board, captured)
      for (const { scene, variant } of captured.scenes) {
        const input = renderInput(this.renderer, scene)
        for (const format of formats)
          if (needsExport(this.options.previous, board.id, format, variant))
            await this.exportFormat(board, scene, input, variant, format)
      }
    } catch (error) {
      if (error instanceof ArchiveDownloadError) throw error
      this.ensureActive()
      const message = failureMessage(error, 'Board could not be loaded.')
      this.result.failures.push(
        ...formats.map((format) => ({ boardId: board.id, boardName: board.name, format, message })),
      )
    }
  }

  async run(boards: ExportBoard[]) {
    const { previous, onProgress } = this.options
    let completed = 0
    // Serial rendering bounds canvas/image pressure; zip compression runs in a worker.
    for (const board of boards) {
      this.ensureActive()
      const formats = this.options.formats.filter((format) => needsExport(previous, board.id, format))
      if (formats.length) await this.exportBoard(board, formats)
      onProgress?.(++completed, boards.length)
    }
    // Deleted/revoked boards may no longer be enumerable on retry; retain their failures.
    for (const failure of previous?.failures ?? [])
      if (!boards.some((board) => board.id === failure.boardId)) this.result.failures.push(failure)
    await this.flush(true)
    return this.result
  }
}

export async function exportBoards(options: ExportOptions): Promise<ExportResult> {
  if (!options.formats.length) throw new Error('Choose at least one format.')
  const identity = getFirebaseAuth()?.currentUser?.uid
  const boards = await enumerateExportBoards(options.projectId, options.includeShared)
  const renderer = await import('@excalidraw/excalidraw')
  const limit = options.maxArchiveBytes ?? 256 * 1024 * 1024
  if (!Number.isFinite(limit) || limit <= 0) throw new Error('Invalid archive size limit.')
  return new ExportRun(options, identity, renderer, limit).run(boards)
}

let activeDownloadUrl: string | undefined

export async function downloadExport(
  result: ExportResult,
  signal?: AbortSignal,
  name = 'my-boards',
  partNumber?: number,
) {
  const { zip, strToU8 } = await import('fflate')
  const archive = await new Promise<Uint8Array>((resolve, reject) =>
    zip(
      {
        ...result.files,
        'manifest.json': strToU8(
          JSON.stringify(
            {
              exportedAt: new Date().toISOString(),
              partNumber: partNumber ?? 1,
              files: Object.keys(result.files),
              allFiles: result.fileNames,
              captures: result.captures,
              failures: result.failures,
            },
            null,
            2,
          ),
        ),
      },
      { level: 6 },
      (error, bytes) => (error ? reject(error) : resolve(bytes)),
    ),
  )
  signal?.throwIfAborted()
  const url = URL.createObjectURL(new Blob([archive as Uint8Array<ArrayBuffer>], { type: 'application/zip' }))
  // The previous part has already started downloading; release its retained Blob.
  if (activeDownloadUrl) URL.revokeObjectURL(activeDownloadUrl)
  activeDownloadUrl = url
  const link = document.createElement('a')
  link.href = url
  const part = partNumber ? `-part-${String(partNumber).padStart(3, '0')}` : ''
  link.download = `${safeName(name)}-${new Date().toISOString().slice(0, 10)}${part}.zip`
  link.click()
  window.setTimeout(() => {
    URL.revokeObjectURL(url)
    if (activeDownloadUrl === url) activeDownloadUrl = undefined
  }, 60_000)
}
