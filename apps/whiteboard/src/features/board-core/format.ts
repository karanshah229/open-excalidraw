/**
 * v2 board-core storage contract (client mirror).
 *
 * Mirrors `functions/src/v2/format.ts`; a contract test compares both, so keep
 * exported names and values identical. Framework-free: no Firebase or React
 * imports here.
 *
 * Layout (ADR 008 §2.1–2.3):
 * - Firestore `sceneHeads/{boardId}` — the head, CAS on `revision`.
 * - Firestore `sceneHeads/{boardId}/versions/{revision}` — retained versions.
 * - Storage `boards/{boardId}/scenes/{revision}-{uuid}.json.gz` — immutable scene objects.
 * - Storage `boards/{boardId}/files/{fileId}` — image bytes, uploaded once.
 * - RTDB `rooms/{boardId}/{sessions,elements,presence}` — live room.
 */

export const FORMAT_VERSION = 2 as const
/** Alias kept for readability in client code. */
export const SCENE_FORMAT_VERSION = FORMAT_VERSION
export const DAY_MS = 24 * 60 * 60 * 1000
export const CHECKPOINT_INTERVAL_MS = 5 * 60 * 1000
export const VERSION_TTL_DAYS = 30
export const VERSION_TTL_MS = VERSION_TTL_DAYS * DAY_MS
export const TOMBSTONE_HORIZON_DAYS = 30
export const TOMBSTONE_HORIZON_MS = TOMBSTONE_HORIZON_DAYS * DAY_MS
export const ORPHAN_GRACE_MS = 1 * DAY_MS
export const MAX_SCENE_OBJECT_BYTES = 32 * 1024 * 1024
/** Image files above this size are not uploaded (rules enforce the same). */
export const MAX_FILE_BYTES = 10 * 1024 * 1024
/**
 * RTDB rules cap one element record's ASCII-escaped JSON at this many chars (B54):
 * `database.rules.json` rooms/$boardId/elements/$elementId/data `length <= 262144`.
 */
export const MAX_ROOM_ELEMENT_DATA_CHARS = 256 * 1024
export const MAX_LABEL_LENGTH = 200
export const SCENE_CONTENT_TYPE = 'application/gzip'

export const SCENE_WRITE_REASONS = ['edit', 'restore', 'import', 'named', 'migrate'] as const
export type SaveReason = (typeof SCENE_WRITE_REASONS)[number]
/** Reasons a client may put on a head write (rules enforce this list). */
export const CLIENT_WRITE_REASONS = ['edit', 'restore', 'import', 'named'] as const
/** Reasons that always keep the previous object as a version (ADR §2.2). */
export const ALWAYS_KEEP_PREVIOUS_REASONS = ['restore', 'import', 'named'] as const

/** Client tuning (not part of the backend contract). */
export const SAVE_DEBOUNCE_MS = 450
/**
 * Peer fallback (ADR §2.3): an editor peer persists live edits the author has not saved. It must
 * be longer than the author's longest normal save delay, or peers save the author's edits for
 * them (extra writes and CAS conflicts): the save loop may wait up to SAVE_MAX_INTERVAL_MS (15 s)
 * between saves on slow or large boards, plus SAVE_MAX_WAIT_MS (3 s). Closing tabs flush on
 * pagehide and the last collaborator persists on leaving, so this only covers a vanished author.
 */
export const PEER_PERSIST_FALLBACK_MS = 18_000
export const PEER_PERSIST_JITTER_MS = 1500
export const PRESENCE_THROTTLE_MS = 33
export const CURSOR_IDLE_MS = 8000
/** Live sessions that may edit a board at once; later joiners are spectators (v1 parity). */
export const MAX_LIVE_EDITORS = 10
/** Local-only boards keep at most this many local checkpoints. */
export const LOCAL_CHECKPOINT_CAP = 50

/** Minimal structural element type; Excalidraw elements satisfy it. */
export interface SceneElement {
  readonly id: string
  readonly version: number
  readonly versionNonce: number
  readonly isDeleted?: boolean
  /** Epoch ms of the last change (Excalidraw's `updated`). */
  readonly updated?: number
  /** Image elements reference a file. */
  readonly fileId?: string | null
}

/** The only appState keys that are persisted (scroll, zoom, selection are not). */
export const PERSISTED_APP_STATE_KEYS = [
  'theme',
  'viewBackgroundColor',
  'gridModeEnabled',
  'objectsSnapModeEnabled',
] as const
export type PersistedAppStateKey = (typeof PERSISTED_APP_STATE_KEYS)[number]
export type PersistedAppState = Partial<Record<PersistedAppStateKey, unknown>>

/** File metadata stored inside a scene object (no bytes). */
export interface SceneFileMetadata {
  id: string
  mimeType: string
  created: number
  lastRetrieved?: number
}

