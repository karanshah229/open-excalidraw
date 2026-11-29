/** Publishes owner-created boards (created offline or in a private project) into `boardShares`. */
import { getAuth } from 'firebase-admin/auth'
import { getFirestore, type DocumentReference, type Transaction } from 'firebase-admin/firestore'
import { onDocumentWritten } from 'firebase-functions/v2/firestore'
import { firestoreFunctionRegion } from '../v2/params.js'
import { refreshStorageAccess } from '../v2/storage-access.js'
import { mirrorCurrentPolicy, syncPolicyView } from './policy.js'
import { restrictedSharing, timestamp, type Policy } from './request.js'

/** The owner's display name for a new policy when no project policy carries one. */
export async function ownerDisplayName(uid: string): Promise<string | null> {
  try {
    return (await getAuth().getUser(uid)).displayName || null
  } catch {
    return null
  }
}

type BoardKey = { ownerId: string; projectId: string; boardId: string }

/** Keeps an existing policy in step with the private board document. Returns whether it wrote. */
function updatePublishedPolicy(tx: Transaction, ref: DocumentReference, current: Policy, board: Policy, key: BoardKey): boolean {
  if (current.ownerId !== key.ownerId) return false
  if (board.active === false && !current.deletedAt) {
    tx.update(ref, {
      deletedAt: timestamp(),
      accessRevision: Number(current.accessRevision ?? 0) + 1,
      pending: false,
      projectId: key.projectId,
    })
    return true
  }
  const update: Record<string, unknown> = {}
  if (!current.projectId) update.projectId = key.projectId
  // The owner renames through the private board document; collaborators read the name from the
  // policy (and its share view), so keep it current. Editors rename via renameBoardV2.
  if (!current.deletedAt && typeof board.name === 'string' && board.name && current.boardName !== board.name)
    update.boardName = board.name
  if (!Object.keys(update).length) return false
  tx.update(ref, update)
  return true
}

/**
 * A new board policy: private, inheriting the project's sharing. `displayName` is asked only when
 * the owner's own project policy carries no owner name.
 */
export async function newBoardPolicy(
  board: Policy,
  ownProject: Policy | undefined,
  key: BoardKey,
  displayName: () => Promise<string | null> = () => ownerDisplayName(key.ownerId),
) {
  return {
    boardId: key.boardId,
    projectId: key.projectId,
    ownerId: key.ownerId,
    boardName: board.name,
    // Only the owner's own project policy may supply the name (a claimed project id must not).
    ownerName: ownProject?.ownerName ?? (await displayName()) ?? 'Owner',
    ...restrictedSharing(),
    inheritProjectAccess: true,
    sceneId: key.boardId,
    // Metadata written without timestamps (older clients, server-created boards) must not make the
    // policy create fail: Firestore rejects undefined fields.
    createdAt: board.createdAt ?? timestamp(),
    updatedAt: board.updatedAt ?? timestamp(),
    accessRevision: 1,
    pending: false,
  }
}

/**
 * Creates or updates boardShares/{boardId} from the owner's private board document (and its view,
 * RTDB mirror and storage access). Run by the board-metadata trigger, and synchronously by the
 * migration callable on a board's first open so the editor starts with the policy in place
 * instead of restarting its session when the trigger lands a second later. Idempotent. A board
 * created by that callable (`create`) is published in its creating transaction instead
 * (create-board.ts), so this finds it current.
 */
export async function publishBoardPolicy(ownerId: string, projectId: string, boardId: string) {
  const db = getFirestore()
  const key: BoardKey = { ownerId, projectId, boardId }
  const policyRef = db.doc(`boardShares/${boardId}`)
  const published = await db.runTransaction(async (tx) => {
    const board = (await tx.get(db.doc(`users/${ownerId}/projects/${projectId}/boards/${boardId}`))).data()
    const project = (await tx.get(db.doc(`projectShares/${projectId}`))).data()
    const privateProject = (await tx.get(db.doc(`users/${ownerId}/projects/${projectId}`))).data()
    const existing = (await tx.get(policyRef)).data()
    if (!board) return false
    if (existing) return updatePublishedPolicy(tx, policyRef, existing, board, key)
    // Only the owner's own project policy counts; one claimed by someone else is ignored.
    const ownProject = project?.ownerId === ownerId ? project : undefined
    if (!privateProject || privateProject.deletedAt || ownProject?.deletedAt || board.active === false) return false
    tx.create(policyRef, await newBoardPolicy(board, ownProject, key))
    return true
  })
  // This trigger fires on every private board save; only touch the view when the policy changed.
  if (published) await syncPolicyView('board', boardId)
  await mirrorCurrentPolicy('board', boardId)
  await refreshStorageAccess(boardId, { ownerId, projectId })
}

/** Publishes offline owner-created boards after their private cloud sync succeeds. */
export const publishProjectBoard = onDocumentWritten(
  { document: 'users/{ownerId}/projects/{projectId}/boards/{boardId}', region: firestoreFunctionRegion },
  async (event) => {
    const { ownerId, projectId, boardId } = event.params
    await publishBoardPolicy(ownerId, projectId, boardId)
  },
)
