/**
 * v2 board-core contract (ADR 008 §2.1–2.3).
 *
 * Pure functions and constants only: no Firebase SDK imports, no I/O. The browser mirrors this
 * file in apps/whiteboard/src/features/board-core/format.ts; tests/v2-backend/format-contract.test.mjs
 * asserts both agree on paths, constants and the encode/decode round trip.
 */
import { createHash } from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const FORMAT_VERSION = 2 as const
/**
 * Head formats the server reads. 3 marks a head whose scene is the base object plus the pending
 * deltas (delta saves, docs/rework/delta-saves-design.md §2.2); 2 is a head written before delta
 * saves, read with whatever deltas are pending. Scene objects stay FORMAT_VERSION either way.
 */
export const HEAD_FORMAT_VERSIONS = [2, 3] as const
export type HeadFormatVersion = (typeof HEAD_FORMAT_VERSIONS)[number]
/**
 * The head format every head writer sends (client full writes, migration). The rules accept only
 * this, so an old bundle cannot write a base that ignores pending deltas (design §4.11).
 * Compaction updates a head in place and keeps its format.
 */
export const HEAD_WRITE_FORMAT_VERSION = 3 as const
/** Client-side name for FORMAT_VERSION (apps/whiteboard/src/features/board-core/format.ts). */
export const SCENE_FORMAT_VERSION = FORMAT_VERSION
export const DAY_MS = 24 * 60 * 60 * 1000

/** A head write keeps the previous object as a version when the newest version is at least this old. */
export const CHECKPOINT_INTERVAL_MS = 5 * 60 * 1000
/** Automatic (unnamed) versions expire this many days after their content was written. */
export const VERSION_TTL_DAYS = 30
export const VERSION_TTL_MS = VERSION_TTL_DAYS * DAY_MS
/** Tombstones whose `updated` is older than this are dropped at save time (by the client). */
export const TOMBSTONE_HORIZON_DAYS = 30
export const TOMBSTONE_HORIZON_MS = TOMBSTONE_HORIZON_DAYS * DAY_MS
/** Unreferenced scene objects and image files younger than this are never swept. */
export const ORPHAN_GRACE_MS = 1 * DAY_MS

/** Upper bound for one stored (gzipped) scene object. Rules enforce the same limit. */
export const MAX_SCENE_OBJECT_BYTES = 32 * 1024 * 1024
/** Decompression-bomb guard for decoding a scene object. */
export const MAX_DECODED_SCENE_BYTES = 256 * 1024 * 1024
/** Upper bound for one image file. */
export const MAX_FILE_BYTES = 10 * 1024 * 1024
export const FILE_MAX_BYTES = MAX_FILE_BYTES
/** Upper bound for one RTDB element record's `data` JSON string (ASCII-escaped; rules enforce it). */
export const ROOM_RECORD_MAX_BYTES = 256 * 1024
export const MAX_LABEL_LENGTH = 200

/** Delta document format (`sceneHeads/{id}/deltas/{deltaId}`). */
export const DELTA_FORMAT_VERSION = 1 as const
/** Upper bound for one delta's gzip body; larger saves are full writes. Rules enforce the same limit. */
export const MAX_DELTA_BODY_BYTES = 256 * 1024

export const SCENE_CONTENT_TYPE = 'application/gzip'

/** Why a head write happened. `migrate` and `compact` are written only by functions. */
export const SCENE_WRITE_REASONS = ['edit', 'restore', 'import', 'named', 'migrate', 'compact'] as const
export type SceneWriteReason = (typeof SCENE_WRITE_REASONS)[number]
/** Reasons a client may put on a head write (rules enforce this list). */
export const CLIENT_WRITE_REASONS = ['edit', 'restore', 'import', 'named'] as const
/** A write with one of these reasons always keeps the previous object as a version (ADR §2.2). */
export const ALWAYS_KEEP_PREVIOUS_REASONS = ['restore', 'import', 'named'] as const
export const KEEP_PREVIOUS_REASONS = ALWAYS_KEEP_PREVIOUS_REASONS

/** The only appState keys a scene object persists (scroll, zoom, selection are not). */
export const PERSISTED_APP_STATE_KEYS = ['theme', 'viewBackgroundColor', 'gridModeEnabled', 'objectsSnapModeEnabled'] as const
export function pickPersistedAppState(appState: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const picked: Record<string, unknown> = {}
  if (!appState) return picked
  for (const key of PERSISTED_APP_STATE_KEYS) if (appState[key] !== undefined) picked[key] = appState[key]
  return picked
}

