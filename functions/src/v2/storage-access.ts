/**
 * `storageAccess/{boardId}`: the board's effective access, precomputed for storage.rules.
 *
 * Cloud Storage rules may read at most TWO Firestore documents per evaluation (Firebase limit; the
 * Storage emulator does not enforce it). Deciding access from the sources (sceneHeads, the owner's
 * project and board metadata, boardShares, projectShares) takes five, so every real scene read and
 * upload was denied. The server folds those sources into this one document; storage.rules reads
 * only it (plus sceneHeads for the uploader's own clean-up delete).
 *
 * Same model as v2Access/readBoard/editBoard in firestore.rules and authorizeScene in
 * scene-access.ts:
 * - binding (owner, project) from the head, else the share policy, else the existing document,
 *   else the caller's hint (the metadata path that triggered the refresh);
 * - live = owner's project and board metadata live, board policy (if any) bound to the same owner
 *   and project and not deleted, owner's project policy (if any) not deleted;
 * - the owner may read and edit a live board; others only through a committed (not pending)
 *   board policy, directly or inherited from the project policy when inheritance is on.
 * A projectShares document owned by someone else is ignored (project ids are client-chosen).
 *
 * Clients can neither read nor write the collection (firestore.rules). Refreshed by the metadata
 * and policy triggers, synchronously by the sharing callables and the migration callable, and by
 * the operator backfill (scripts/v2/migrate-all.mjs).
 */
import { FieldValue, getFirestore, type DocumentData, type Transaction } from 'firebase-admin/firestore'

export const STORAGE_ACCESS_COLLECTION = 'storageAccess'

export type StorageBinding = { ownerId: string; projectId: string | null }
export type StorageAccess = {
  ownerId: string
  projectId: string | null
  /** The owner may read and edit. */
  live: boolean
  /** Non-owners may use the lists and public flags below. */
  shared: boolean
  publicRead: boolean
  publicWrite: boolean
  readerEmails: string[]
  editorEmails: string[]
}

type Doc = DocumentData | undefined

const emailsOf = (policy: Doc) =>
  Array.isArray(policy?.invitedEmails) ? (policy!.invitedEmails as unknown[]).filter((e) => typeof e === 'string') as string[] : []
const editorsOf = (policy: Doc) => emailsOf(policy).filter((email) => policy?.collaborators?.[email]?.role === 'editor')
const deleted = (value: Doc) => Boolean(value?.deletedAt) || value?.active === false

/** Pure computation (unit-tested). Returns null when the board has no binding at all. */
export function computeStorageAccess(input: {
  binding: StorageBinding | null
  share: Doc
  projectMeta: Doc
  boardMeta: Doc
  projectShare: Doc
}): StorageAccess | null {
  const { binding, share, projectMeta, boardMeta } = input
  if (!binding?.ownerId) return null
  const { ownerId, projectId } = binding
  // Only the board owner's own project policy counts (a project id can be claimed by anyone).
  const parent = input.projectShare?.ownerId === ownerId ? input.projectShare : undefined
  const metadataLive =
    projectId == null ||
    (Boolean(projectMeta) &&
      !projectMeta!.deletedAt &&
      projectMeta!.ownerId === ownerId &&
      Boolean(boardMeta) &&
      boardMeta!.active === true)
  const shareBound = !share || (share.ownerId === ownerId && (share.projectId ?? null) === projectId)
  const live =
    metadataLive && shareBound && !deleted(share) && !parent?.deletedAt && (Boolean(share) || projectId != null)
  const shared = live && Boolean(share) && !share!.pending && !parent?.pending
  const inherit = shared && share!.inheritProjectAccess !== false && Boolean(parent)
  const policies = shared ? [share, ...(inherit ? [parent] : [])] : []
  const unique = (list: string[]) => [...new Set(list)].sort()
  return {
    ownerId,
    projectId,
    live,
    shared,
    publicRead: policies.some((policy) => policy?.generalAccess === 'anyone_with_link'),
    publicWrite: policies.some(
      (policy) => policy?.generalAccess === 'anyone_with_link' && policy?.generalRole === 'editor',
    ),
    readerEmails: unique(policies.flatMap(emailsOf)),
    editorEmails: unique(policies.flatMap(editorsOf)),
  }
}

function sameAccess(left: DocumentData | undefined, right: StorageAccess): boolean {
  if (!left) return false
  return (Object.keys(right) as (keyof StorageAccess)[]).every(
    (key) => JSON.stringify(left[key] ?? null) === JSON.stringify(right[key] ?? null),
  )
}

