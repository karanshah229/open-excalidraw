/** Small Admin Storage helpers for the v2 core. All paths are validated by callers. */
import { getStorage } from 'firebase-admin/storage'
import { decodeSceneObject, MAX_SCENE_OBJECT_BYTES, sha256Hex, type SceneObject } from './format.js'

const bucket = () => getStorage().bucket()

export type StoredObjectInfo = { path: string; createdAtMs: number; sizeBytes: number }

function isNotFound(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code
  return code === 404 || code === '404'
}

export async function objectExists(path: string): Promise<boolean> {
  const [exists] = await bucket().file(path).exists()
  return exists
}

/** Returns null when the object does not exist. */
export async function downloadObject(path: string): Promise<Uint8Array | null> {
  try {
    const [bytes] = await bucket().file(path).download()
    return new Uint8Array(bytes)
  } catch (error) {
    if (isNotFound(error)) return null
    throw error
  }
}

export type LoadedSceneObject = { scene: SceneObject; sha256: string; sizeBytes: number }

/** Download and decode a scene object; null when missing. Throws on corrupt content. */
export async function loadSceneObject(path: string): Promise<LoadedSceneObject | null> {
  const bytes = await downloadObject(path)
  if (!bytes) return null
  if (bytes.byteLength > MAX_SCENE_OBJECT_BYTES) throw new Error(`Scene object ${path} exceeds the size limit.`)
  return { scene: decodeSceneObject(bytes), sha256: sha256Hex(bytes), sizeBytes: bytes.byteLength }
}

/** Idempotent delete: a missing object counts as deleted. */
export async function deleteObjectIfExists(path: string): Promise<boolean> {
  try {
    await bucket().file(path).delete()
    return true
  } catch (error) {
    if (isNotFound(error)) return false
    throw error
  }
}

/** Create-only upload (ifGenerationMatch: 0). Returns false if the object already existed. */
export async function createObject(
  path: string,
  bytes: Uint8Array,
  contentType: string,
  customMetadata: Record<string, string> = {},
): Promise<boolean> {
  try {
    await bucket()
      .file(path)
      .save(Buffer.from(bytes), {
        resumable: false,
        preconditionOpts: { ifGenerationMatch: 0 },
        metadata: { contentType, cacheControl: 'private, max-age=31536000, immutable', metadata: customMetadata },
      })
    return true
  } catch (error) {
    const code = (error as { code?: unknown })?.code
    if (code === 412 || code === '412') return false
    throw error
  }
}

/** One page of objects under a prefix. */
export async function listObjectsPage(
  prefix: string,
  maxResults: number,
  pageToken?: string,
): Promise<{ objects: StoredObjectInfo[]; nextPageToken?: string }> {
  const [files, nextQuery] = await bucket().getFiles({ prefix, maxResults, pageToken, autoPaginate: false })
  const objects = files.map((file) => ({
    path: file.name,
    createdAtMs: Date.parse(String(file.metadata.timeCreated ?? '')),
    sizeBytes: Number(file.metadata.size ?? 0),
  }))
  const next = (nextQuery as { pageToken?: string } | null | undefined)?.pageToken
  return { objects, ...(next ? { nextPageToken: next } : {}) }
}

export async function objectMetadata(path: string): Promise<{ contentType: string; sizeBytes: number } | null> {
  try {
    const [metadata] = await bucket().file(path).getMetadata()
    return { contentType: String(metadata.contentType ?? ''), sizeBytes: Number(metadata.size ?? 0) }
  } catch (error) {
    if (isNotFound(error)) return null
    throw error
  }
}

/** Server-side copy; false when the source is missing. Never overwrites an existing destination. */
export async function copyObjectIfAbsent(source: string, destination: string): Promise<boolean> {
  if (await objectExists(destination)) return true
  try {
    await bucket()
      .file(source)
      .copy(bucket().file(destination), { preconditionOpts: { ifGenerationMatch: 0 } })
    return true
  } catch (error) {
    if (isNotFound(error)) return false
    const code = (error as { code?: unknown })?.code
    if (code === 412 || code === '412') return true
    throw error
  }
}