/** Why a version document exists. */
export const VERSION_KEEP_REASONS = ['first', 'interval', 'restore', 'import', 'named', 'migrated'] as const
export type VersionKeepReason = (typeof VERSION_KEEP_REASONS)[number]

// ---------------------------------------------------------------------------
// Identifiers and paths
// ---------------------------------------------------------------------------

export const BOARD_ID_PATTERN = /^[A-Za-z0-9_-]{1,160}$/
export const FILE_ID_PATTERN = /^[A-Za-z0-9_-]{1,160}$/
export const OBJECT_UUID_PATTERN = /^[A-Za-z0-9-]{8,64}$/
/** RTDB keys for sessions / presence / element records. */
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

// Firestore
export const SCENE_HEADS_COLLECTION = 'sceneHeads'
export const SCENE_VERSIONS_COLLECTION = 'versions'
export const SCENE_DELTAS_COLLECTION = 'deltas'
export function sceneHeadPath(boardId: string): string {
  assertBoardId(boardId)
  return `${SCENE_HEADS_COLLECTION}/${boardId}`
}
export function sceneVersionsPath(boardId: string): string {
  return `${sceneHeadPath(boardId)}/${SCENE_VERSIONS_COLLECTION}`
}
/** The version document id is the revision whose object it keeps. */
export function sceneVersionPath(boardId: string, revision: number): string {
  assertRevision(revision)
  return `${sceneVersionsPath(boardId)}/${revision}`
}
/** Client-side names for the two helpers above. */
export const versionsCollectionPath = sceneVersionsPath
export const versionPath = sceneVersionPath

/** Client-chosen delta ids (`{sessionId}-{seq}`); the rules enforce the same pattern. */
export const DELTA_ID_PATTERN = /^[A-Za-z0-9_-]{1,160}$/
export function sceneDeltasPath(boardId: string): string {
  return `${sceneHeadPath(boardId)}/${SCENE_DELTAS_COLLECTION}`
}
export function sceneDeltaPath(boardId: string, deltaId: string): string {
  if (!DELTA_ID_PATTERN.test(deltaId)) throw new Error(`Invalid delta id: ${String(deltaId)}`)
  return `${sceneDeltasPath(boardId)}/${deltaId}`
}

// Storage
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
const FILE_OBJECT_PATH = /^boards\/([A-Za-z0-9_-]{1,160})\/files\/([A-Za-z0-9_-]{1,160})$/

export type ParsedSceneObjectPath = { boardId: string; revision: number; uuid: string }
export function parseSceneObjectPath(path: unknown): ParsedSceneObjectPath | null {
  if (typeof path !== 'string') return null
  const match = SCENE_OBJECT_PATH.exec(path)
  if (!match) return null
  const revision = Number(match[2])
  return Number.isSafeInteger(revision) ? { boardId: match[1], revision, uuid: match[3] } : null
}
export function parseFileObjectPath(path: unknown): { boardId: string; fileId: string } | null {
  if (typeof path !== 'string') return null
  const match = FILE_OBJECT_PATH.exec(path)
  return match ? { boardId: match[1], fileId: match[2] } : null
}
/** True only for a well-formed scene object path that belongs to `boardId`. */
export function isSceneObjectPathFor(boardId: string, path: unknown): path is string {
  return parseSceneObjectPath(path)?.boardId === boardId
}
export const isSceneObjectPathOf = (boardId: string, path: string): boolean => isSceneObjectPathFor(boardId, path)

// Realtime Database
export function roomPath(boardId: string): string {
  assertBoardId(boardId)
  return `rooms/${boardId}`
}
export const roomSessionsPath = (boardId: string) => `${roomPath(boardId)}/sessions`
export const roomElementsPath = (boardId: string) => `${roomPath(boardId)}/elements`
export const roomPresencePath = (boardId: string) => `${roomPath(boardId)}/presence`

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------

/** Structural timestamp so this file stays independent of the Admin and browser SDKs. */
export type TimestampLike = { toMillis(): number }

/** Firestore `sceneHeads/{boardId}`. */
export interface SceneHeadDoc<TTime = TimestampLike> {
  formatVersion: HeadFormatVersion
  ownerId: string
  projectId: string | null
  revision: number
  objectPath: string
  /** Lowercase hex SHA-256 of the stored (gzipped) object bytes. */
  sha256: string
  /** Size of the stored (gzipped) object in bytes. */
  sizeBytes: number
  elementCount: number
  updatedAt: TTime
  updatedBy: string
  reason: SceneWriteReason
  /** Only meaningful with reason `named`. */
  label: string | null
  /** Deltas folded into this base by the compaction that wrote it; 0 or absent on client writes. */
  foldedCount?: number
  /** Newest `createdAt` among those deltas; null or absent on client writes. */
  foldedThrough?: TTime | null
  /** `foldedDeltaDigest` of those deltas' ids; null or absent on client writes and older compactions. */
  foldedDigest?: string | null
}