/** Scene object: the gzipped JSON body of `boards/{id}/scenes/*.json.gz`. */
export interface SceneObject<E extends SceneElement = SceneElement> {
  formatVersion: typeof SCENE_FORMAT_VERSION
  elements: E[]
  appState: PersistedAppState
  files: Record<string, SceneFileMetadata>
  /** File ids this scene references (also for tombstoned elements, so undo keeps images; B30, B82). */
  fileIds: string[]
}

/** Firestore timestamps on the wire; format.ts stays SDK-free. */
export type TimestampLike = { toMillis(): number } | number | null

export interface SceneHead {
  formatVersion: typeof SCENE_FORMAT_VERSION
  ownerId: string
  projectId: string | null
  revision: number
  objectPath: string
  sha256: string
  sizeBytes: number
  elementCount: number
  updatedAt: TimestampLike
  updatedBy: string
  /** Why this revision was written; the checkpoint trigger reads it. */
  reason: SaveReason
  /** Label for `named` writes. */
  label?: string | null
}

export interface SceneVersion {
  formatVersion?: typeof FORMAT_VERSION
  revision: number
  objectPath: string
  sha256?: string | null
  createdAt: TimestampLike
  createdBy: string
  elementCount: number
  sizeBytes: number
  reason: SaveReason
  label?: string | null
  /** null for named versions (never expire). */
  expiresAt: TimestampLike
  fileIds?: string[] | null
  keptBecause?: 'first' | 'interval' | 'restore' | 'import' | 'named' | 'migrated'
}

// ---- Paths (names and validation match functions/src/v2/format.ts) ----

export const BOARD_ID_PATTERN = /^[A-Za-z0-9_-]{1,160}$/
export const FILE_ID_PATTERN = /^[A-Za-z0-9_-]{1,160}$/
export const OBJECT_UUID_PATTERN = /^[A-Za-z0-9-]{8,64}$/
export const ROOM_KEY_PATTERN = /^[A-Za-z0-9_-]{1,128}$/

export const isBoardId = (value: unknown): value is string => typeof value === 'string' && BOARD_ID_PATTERN.test(value)
export const isFileId = (value: unknown): value is string => typeof value === 'string' && FILE_ID_PATTERN.test(value)
export const isRevision = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1

function assertBoardId(boardId: string): void {
  if (!isBoardId(boardId)) throw new Error(`Invalid board id: ${String(boardId)}`)
}
function assertRevision(revision: number): void {
  if (!isRevision(revision)) throw new Error(`Invalid revision: ${String(revision)}`)
}

export function sceneHeadPath(boardId: string): string {
  assertBoardId(boardId)
  return `sceneHeads/${boardId}`
}

export function sceneVersionsPath(boardId: string): string {
  return `${sceneHeadPath(boardId)}/versions`
}

export function sceneVersionPath(boardId: string, revision: number): string {
  assertRevision(revision)
  return `${sceneVersionsPath(boardId)}/${revision}`
}

/** Brief names (both sides export both spellings). */
export const versionPath = sceneVersionPath
export const versionsCollectionPath = sceneVersionsPath

export function sceneObjectPrefix(boardId: string): string {
  assertBoardId(boardId)
  return `boards/${boardId}/scenes/`
}

export function sceneObjectPath(boardId: string, revision: number, uuid: string): string {
  assertRevision(revision)
  if (!OBJECT_UUID_PATTERN.test(uuid)) throw new Error(`Invalid object uuid: ${uuid}`)
  return `${sceneObjectPrefix(boardId)}${revision}-${uuid}.json.gz`
}

export function fileObjectPrefix(boardId: string): string {
  assertBoardId(boardId)
  return `boards/${boardId}/files/`
}

export function fileObjectPath(boardId: string, fileId: string): string {
  if (!isFileId(fileId)) throw new Error(`Invalid file id: ${String(fileId)}`)
  return `${fileObjectPrefix(boardId)}${fileId}`
}

const SCENE_OBJECT_PATH = /^boards\/([A-Za-z0-9_-]{1,160})\/scenes\/([1-9][0-9]{0,14})-([A-Za-z0-9-]{8,64})\.json\.gz$/

/** True only for a well-formed scene object path that belongs to `boardId` (rules enforce the same). */
export function isSceneObjectPathFor(boardId: string, path: unknown): path is string {
  return typeof path === 'string' && SCENE_OBJECT_PATH.exec(path)?.[1] === boardId
}
export const isSceneObjectPathOf = (boardId: string, path: string): boolean => isSceneObjectPathFor(boardId, path)

