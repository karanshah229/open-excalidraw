/**
 * Storage-agnostic port used by the cloud scene store and history client.
 * `firebase-cloud-backend.ts` implements it with the Firebase SDK; unit tests
 * use an in-memory fake. Keeping the port small keeps the save logic testable
 * without emulators.
 */
import type { Unsubscribe } from './board-session'
import type { SaveReason, SceneHead, SceneVersion } from './format'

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