/**
 * Firestore `sceneHeads/{boardId}/deltas/{deltaId}`: one save's changed elements (delta saves).
 * Created by editors only, never updated; folded into a new base and deleted by compaction.
 */
export interface SceneDeltaDoc<TTime = TimestampLike, TBytes = Uint8Array> {
  formatVersion: typeof DELTA_FORMAT_VERSION
  /** Head revision the writer had when it saved (informational: deltas merge by LWW). */
  baseRevision: number
  /** gzip of the JSON SceneDeltaBody, at most MAX_DELTA_BODY_BYTES. */
  body: TBytes
  sizeBytes: number
  elementCount: number
  createdAt: TTime
  createdBy: string
}

/** Firestore `sceneHeads/{boardId}/versions/{revision}`; written only by functions. */
export interface SceneVersionDoc<TTime = TimestampLike> {
  formatVersion: typeof FORMAT_VERSION
  revision: number
  objectPath: string
  sha256: string | null
  sizeBytes: number
  elementCount: number
  /** File ids referenced by the object (from the object itself), or null if unknown. */
  fileIds: string[] | null
  /** When the kept content was written (the head's `updatedAt` at that revision). */
  createdAt: TTime
  createdBy: string | null
  /** The reason of the write that produced this content. */
  reason: SceneWriteReason
  keptBecause: VersionKeepReason
  label: string | null
  /** Null for named versions (never expire). */
  expiresAt: TTime | null
}

// ---------------------------------------------------------------------------
// Scene object
// ---------------------------------------------------------------------------

export type SceneElement = Record<string, unknown> & { id: string }
/** Metadata only; bytes live at fileObjectPath(boardId, id). */
export type SceneFileMetadata = Record<string, unknown> & { id: string; mimeType?: string }

export interface SceneObject {
  formatVersion: typeof FORMAT_VERSION
  elements: SceneElement[]
  appState: Record<string, unknown>
  files: Record<string, SceneFileMetadata>
  /** Sorted, unique ids of every file the scene references (including from tombstoned images). */
  fileIds: string[]
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

/** Code-unit order, the order of a plain `sort()` on strings. */
export const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : Number(a > b))

const isSceneElement = (value: unknown): value is SceneElement =>
  isPlainObject(value) && typeof value.id === 'string' && value.id !== ''

/** Every file id the scene references: keys of `files` plus `fileId` of image elements (deleted too). */
export function collectFileIds(elements: readonly unknown[], files: Record<string, unknown> = {}): string[] {
  const elementFileIds = elements.map((element) => (isPlainObject(element) ? element.fileId : undefined))
  return [...new Set([...Object.keys(files), ...elementFileIds].filter(isFileId))].sort(compareCodeUnits)
}

/** Strip byte-carrying fields; the object stores metadata only. */
export function toFileMetadata(id: string, value: unknown): SceneFileMetadata {
  const source = isPlainObject(value) ? value : {}
  const { dataURL: _dataURL, storagePath: _storagePath, ...rest } = source
  return { ...rest, id }
}

export function createSceneObject(input: {
  elements: readonly unknown[]
  appState?: Record<string, unknown>
  files?: Record<string, unknown>
}): SceneObject {
  const files: Record<string, SceneFileMetadata> = {}
  for (const [id, value] of Object.entries(input.files ?? {})) files[id] = toFileMetadata(id, value)
  const elements = input.elements.map((element) => {
    if (!isSceneElement(element)) throw new Error('Every scene element needs a string id.')
    return element
  })
  return {
    formatVersion: FORMAT_VERSION,
    elements,
    appState: { ...(input.appState ?? {}) },
    files,
    fileIds: collectFileIds(elements, files),
  }
}

/** Throws unless every element has a unique string id and numeric version/versionNonce. */
function validateElements(elements: unknown[]): void {
  const seen = new Set<string>()
  for (const element of elements) {
    if (!isSceneElement(element)) throw new Error('Every scene element needs a string id.')
    if (!Number.isFinite(element.version) || !Number.isFinite(element.versionNonce))
      throw new Error(`Element ${element.id} has no numeric version/versionNonce.`)
    if (seen.has(element.id)) throw new Error(`Duplicate element id ${element.id}.`)
    seen.add(element.id)
  }
}

