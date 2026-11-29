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
 *
 * The same transaction publishes the new board: its share policy, share view and storage access,
 * exactly what publishBoardPolicy derives from the board document. Publishing it afterwards raced
 * the publishProjectBoard trigger that the board write fires: both ran the policy transaction over
 * the same documents, one aborted and retried with backoff, and the first save waited 2-4 s for the
 * call. Now that trigger and the policy triggers find everything current and write nothing. The
 * guards are read in this transaction, so they still hold when it commits: no policy for a deleted
 * project or an inactive board, and a project policy someone else claimed neither names nor blocks.
 */
import { getFirestore, type DocumentData, type DocumentReference, type Transaction } from 'firebase-admin/firestore'
import { HttpsError } from 'firebase-functions/v2/https'
import { readPolicyView, writePolicyView, type PolicyViewState } from '../sharing/policy.js'
import { newBoardPolicy, ownerDisplayName } from '../sharing/publish-board.js'
import { computeStorageAccess, STORAGE_ACCESS_COLLECTION, writeStorageAccess } from './storage-access.js'
import { headRef } from './versions.js'

export type FirstOpenMetadata = { project: DocumentData | null; board: DocumentData }

export type FirstOpenOutcome = {
  /**
   * `created`: this call wrote the board metadata and published the board (policy, share view,
   * storage access); `present`: the metadata was already in the cloud; `skipped`: id in use.
   */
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

type NewBoard = {
  ids: { ownerId: string; projectId: string; boardId: string }
  board: DocumentData
  /** The caller's project: the stored one, or the one this transaction creates. */
  project: DocumentData
  projectShare: DocumentData | undefined
  view: PolicyViewState
  access: { ref: DocumentReference; data: DocumentData | undefined }
  displayName: Promise<string | null>
}

/**
 * publishBoardPolicy's publication of a new board, inside the creating transaction: the private
 * policy (inheriting the project's sharing), its share view and the board's storage access. The
 * RTDB mirror is not a Firestore document; the call writes it after the commit. Returns the policy.
 */
async function publishNewBoard(tx: Transaction, input: NewBoard): Promise<DocumentData> {
  const { ownerId, projectId, boardId } = input.ids
  // Only the owner's own project policy counts; one claimed by someone else is ignored.
  const ownProject = input.projectShare?.ownerId === ownerId ? input.projectShare : undefined
  const policy = await newBoardPolicy(input.board, ownProject, input.ids, () => input.displayName)
  tx.create(getFirestore().doc(`boardShares/${boardId}`), policy)
  writePolicyView(tx, input.view, policy)
  const access = computeStorageAccess({
    binding: { ownerId, projectId },
    share: policy,
    projectMeta: input.project,
    boardMeta: input.board,
    projectShare: input.projectShare,
  })
  writeStorageAccess(tx, input.access, access)
  return policy
}

/**
 * Writes the caller's project (if missing) and board metadata (if missing) in one transaction and,
 * with a new board, publishes it (publishNewBoard). Throws `failed-precondition` when the parent
 * project is deleted, not the caller's, or missing without metadata to create it.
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
  const policyRef = db.doc(`boardShares/${boardId}`)
  const accessRef = db.doc(`${STORAGE_ACCESS_COLLECTION}/${boardId}`)
  const refs = [
    projectRef,
    boardRef,
    db.doc(`projectShares/${projectId}`),
    policyRef,
    db.doc(`boardScenes/${boardId}`),
    headRef(boardId),
    accessRef,
  ]
  // A new policy needs the owner's name when the project policy has none (always, for a new
  // project): asked now, in parallel with the transaction's reads. Never rejects.
  const displayName = ownerDisplayName(uid)
  return await db.runTransaction(async (tx) => {
    const [snapshots, view] = await Promise.all([tx.getAll(...refs), readPolicyView(tx, 'board', boardId)])
    const docs = new Map(snapshots.map((snapshot) => [snapshot.ref.path, snapshot.data()]))
    const [project, board, projectShare, boardShare, legacy, head, access] = snapshots
    if (board.exists) return { status: 'present' as const, docs }
    if (boardShare.exists || legacy.exists || head.exists) return { status: 'skipped' as const, docs }
    const newProject = projectToCreate(project.data(), projectShare.data(), uid, metadata)
    if (newProject) {
      tx.create(projectRef, newProject)
      docs.set(projectRef.path, newProject)
    }
    tx.create(boardRef, metadata.board)
    docs.set(boardRef.path, metadata.board)
    const policy = await publishNewBoard(tx, {
      ids: { ownerId: uid, projectId, boardId },
      board: metadata.board,
      project: newProject ?? project.data()!,
      projectShare: projectShare.data(),
      view,
      access: { ref: accessRef, data: access.data() },
      displayName,
    })
    docs.set(policyRef.path, policy)
    return { status: 'created' as const, docs }
  })
}
