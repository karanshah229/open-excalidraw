/**
 * Sharing policies: `boardShares/{id}` and `projectShares/{id}` are the authoritative,
 * server-written policies, and everything derived from them lives here: the RTDB access mirror,
 * the PII-free share views, storage access, and the two-phase policy write the callables use.
 */
import { getDatabase } from 'firebase-admin/database'
import { getFirestore, type DocumentReference, type QueryDocumentSnapshot, type Transaction } from 'firebase-admin/firestore'
import { HttpsError } from 'firebase-functions/v2/https'
import { refreshProjectStorageAccess, refreshStorageAccess } from '../v2/storage-access.js'
import { fail, SHARE_ROLES, timestamp, type Policy, type PolicyKind } from './request.js'

export function accessProjection(policy: Policy): Policy {
  const emails = Object.keys(policy.collaborators ?? {}).filter((email) => policy.invitedEmails?.includes(email))
  return {
    version: Number(policy.accessRevision ?? 0) * 2 + (policy.pending ? 0 : 1),
    ownerId: policy.ownerId ?? '',
    projectId: policy.projectId ?? '',
    inheritProjectAccess: policy.inheritProjectAccess !== false,
    blocked: Boolean(policy.deletedAt || policy.pending),
    ownerActive: !policy.deletedAt,
    publicRead: policy.generalAccess === 'anyone_with_link',
    publicWrite: policy.generalAccess === 'anyone_with_link' && policy.generalRole === 'editor',
    // Strings avoid invalid RTDB email keys; delimiters make membership exact.
    readerEmails: `|${emails.join('|')}|`,
    editorEmails: `|${emails.filter((email) => policy.collaborators[email].role === 'editor').join('|')}|`,
  }
}

/** Writes the RTDB mirror (RTDB rules cannot query Firestore); never moves it to an older revision. */
async function mirrorPolicy(kind: PolicyKind, targetId: string, policy: Policy) {
  const projection = accessProjection(policy)
  await getDatabase()
    .ref(`${kind}Access/${targetId}`)
    .transaction((current) => {
      // Callables and repair triggers may mirror the same revision concurrently.
      if (current && Number(current.version ?? -1) > projection.version) return
      if (current && Object.entries(projection).every(([key, value]) => current[key] === value)) return
      return projection
    })
}

export async function mirrorCurrentPolicy(kind: PolicyKind, targetId: string) {
  const snapshot = await getFirestore().doc(`${kind}Shares/${targetId}`).get()
  if (snapshot.exists) await mirrorPolicy(kind, targetId, snapshot.data()!)
}

/** Deep equality of plain JSON-like values. */
export function same(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false
  const keys = Object.keys(left)
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && same((left as Policy)[key], (right as Policy)[key]))
  )
}

/**
 * Clients other than the owner cannot read the policies. Everyone with access reads a PII-free
 * view instead, plus their own member record. Allowlist, so future policy fields are private by
 * default.
 */
export const shareViewCollection = { board: 'boardShareViews', project: 'projectShareViews' } as const
const publicPolicyFields = [
  'boardId',
  'projectId',
  'name',
  'boardName',
  'ownerId',
  'ownerName',
  'ownerPhotoURL',
  'sceneId',
  'createdAt',
  'updatedAt',
  'generalAccess',
  'generalRole',
  'inheritProjectAccess',
  'accessRevision',
  'pending',
  'deletedAt',
  'active',
]
export function publicPolicyView(policy: Policy): Policy {
  const view: Policy = {}
  for (const field of publicPolicyFields) if (policy[field] !== undefined) view[field] = policy[field]
  return view
}

/**
 * Document IDs cannot contain `/` or be reserved `__x__` names; such legacy entries keep working
 * through rules but get no client-visible member record.
 */
const isMemberKey = (email: unknown): email is string =>
  typeof email === 'string' && email !== '' && !email.includes('/') && !/^__.*__$/.test(email) && email !== '.' && email !== '..'

/** One record per effective invitee, matching `policyRole`: listed in `invitedEmails`, role defaults to viewer. */
export function policyMembers(policy: Policy): Record<string, Policy> {
  const members: Record<string, Policy> = {}
  for (const email of ((policy.invitedEmails ?? []) as unknown[]).filter(isMemberKey)) {
    const collaborator = policy.collaborators?.[email]
    members[email] = {
      email,
      role: SHARE_ROLES.includes(collaborator?.role) ? collaborator.role : 'viewer',
      ...(collaborator?.addedAt ? { addedAt: collaborator.addedAt } : {}),
    }
  }
  return members
}

function writeMembers(tx: Transaction, viewRef: DocumentReference, existing: QueryDocumentSnapshot[], next: Record<string, Policy>) {
  const current = new Map(existing.map((member) => [member.id, member]))
  for (const [email, member] of current) if (!next[email]) tx.delete(member.ref)
  for (const [email, member] of Object.entries(next))
    if (!same(current.get(email)?.data(), member)) tx.set(viewRef.collection('members').doc(email), member)
}

function writeView(tx: Transaction, viewRef: DocumentReference, current: Policy | undefined, next: Policy) {
  if (!current || !same(current, next)) tx.set(viewRef, next)
}

/** A share view and its member records as a transaction read them (reads come before writes). */
export type PolicyViewState = { viewRef: DocumentReference; view: Policy | undefined; members: QueryDocumentSnapshot[] }