export function validateSceneObject(value: unknown): SceneObject {
  if (!isPlainObject(value) || value.formatVersion !== FORMAT_VERSION) throw new Error('Not a v2 scene object.')
  if (!Array.isArray(value.elements)) throw new Error('Scene object elements must be an array.')
  if (!isPlainObject(value.appState)) throw new Error('Scene object appState must be an object.')
  if (!isPlainObject(value.files)) throw new Error('Scene object files must be an object.')
  if (!Array.isArray(value.fileIds) || !value.fileIds.every(isFileId))
    throw new Error('Scene object fileIds must be an array of file ids.')
  validateElements(value.elements)
  return value as unknown as SceneObject
}

/** JSON → gzip. Byte output may differ from browser CompressionStream; both decode either. */
export function encodeSceneObject(scene: SceneObject): Uint8Array {
  const valid = validateSceneObject(scene)
  return new Uint8Array(gzipSync(Buffer.from(JSON.stringify(valid), 'utf8')))
}

export function decodeSceneObject(bytes: Uint8Array): SceneObject {
  const json = gunzipSync(bytes, { maxOutputLength: MAX_DECODED_SCENE_BYTES }).toString('utf8')
  return validateSceneObject(JSON.parse(json))
}

/** Decoded delta body: the elements one save changed, plus file metadata and (when changed) appState. */
export interface SceneDeltaBody {
  elements: SceneElement[]
  appState?: Record<string, unknown>
  files: Record<string, SceneFileMetadata>
  fileIds: string[]
}

export function validateDeltaBody(value: unknown): SceneDeltaBody {
  if (!isPlainObject(value) || !Array.isArray(value.elements)) throw new Error('Delta body elements must be an array.')
  if (value.appState !== undefined && !isPlainObject(value.appState)) throw new Error('Delta body appState must be an object.')
  if (!isPlainObject(value.files)) throw new Error('Delta body files must be an object.')
  if (!Array.isArray(value.fileIds) || !value.fileIds.every(isFileId)) throw new Error('Delta body fileIds must be file ids.')
  validateElements(value.elements)
  return value as unknown as SceneDeltaBody
}

export function encodeDeltaBody(body: SceneDeltaBody): Uint8Array {
  return new Uint8Array(gzipSync(Buffer.from(JSON.stringify(validateDeltaBody(body)), 'utf8')))
}

export function decodeDeltaBody(bytes: Uint8Array): SceneDeltaBody {
  if (bytes.byteLength > MAX_DELTA_BODY_BYTES) throw new Error('Delta body exceeds the size limit.')
  const json = gunzipSync(bytes, { maxOutputLength: MAX_DECODED_SCENE_BYTES }).toString('utf8')
  return validateDeltaBody(JSON.parse(json))
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Head `foldedDigest`: lowercase hex SHA-256 of the folded delta ids, sorted by code unit and joined
 * with a newline (ids cannot contain one, DELTA_ID_PATTERN). A tab adopts a compaction head without
 * a download only when the deltas it would fold give the same digest (delta-saves-design.md §4.5).
 */
export function foldedDeltaDigest(ids: readonly string[]): string {
  return sha256Hex(Buffer.from([...ids].sort(compareCodeUnits).join('\n'), 'utf8'))
}

/** JSON with object keys sorted (undefined members dropped), so equal values compare equal. */
export function canonicalStringify(value: unknown): string {
  const normalise = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map((entry) => (entry === undefined ? null : normalise(entry)))
    if (!isPlainObject(item)) return item
    return Object.fromEntries(
      Object.keys(item)
        .sort(compareCodeUnits)
        .filter((key) => item[key] !== undefined)
        .map((key) => [key, normalise(item[key])]),
    )
  }
  return JSON.stringify(normalise(value)) ?? 'null'
}

// ---------------------------------------------------------------------------
// Time rules
// ---------------------------------------------------------------------------

/** A tombstone (isDeleted) whose `updated` is older than the horizon may be dropped at save time. */
export function isExpiredTombstone(element: unknown, nowMs: number): boolean {
  if (!isPlainObject(element) || element.isDeleted !== true) return false
  const updated = element.updated
  return typeof updated === 'number' && Number.isFinite(updated) && nowMs - updated > TOMBSTONE_HORIZON_MS
}

/** Expiry for an automatic version, or null for a named one. */
export function versionExpiresAtMs(createdAtMs: number, named: boolean): number | null {
  return named ? null : createdAtMs + VERSION_TTL_MS
}
