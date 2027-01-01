/**
 * Image bytes of a board's cloud scene: downloaded for an adopted head (bytes already known
 * locally are reused, B85) and uploaded once before a head that references them is committed
 * (file ids are content hashes, B83).
 */
import type { SceneFile } from './board-session'
import type { CloudBackend } from './cloud-backend'
import { MAX_FILE_BYTES, ORPHAN_GRACE_MS, fileObjectPath, type SceneElement, type SceneObject } from './format'
import { bytesToDataUrl, classifyError, dataUrlToBytes, type Clock } from './runtime'

/**
 * The type an image is stored under. Linux and macOS browsers report .ico files as
 * `image/vnd.microsoft.icon`, which Excalidraw accepts; storage.rules allow only `image/x-icon`, and
 * a refused upload would keep the whole board from saving.
 */
const storedType = (mimeType: string) => (mimeType === 'image/vnd.microsoft.icon' ? 'image/x-icon' : mimeType)

export interface CloudFilesOptions {
  boardId: string
  backend: CloudBackend
  clock: Clock
  /** File bytes already known locally; reused instead of downloading, never replaced by empty (B85). */
  knownFiles?: () => Readonly<Record<string, SceneFile>>
  uploadMetadata(): Record<string, string>
}

/**
 * The bytes of every file `object` references: `local(id)` when it has them (B85), else
 * downloaded. A missing image is skipped (Excalidraw shows a placeholder).
 */
export async function downloadSceneFiles(
  backend: CloudBackend,
  boardId: string,
  object: SceneObject,
  local: (id: string) => SceneFile | undefined,
): Promise<Record<string, SceneFile>> {
  const result: Record<string, SceneFile> = {}
  await Promise.all(
    object.fileIds.map(async (id) => {
      const known = local(id)
      const file = known?.dataURL ? known : await downloadFile(backend, boardId, id, object.files[id])
      if (file) result[id] = file
    }),
  )
  return result
}

async function downloadFile(
  backend: CloudBackend,
  boardId: string,
  id: string,
  meta: SceneObject['files'][string] | undefined,
): Promise<SceneFile | null> {
  try {
    const bytes = await backend.getObject(fileObjectPath(boardId, id))
    const mimeType = meta?.mimeType ?? 'application/octet-stream'
    return { id, mimeType, dataURL: bytesToDataUrl(bytes, mimeType), created: meta?.created ?? 0 }
  } catch (error) {
    // A missing image must not block the scene; Excalidraw shows a placeholder.
    console.warn(`[board-core] image ${id} could not be loaded`, error)
    return null
  }
}

export class CloudFiles {
  /** fileId → when we last confirmed it exists in Storage. */
  private readonly confirmedAt = new Map<string, number>()
  private readonly uploads = new Map<string, Promise<void>>()

  constructor(private readonly options: CloudFilesOptions) {}

  /** The bytes of every file `object` references; a missing image is skipped (Excalidraw shows a placeholder). */
  download<E extends SceneElement>(
    object: SceneObject<E>,
    baseFiles: Readonly<Record<string, SceneFile>>,
  ): Promise<Record<string, SceneFile>> {
    const known = this.options.knownFiles?.() ?? {}
    return downloadSceneFiles(this.options.backend, this.options.boardId, object, (id) => known[id] ?? baseFiles[id])
  }

  /**
   * Uploads the referenced files not known to be in Storage (one upload per file at a time).
   * `inHead`: the current head references the file (the daily sweep keeps it). `onUploaded`: the
   * file is in Storage now.
   */
  async upload(
    files: Readonly<Record<string, SceneFile>>,
    fileIds: readonly string[],
    inHead: (id: string) => boolean,
    onUploaded: (id: string, file: SceneFile) => void,
  ): Promise<void> {
    const uploads: Promise<void>[] = []
    for (const id of fileIds) {
      const file = files[id]
      if (!file?.dataURL || inHead(id) || this.recentlyConfirmed(id)) continue
      let upload = this.uploads.get(id)
      if (!upload) {
        upload = this.uploadOne(id, file, onUploaded).finally(() => this.uploads.delete(id))
        this.uploads.set(id, upload)
      }
      uploads.push(upload)
    }
    await Promise.all(uploads)
  }

  /**
   * A file not referenced by the head is re-checked once our confirmation is older than half the
   * orphan grace period: an image uploaded before a long offline stretch may have been swept before
   * its scene was saved; it is then re-uploaded from the local bytes before the head is committed.
   */
  private recentlyConfirmed(id: string): boolean {
    const confirmedAt = this.confirmedAt.get(id)
    return confirmedAt !== undefined && this.options.clock.now() - confirmedAt < ORPHAN_GRACE_MS / 2
  }

  private async uploadOne(
    id: string,
    file: SceneFile,
    onUploaded: (id: string, file: SceneFile) => void,
  ): Promise<void> {
    const { bytes, mimeType } = dataUrlToBytes(file.dataURL)
    if (bytes.byteLength > MAX_FILE_BYTES) {
      console.warn(`[board-core] image ${id} exceeds ${MAX_FILE_BYTES} bytes; not uploaded`)
      return
    }
    // File ids are content hashes: an existing object is the same bytes (B83).
    await this.putOnce(fileObjectPath(this.options.boardId, id), bytes, storedType(file.mimeType || mimeType))
    this.confirmedAt.set(id, this.options.clock.now())
    onUploaded(id, file)
  }

  /**
   * Upload unless present. Storage rules may deny the existence check for a missing object and deny
   * overwriting an existing one, so a denied upload is double-checked with a read before it is
   * treated as an error.
   */
  private async putOnce(path: string, bytes: Uint8Array, contentType: string): Promise<void> {
    const backend = this.options.backend
    if (await this.exists(path)) return
    try {
      await backend.putObject(path, bytes, contentType, this.options.uploadMetadata())
    } catch (error) {
      if (classifyError(error) !== 'denied') throw error
      await backend.getObject(path).catch(() => {
        throw error
      })
    }
  }

  private async exists(path: string): Promise<boolean> {
    try {
      return await this.options.backend.objectExists(path)
    } catch (error) {
      if (classifyError(error) !== 'denied') throw error
      return false
    }
  }
}
