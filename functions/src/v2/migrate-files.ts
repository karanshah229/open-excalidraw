/**
 * Moves legacy image bytes to the v2 location `boards/{boardId}/files/{fileId}`.
 * Sources are accepted only from this board's two legacy asset roots (never an arbitrary path,
 * which would let a crafted scene copy another board's image) or from an embedded data URL.
 */
import { fileObjectPath, isFileId, MAX_FILE_BYTES } from './format.js'
import { copyObjectIfAbsent, createObject, objectExists, objectMetadata } from './storage-io.js'

export type FileMigrationReport = { copied: string[]; alreadyPresent: string[]; missing: string[]; rejected: string[] }
type FileOutcome = keyof FileMigrationReport

const DATA_URL = /^data:(image\/[A-Za-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/

function legacySourcePath(boardId: string, ownerId: string, fileId: string, path: string) {
  const roots = [`users/${ownerId}/boards/${boardId}/assets/`, `boards/${boardId}/assets/`]
  const root = roots.find((prefix) => path.startsWith(prefix))
  if (!root) return null
  const name = path.slice(root.length)
  let decoded: string
  try {
    decoded = decodeURIComponent(name)
  } catch {
    return null
  }
  return decoded === fileId && isFileId(name) ? path : null
}

async function writeDataUrl(destination: string, match: RegExpExecArray): Promise<FileOutcome> {
  const bytes = Buffer.from(match[2].replace(/\s/g, ''), 'base64')
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_FILE_BYTES) return 'rejected'
  await createObject(destination, bytes, match[1], { migratedFrom: 'embedded-data-url' })
  return 'copied'
}

async function copyLegacyObject(source: string, destination: string): Promise<FileOutcome> {
  const metadata = await objectMetadata(source)
  if (!metadata) return 'missing'
  if (!metadata.contentType.startsWith('image/') || metadata.sizeBytes > MAX_FILE_BYTES) return 'rejected'
  return (await copyObjectIfAbsent(source, destination)) ? 'copied' : 'missing'
}

/** Where one file's bytes came from, or why they could not be migrated. */
async function migrateFile(boardId: string, ownerId: string, fileId: string, raw: unknown): Promise<FileOutcome> {
  if (!isFileId(fileId) || !raw || typeof raw !== 'object') return 'rejected'
  const destination = fileObjectPath(boardId, fileId)
  if (await objectExists(destination)) return 'alreadyPresent'
  const value = raw as Record<string, unknown>
  const dataUrl = typeof value.dataURL === 'string' ? DATA_URL.exec(value.dataURL) : null
  if (dataUrl) return writeDataUrl(destination, dataUrl)
  if (typeof value.storagePath !== 'string') return 'missing'
  const source = legacySourcePath(boardId, ownerId, fileId, value.storagePath)
  return source ? copyLegacyObject(source, destination) : 'rejected'
}

export async function migrateSceneFiles(
  boardId: string,
  ownerId: string,
  files: Record<string, unknown>,
  report: FileMigrationReport,
): Promise<void> {
  for (const [fileId, raw] of Object.entries(files)) {
    if (report.copied.includes(fileId) || report.alreadyPresent.includes(fileId)) continue
    report[await migrateFile(boardId, ownerId, fileId, raw)].push(fileId)
  }
}