export function roomPath(boardId: string): string {
  assertBoardId(boardId)
  return `rooms/${boardId}`
}
export const roomSessionsPath = (boardId: string) => `${roomPath(boardId)}/sessions`
export const roomElementsPath = (boardId: string) => `${roomPath(boardId)}/elements`
export const roomPresencePath = (boardId: string) => `${roomPath(boardId)}/presence`

// ---- Room records ----

export interface RoomSessionRecord {
  uid: string
  joinedAt: number | object
  /**
   * The session may edit (role owner/editor). Only these count toward the live editor cap; the
   * rules accept `true` only from callers with write access, and a missing value is a viewer.
   */
  canEdit?: boolean
}

export interface RoomElementRecord {
  version: number
  versionNonce: number
  /** Complete element as ASCII-escaped JSON (B33, B44). */
  data: string
  updatedBy: string
  updatedAt: number | object
}

export interface PresenceRecord {
  uid: string
  name: string
  color: string
  avatarUrl?: string
  cursor: { x: number; y: number } | null
  /** Map of selected element ids (RTDB drops empty arrays). */
  selectedIds: Record<string, true>
  role: 'owner' | 'editor' | 'viewer'
  lastSeen: number | object
}

// ---- Scene object codec ----

export class SceneFormatError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SceneFormatError'
  }
}

export function pickPersistedAppState(appState: Record<string, unknown> | null | undefined): PersistedAppState {
  const picked: PersistedAppState = {}
  if (!appState) return picked
  for (const key of PERSISTED_APP_STATE_KEYS) {
    if (appState[key] !== undefined) picked[key] = appState[key]
  }
  return picked
}

/** Validates a decoded scene object. Throws SceneFormatError (the editor shows the conflict view). */
export function validateSceneObject(value: unknown): SceneObject {
  if (!value || typeof value !== 'object') throw new SceneFormatError('Scene object is not an object')
  const scene = value as Partial<SceneObject>
  if (scene.formatVersion !== SCENE_FORMAT_VERSION)
    throw new SceneFormatError(`Unsupported formatVersion ${String(scene.formatVersion)}`)
  if (!Array.isArray(scene.elements)) throw new SceneFormatError('elements must be an array')
  const seen = new Set<string>()
  for (const element of scene.elements) {
    validateElement(element)
    if (seen.has(element.id)) throw new SceneFormatError(`duplicate element id ${element.id}`)
    seen.add(element.id)
  }
  if (!isObject(scene.appState)) throw new SceneFormatError('appState must be an object')
  if (!isObject(scene.files)) throw new SceneFormatError('files must be an object')
  if (!Array.isArray(scene.fileIds) || !scene.fileIds.every(isFileId))
    throw new SceneFormatError('fileIds must be an array of file ids')
  return scene as SceneObject
}

const isObject = (value: unknown): boolean => Boolean(value) && typeof value === 'object'
const isOptionalNumber = (value: unknown): boolean => value === undefined || typeof value === 'number'

function validateElement(element: SceneElement): void {
  if (!isObject(element) || typeof element.id !== 'string' || !element.id)
    throw new SceneFormatError('element without id')
  if (!isOptionalNumber(element.version) || !isOptionalNumber(element.versionNonce))
    throw new SceneFormatError(`element ${element.id} has a non-numeric version/versionNonce`)
}

// ---- Bytes helpers (CompressionStream exists in browsers and Node >= 18) ----

async function pipeBytes(bytes: Uint8Array, transform: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(transform)
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

export async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  return pipeBytes(bytes, new CompressionStream('gzip'))
}

export async function gunzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  return pipeBytes(bytes, new DecompressionStream('gzip'))
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource)
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export interface EncodedSceneObject {
  bytes: Uint8Array
  sha256: string
  sizeBytes: number
  elementCount: number
}

/** JSON → gzip bytes (contract name; the server decodes these bytes and vice versa). */
export async function encodeSceneObject(scene: SceneObject): Promise<Uint8Array> {
  return gzipBytes(new TextEncoder().encode(JSON.stringify(validateSceneObject(scene))))
}

/** Encodes and computes the head fields for an upload. */
export async function packSceneObject(scene: SceneObject): Promise<EncodedSceneObject> {
  const bytes = await encodeSceneObject(scene)
  return { bytes, sha256: await sha256Hex(bytes), sizeBytes: bytes.byteLength, elementCount: scene.elements.length }
}

export async function decodeSceneObject(bytes: Uint8Array): Promise<SceneObject> {
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(await gunzipBytes(bytes)))
  } catch (error) {
    throw new SceneFormatError(`Scene object is not gzip JSON: ${(error as Error).message}`)
  }
  return validateSceneObject(parsed)
}

export function timestampToMillis(value: TimestampLike | undefined): number | null {
  if (value == null) return null
  if (typeof value === 'number') return value
  return typeof value.toMillis === 'function' ? value.toMillis() : null
}
