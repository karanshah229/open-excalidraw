/**
 * First open of a board created on this device: `migrateBoardToV2({ boardId, projectId, create })`.
 *
 * A board created in the workspace exists only locally until the client's workspace sync writes its
 * project and board metadata (one Firestore transaction per document, each a few REST round trips),
 * and the first-open migration needs that metadata (it binds the head, policy and storage access to
 * it). `create` carries the metadata the client would write, so the call writes what is missing in
 * one server transaction and the editor waits for one call instead of the whole chain.
 *
 * The checks are the ones firestore.rules apply to the owner's own writes, so the call can do
 * nothing the caller could not do directly:
 * - documents are written only under `users/{caller}`;
 * - a new project has `ownerId == caller` and no `deletedAt`;
 * - a board needs a live parent: the project exists (or is created in the same transaction), is not
 *   deleted, and the owner's own project policy, if any, is not deleted (`privateParentLive`);
 * - board metadata never carries a scene (`scene`, `sceneId`).
 * Only missing documents are created, never updated: the client's own workspace sync later writes
 * (merges) the same metadata as before. A board id already in use (share policy, legacy scene or
 * head) is never claimed here; the regular migration path decides those.
 */
import { getFirestore, type DocumentData } from 'firebase-admin/firestore'
import { HttpsError } from 'firebase-functions/v2/https'
import { headRef } from './versions.js'

export type FirstOpenMetadata = { project: DocumentData | null; board: DocumentData }

export type FirstOpenOutcome = {
  /** `created`: this call wrote the board metadata; `present`: it was already in the cloud; `skipped`: id in use. */
  status: 'created' | 'present' | 'skipped'
  /** Documents read (and written) by the transaction, by path; `undefined` = missing. Reused by the migration. */
  docs: Map<string, DocumentData | undefined>
}

const MAX_METADATA_BYTES = 16 * 1024

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype

function metadataObject(value: unknown, what: string): DocumentData {
  if (!isPlainObject(value)) throw new HttpsError('invalid-argument', `Invalid ${what} metadata.`)
  if (Buffer.byteLength(JSON.stringify(value)) > MAX_METADATA_BYTES)
    throw new HttpsError('invalid-argument', `The ${what} metadata is too large.`)
  return value
}

/** Validates the `create` payload against the caller and the ids of the call. */
export function parseFirstOpenMetadata(
  raw: unknown,
  ids: { boardId: string; projectId: string },
  uid: string,
): FirstOpenMetadata {
  if (!isPlainObject(raw)) throw new HttpsError('invalid-argument', 'Invalid board creation request.')
  const board = metadataObject(raw.board, 'board')
  if (board.id !== ids.boardId || board.projectId !== ids.projectId || board.active !== true)
    throw new HttpsError('invalid-argument', 'The board metadata does not match this board.')
  if ('scene' in board || 'sceneId' in board)
    throw new HttpsError('invalid-argument', 'Board metadata never carries a scene.')
  return { project: projectMetadata(raw.project, ids.projectId, uid), board }
}

/** The optional project metadata of a `create` payload: the caller's own, live project. */
function projectMetadata(raw: unknown, projectId: string, uid: string): DocumentData | null {
  if (raw == null) return null
  const project = metadataObject(raw, 'project')
  if (project.id !== projectId || project.ownerId !== uid || project.deletedAt != null)
    throw new HttpsError('invalid-argument', 'The project metadata does not match this project.')
  return project
}

/**
 * privateParentLive: throws `failed-precondition` unless the caller's project is live, or missing
 * with metadata to create it now. Returns the project metadata to create, or null.
 */
function projectToCreate(
  project: DocumentData | undefined,
  projectShare: DocumentData | undefined,
  uid: string,
  metadata: FirstOpenMetadata,
): DocumentData | null {
  // The owner's own project policy must not be deleted (a policy someone else claimed under this
  // project id neither grants nor blocks).
  if (projectShare?.ownerId === uid && projectShare.deletedAt != null)
    throw new HttpsError('failed-precondition', 'This project was deleted.')
  if (!project) {
    if (!metadata.project) throw new HttpsError('failed-precondition', 'The project is not in the cloud yet.')
    return metadata.project
  }
  if (project.deletedAt != null) throw new HttpsError('failed-precondition', 'This project was deleted.')
  if (project.ownerId !== uid) throw new HttpsError('failed-precondition', 'The project metadata needs a repair first.')
  return null
}

/**
 * Writes the caller's project (if missing) and board metadata (if missing) in one transaction.
 * Throws `failed-precondition` when the parent project is deleted, not the caller's, or missing
 * without metadata to create it.
 */
export async function ensureFirstOpenMetadata(
  boardId: string,
  projectId: string,
  uid: string,
  metadata: FirstOpenMetadata,
): Promise<FirstOpenOutcome> {
  const db = getFirestore()
  const projectRef = db.doc(`users/${uid}/projects/${projectId}`)
  const boardRef = projectRef.collection('boards').doc(boardId)
  const refs = [
    projectRef,
    boardRef,
    db.doc(`projectShares/${projectId}`),
    db.doc(`boardShares/${boardId}`),
    db.doc(`boardScenes/${boardId}`),
    headRef(boardId),
  ]
  return db.runTransaction(async (tx) => {
    const snapshots = await tx.getAll(...refs)
    const docs = new Map(snapshots.map((snapshot) => [snapshot.ref.path, snapshot.data()]))
    const [project, board, projectShare, boardShare, legacy, head] = snapshots
    if (board.exists) return { status: 'present' as const, docs }
    if (boardShare.exists || legacy.exists || head.exists) return { status: 'skipped' as const, docs }
    const newProject = projectToCreate(project.data(), projectShare.data(), uid, metadata)
    if (newProject) {
      tx.create(projectRef, newProject)
      docs.set(projectRef.path, newProject)
    }
    tx.create(boardRef, metadata.board)
    docs.set(boardRef.path, metadata.board)
    return { status: 'created' as const, docs }
  })
}