/**
 * Recomputes `storageAccess/{boardId}` from the current sources in one transaction. `hint` is the
 * binding of the metadata document that triggered the call; it is used only for a board that has
 * no head, no share policy and no access document yet (a brand-new private board).
 */
export async function refreshStorageAccess(boardId: string, hint?: StorageBinding): Promise<StorageAccess | null> {
  const db = getFirestore()
  const accessRef = db.doc(`${STORAGE_ACCESS_COLLECTION}/${boardId}`)
  return db.runTransaction(async (tx: Transaction) => {
    const [head, share, existing] = await Promise.all([
      tx.get(db.doc(`sceneHeads/${boardId}`)),
      tx.get(db.doc(`boardShares/${boardId}`)),
      tx.get(accessRef),
    ])
    const fromDoc = (data: Doc): StorageBinding | null =>
      data?.ownerId ? { ownerId: String(data.ownerId), projectId: data.projectId ? String(data.projectId) : null } : null
    const binding = fromDoc(head.data()) ?? fromDoc(share.data()) ?? fromDoc(existing.data()) ?? hint ?? null
    const [projectMeta, boardMeta, projectShare] = binding?.projectId
      ? await Promise.all([
          tx.get(db.doc(`users/${binding.ownerId}/projects/${binding.projectId}`)),
          tx.get(db.doc(`users/${binding.ownerId}/projects/${binding.projectId}/boards/${boardId}`)),
          tx.get(db.doc(`projectShares/${binding.projectId}`)),
        ])
      : [undefined, undefined, undefined]
    const access = computeStorageAccess({
      binding,
      share: share.data(),
      projectMeta: projectMeta?.data(),
      boardMeta: boardMeta?.data(),
      projectShare: projectShare?.data(),
    })
    if (!access) {
      if (existing.exists) tx.delete(accessRef)
      return null
    }
    if (!sameAccess(existing.data(), access)) tx.set(accessRef, { ...access, updatedAt: FieldValue.serverTimestamp() })
    return access
  })
}

/**
 * Operator backfill: refreshes the access document of every board that has a head, and of every
 * board metadata document (boards opened before this collection existed have none).
 */
export async function backfillStorageAccess(options: { onProgress?: (boardId: string, access: StorageAccess | null) => void } = {}) {
  const db = getFirestore()
  const seen = new Set<string>()
  let failed = 0
  const one = async (boardId: string, hint?: StorageBinding) => {
    if (seen.has(boardId)) return
    seen.add(boardId)
    try {
      options.onProgress?.(boardId, await refreshStorageAccess(boardId, hint))
    } catch (error) {
      failed++
      console.warn('storage-access-backfill-failed', boardId, String(error))
    }
  }
  const heads = await db.collection('sceneHeads').select('ownerId').get()
  for (let index = 0; index < heads.docs.length; index += 10)
    await Promise.all(heads.docs.slice(index, index + 10).map((head) => one(head.id)))
  const boards = await db.collectionGroup('boards').select().get()
  for (const board of boards.docs) {
    const project = board.ref.parent.parent
    const user = project?.parent.parent
    if (!project || !user || project.parent.id !== 'projects' || user.parent.id !== 'users') continue
    await one(board.id, { ownerId: user.id, projectId: project.id })
  }
  return { boards: seen.size, failed }
}

/** Refreshes every board of a project (project metadata or project policy changed). */
export async function refreshProjectStorageAccess(projectId: string, ownerIds: Iterable<string>): Promise<number> {
  const db = getFirestore()
  const boardIds = new Map<string, StorageBinding>()
  for (const ownerId of new Set(ownerIds)) {
    if (!ownerId) continue
    const boards = await db.collection(`users/${ownerId}/projects/${projectId}/boards`).select().get()
    for (const board of boards.docs) boardIds.set(board.id, { ownerId, projectId })
  }
  // Boards whose policy names the project (including boards of other owners: their access does not
  // change, but refreshing is harmless and keeps one code path).
  const shares = await db.collection('boardShares').where('projectId', '==', projectId).select('ownerId').get()
  for (const share of shares.docs)
    if (!boardIds.has(share.id)) boardIds.set(share.id, { ownerId: String(share.data().ownerId ?? ''), projectId })
  const ids = [...boardIds.entries()]
  for (let index = 0; index < ids.length; index += 10)
    await Promise.all(ids.slice(index, index + 10).map(([boardId, hint]) => refreshStorageAccess(boardId, hint)))
  return ids.length
}