export async function readPolicyView(tx: Transaction, kind: PolicyKind, targetId: string): Promise<PolicyViewState> {
  const viewRef = getFirestore().doc(`${shareViewCollection[kind]}/${targetId}`)
  const [view, members] = await Promise.all([tx.get(viewRef), tx.get(viewRef.collection('members'))])
  return { viewRef, view: view.data(), members: members.docs }
}

/** Writes the view of `policy` (none: removes the view) where it differs from `state`. */
export function writePolicyView(tx: Transaction, state: PolicyViewState, policy: Policy | undefined) {
  if (policy) writeView(tx, state.viewRef, state.view, publicPolicyView(policy))
  else if (state.view) tx.delete(state.viewRef)
  writeMembers(tx, state.viewRef, state.members, policy ? policyMembers(policy) : {})
}

/** Idempotently rewrites the PII-free view and member records from the current authoritative policy. */
export async function syncPolicyView(kind: PolicyKind, targetId: string) {
  const db = getFirestore()
  const mainRef = db.doc(`${kind}Shares/${targetId}`)
  await db.runTransaction(async (tx) => {
    const [main, view] = await Promise.all([tx.get(mainRef), readPolicyView(tx, kind, targetId)])
    writePolicyView(tx, view, main.data())
  })
}

/**
 * Storage authorizes from storageAccess/*: refresh it before a callable returns, so a revoked
 * reader loses Storage access when the callable answers (the write triggers repair any failure).
 */
async function refreshAccess(kind: PolicyKind, targetId: string, ownerId: string) {
  if (kind === 'board') await refreshStorageAccess(targetId)
  else await refreshProjectStorageAccess(targetId, [ownerId])
}

export type PolicyWriteOptions = {
  /** The policy to start from when none exists yet. */
  initial?: Policy
  /** The caller, when only the owner may make this change. */
  actor?: { uid: string; email?: string }
  /** The access revision the caller saw (optimistic concurrency). */
  expectedRevision?: number
}

function assertMayWrite(data: Policy, patch: Policy, ownerId: string, actor: PolicyWriteOptions['actor']) {
  if (data.ownerId && data.ownerId !== ownerId) fail('Project ownership changed.')
  // Only the owner may re-share or delete; link and invited editors may not manage the item.
  if (actor && actor.uid !== ownerId) fail('Only the project owner can manage this project.')
  if (data.deletedAt && !patch.deletedAt) fail('This item was deleted.')
}

/** A board policy registered moments ago (revision 1, private): a client that saw none expects revision 0. */
const justRegistered = (kind: PolicyKind, data: Policy, expected: number) =>
  kind === 'board' &&
  expected === 0 &&
  data.accessRevision === 1 &&
  data.generalAccess === 'restricted' &&
  data.generalRole === 'viewer' &&
  data.inheritProjectAccess !== false &&
  !data.invitedEmails?.length &&
  !Object.keys(data.collaborators ?? {}).length

function assertExpectedRevision(kind: PolicyKind, data: Policy, expected: number | undefined) {
  if (expected == null) return
  if (!Number.isSafeInteger(expected) || expected < 0) throw new HttpsError('invalid-argument', 'Invalid access revision.')
  if (expected !== Number(data.accessRevision ?? 0) && !justRegistered(kind, data, expected))
    throw new HttpsError('aborted', 'Sharing changed. Refresh permissions and retry.')
}

/** Second phase: mirror the pending policy, clear `pending` if the revision is unchanged, mirror again. */
async function commitPending(kind: PolicyKind, targetId: string, ref: DocumentReference, pending: Policy): Promise<Policy> {
  await mirrorPolicy(kind, targetId, pending)
  const committed = await getFirestore().runTransaction(async (tx) => {
    const current = await tx.get(ref)
    if (current.data()?.accessRevision !== pending.accessRevision)
      throw new HttpsError('aborted', 'Sharing changed. Reload and retry.')
    tx.update(ref, { pending: false })
    return { ...current.data()!, pending: false }
  })
  await mirrorPolicy(kind, targetId, committed)
  return committed
}

/**
 * Applies `patch` to a policy in two phases (pending, then committed), so the RTDB mirror never
 * grants more than the committed policy. An unchanged committed policy is returned as it is.
 * Readers see the result right away (view, storage access); the write triggers repair any failure.
 */
export async function mutatePolicy(
  kind: PolicyKind,
  targetId: string,
  ownerId: string,
  patch: Policy,
  options: PolicyWriteOptions = {},
): Promise<Policy> {
  const db = getFirestore()
  const ref = db.doc(`${kind}Shares/${targetId}`)
  const written = await db.runTransaction(async (tx) => {
    const current = await tx.get(ref)
    const data = current.data() ?? options.initial ?? {}
    assertMayWrite(data, patch, ownerId, options.actor)
    if (current.exists && !data.pending && Object.entries(patch).every(([key, value]) => same(data[key], value)))
      return data
    assertExpectedRevision(kind, data, options.expectedRevision)
    // Replace maps, never recursively merge omitted collaborators.
    const next = { ...data, ...patch, ownerId, accessRevision: Number(data.accessRevision ?? 0) + 1, pending: true, updatedAt: timestamp() }
    tx.set(ref, next)
    return next
  })
  const policy = written.pending ? await commitPending(kind, targetId, ref, written) : written
  await syncPolicyView(kind, targetId)
  await refreshAccess(kind, targetId, ownerId)
  return policy
}
