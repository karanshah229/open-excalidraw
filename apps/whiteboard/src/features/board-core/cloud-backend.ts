/**
 * Storage-agnostic port used by the cloud scene store, the scene readers and the history client.
 * `firebase-cloud-backend.ts` implements it with the Firebase SDK; unit tests
 * use an in-memory fake. Keeping the port small keeps the save logic testable
 * without emulators.
 */
import type { Unsubscribe } from './board-session'
import type { HEAD_WRITE_FORMAT_VERSION, SaveReason, SceneHead, SceneVersion } from './format'

export interface HeadWrite {
  objectPath: string
  sha256: string
  sizeBytes: number
  elementCount: number
  reason: SaveReason
  /** Only with reason `named` (rules reject a label otherwise). */
  label: string | null
  /** Used only when creating the head: binds the board to its real owner/project (B20). */
  ownerId: string
  projectId: string | null
  /** Head format (HEAD_WRITE_FORMAT_VERSION, 3, when absent; the rules accept only 3). */
  formatVersion?: typeof HEAD_WRITE_FORMAT_VERSION
}

/** One delta save as written; the backend adds `createdAt` (server time) and `createdBy`. */
export interface DeltaWrite {
  baseRevision: number
  /** gzip JSON of a SceneDeltaBody, at most MAX_DELTA_BODY_BYTES. */
  body: Uint8Array
  elementCount: number
}

/** A delta document as read (`sceneHeads/{id}/deltas/{deltaId}`); `body` is still gzip (scene-deltas.ts decodes it). */
export interface SceneDeltaRecord {
  id: string
  baseRevision: number
  body: Uint8Array
  sizeBytes: number
  elementCount: number
  /** Epoch ms of the server `createdAt` (estimated while a local write is pending). */
  createdAt: number
  createdBy: string
}

/** One delta listener event: documents created, and ids deleted (by compaction) since the last one. */
export interface DeltaChanges {
  added: SceneDeltaRecord[]
  removed: string[]
}

export type CommitOutcome =
  | { ok: true; head: SceneHead }
  /** CAS failed: `current` is the head the server holds (null if missing). */
  | { ok: false; current: SceneHead | null }

export interface CloudBackend {
  /** Current signed-in uid (anonymous included); null when signed out. */
  uid(): string | null
  /**
   * `server` bypasses the cache (B18), but the Firestore SDK may answer it from an active listener
   * on the same document, which can lag a fresh commit. `fresh` is strongly consistent (a
   * transaction read, about one extra round trip): use it only when a lagging answer matters.
   */
  readHead(boardId: string, source: 'server' | 'default' | 'fresh'): Promise<SceneHead | null>
  watchHead(boardId: string, onHead: (head: SceneHead | null) => void, onError: (error: unknown) => void): Unsubscribe
  /** Every pending delta of the board from the server, `createdAt` ascending (all pages). */
  listDeltas(boardId: string): Promise<SceneDeltaRecord[]>
  /** Delta listener: the first event carries every pending delta as `added`. */
  watchDeltas(
    boardId: string,
    onChanges: (changes: DeltaChanges) => void,
    onError: (error: unknown) => void,
  ): Unsubscribe
  /**
   * Creates `sceneHeads/{boardId}/deltas/{deltaId}` as a transaction without reads: it fails fast
   * offline and listeners never see it before the server accepted it. An id that exists is denied
   * like any refused create; `readDelta` tells a retry of our own earlier write apart (B17).
   */
  createDelta(boardId: string, deltaId: string, delta: DeltaWrite): Promise<void>
  /** One delta document from the server; null when it does not exist. */
  readDelta(boardId: string, deltaId: string): Promise<SceneDeltaRecord | null>
  /**
   * Transaction: if the stored revision equals `baseRevision` (null = no head),
   * write `revision = (baseRevision ?? 0) + 1` with `write`; the first write
   * binds `write.ownerId`/`projectId` (rules check them against the board, B20). Otherwise return the current head.
   */
  commitHead(boardId: string, baseRevision: number | null, write: HeadWrite): Promise<CommitOutcome>
  /** `metadata` becomes Storage custom metadata (uploaderUid, ownerId, projectId for rules). */
  putObject(path: string, bytes: Uint8Array, contentType: string, metadata?: Record<string, string>): Promise<void>
  /**
   * `sha256` (a head's or version's) lets a device cache answer with bytes it already holds and
   * that hash to it (object-cache.ts); without it, or without a cache, the object is downloaded.
   */
  getObject(path: string, sha256?: string | null): Promise<Uint8Array>
  deleteObject(path: string): Promise<void>
  objectExists(path: string): Promise<boolean>
  /** Versions ordered by revision desc, strictly below `beforeRevision` when given. */
  listVersions(boardId: string, options: { limit: number; beforeRevision: number | null }): Promise<SceneVersion[]>
  readVersion(boardId: string, revision: number): Promise<SceneVersion | null>
}
