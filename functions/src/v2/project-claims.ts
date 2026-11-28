/**
 * `projectClaims/{projectId}` = { ownerId, projectId, source, claimedAt }: the account that owns a
 * project id.
 *
 * Project ids are chosen by clients (random UUIDs) and `projectShares/{projectId}` is global, so
 * before this registry whoever called manageProject first for an id became its policy owner. Since
 * e625b70 a foreign policy can no longer grant or block board access, but a stranger who learned
 * the id of a project with no shared or saved boards could still publish the policy first, and the
 * real owner could then neither share nor delete the project.
 *
 * Rule: the first owner wins. The claim is created when the owner's private project document
 * (`users/{uid}/projects/{projectId}`) is created (claimProjectOnCreate below). Ids only become
 * public after that document exists: every board document requires its live parent project
 * (firestore.rules), and a board's id and project id are disclosed through boardShares, which the
 * board-metadata trigger creates afterwards. manageProject and createProjectBoard require the
 * claim (project-access.ts) and claim lazily, with the same conditions, when the trigger has not
 * run yet (or for projects created before the registry existed).
 *
 * A claim is created only when it is unambiguous for that owner: the owner's private project
 * exists, no `projectShares` document owned by someone else exists, and no other owner's
 * `boardShares` or `sceneHeads` use the id. Anything else (legacy squatter policies, collisions)
 * is left to the operator backfill (`backfillProjectClaims`, scripts/v2/backfill-project-claims.mjs),
 * which gives the claim to the owner whose private project document was created first.
 *
 * Claims are never moved or removed by functions (a deleted project keeps its claim, so the id
 * cannot be re-used by someone else). Clients can neither read nor write the collection
 * (firestore.rules).
 */
import { FieldValue, getFirestore, type Timestamp } from 'firebase-admin/firestore'
import { onDocumentCreated } from 'firebase-functions/v2/firestore'
import { firestoreFunctionRegion } from './params.js'

export const PROJECT_CLAIMS_COLLECTION = 'projectClaims'
export type ClaimSource = 'trigger' | 'callable' | 'backfill'
export type ClaimResult = {
  /** The claim owner after the call; null when no claim exists and none could be created. */
  ownerId: string | null
  created: boolean
  /** Why no claim was created for the requested owner. */
  reason?: 'no-project' | 'foreign-policy' | 'used-by-others'
}

const claimPath = (projectId: string) => `${PROJECT_CLAIMS_COLLECTION}/${projectId}`

/** The current claim owner of a project id, or null. */
export async function projectClaimOwner(projectId: string): Promise<string | null> {
  const claim = await getFirestore().doc(claimPath(projectId)).get()
  return claim.exists ? String(claim.data()?.ownerId ?? '') || null : null
}

/** Owners of boards (board policies and scene heads) that name this project id. */
async function projectIdUsers(projectId: string): Promise<Set<string>> {
  const db = getFirestore()
  const owners = new Set<string>()
  const results = await Promise.all(
    ['boardShares', 'sceneHeads'].map((collection) =>
      db.collection(collection).where('projectId', '==', projectId).select('ownerId').get(),
    ),
  )
  for (const result of results) for (const entry of result.docs) owners.add(String(entry.data().ownerId ?? ''))
  return owners
}

/**
 * Returns the claim owner of `projectId`, creating the claim for `ownerId` when none exists and it
 * is unambiguous (see the module comment). Idempotent; concurrent calls agree (create in a
 * transaction, first one wins).
 */
export async function claimProject(projectId: string, ownerId: string, source: ClaimSource): Promise<ClaimResult> {
  const db = getFirestore()
  const claimRef = db.doc(claimPath(projectId))
  const existing = await claimRef.get()
  if (existing.exists) return { ownerId: String(existing.data()?.ownerId ?? '') || null, created: false }
  // Outside the transaction: these queries would lock every board policy of the project.
  const users = await projectIdUsers(projectId)
  if ([...users].some((user) => user !== ownerId)) return { ownerId: null, created: false, reason: 'used-by-others' }
  return db.runTransaction(async (tx) => {
    const [claim, project, policy] = await Promise.all([
      tx.get(claimRef),
      tx.get(db.doc(`users/${ownerId}/projects/${projectId}`)),
      tx.get(db.doc(`projectShares/${projectId}`)),
    ])
    if (claim.exists) return { ownerId: String(claim.data()?.ownerId ?? '') || null, created: false }
    const declaredOwner = project.data()?.ownerId
    if (!project.exists || (declaredOwner != null && declaredOwner !== ownerId))
      return { ownerId: null, created: false, reason: 'no-project' as const }
    if (policy.exists && policy.data()?.ownerId !== ownerId)
      return { ownerId: null, created: false, reason: 'foreign-policy' as const }
    tx.create(claimRef, { ownerId, projectId, source, claimedAt: FieldValue.serverTimestamp() })
    return { ownerId, created: true }
  })
}

/** First owner wins: claim a project id as soon as its owner's private project document exists. */
export const claimProjectOnCreate = onDocumentCreated(
  { document: 'users/{ownerId}/projects/{projectId}', region: firestoreFunctionRegion, retry: true },
  async (event) => {
    const { ownerId, projectId } = event.params
    const result = await claimProject(projectId, ownerId, 'trigger')
    if (result.ownerId !== ownerId)
      console.warn('project-claim-not-created', { projectId, reason: result.reason ?? 'claimed-by-another-owner' })
  },
)

// ---------------------------------------------------------------------------------------------
// Operator backfill
// ---------------------------------------------------------------------------------------------

export type ProjectClaimBackfillEntry = {
  projectId: string
  status: 'claimed' | 'would-claim' | 'already-claimed' | 'no-owner' | 'failed'
  ownerId: string | null
  /** Every account with a private project document of this id (more than one: contested). */
  owners: string[]
  contested: boolean
  error?: string
}

/**
 * Creates the missing claim of every existing project id. The claim goes to the owner whose
 * private project document (`users/{uid}/projects/{projectId}`, whose declared ownerId is that
 * uid or absent) was created first: ids become public only after that document exists, so the
 * earliest one is the real owner unless the id leaked before the project was created. Existing
 * claims are never changed. Contested ids (more than one owner) are reported for review.
 * Dry run unless `apply`. `projectIds` limits the run to those ids.
 */
export async function backfillProjectClaims(
  options: { apply?: boolean; projectIds?: string[]; onEntry?: (entry: ProjectClaimBackfillEntry) => void } = {},
) {
  const db = getFirestore()
  const only = options.projectIds?.length ? new Set(options.projectIds) : null
  const candidates = new Map<string, { ownerId: string; createdAt: number }[]>()
  const projects = await db.collectionGroup('projects').select('ownerId').get()
  for (const project of projects.docs) {
    const user = project.ref.parent.parent
    if (!user || user.parent.id !== 'users' || project.ref.parent.id !== 'projects') continue
    if (only && !only.has(project.id)) continue
    const declaredOwner = project.data().ownerId
    if (declaredOwner != null && declaredOwner !== user.id) continue
    const createdAt = (project.createTime as Timestamp | undefined)?.toMillis() ?? Number.MAX_SAFE_INTEGER
    const list = candidates.get(project.id) ?? []
    list.push({ ownerId: user.id, createdAt })
    candidates.set(project.id, list)
  }
  for (const projectId of only ?? []) if (!candidates.has(projectId)) candidates.set(projectId, [])

  const totals = { projects: 0, claimed: 0, wouldClaim: 0, alreadyClaimed: 0, noOwner: 0, contested: 0, failed: 0 }
  const entries: ProjectClaimBackfillEntry[] = []
  const one = async (projectId: string, list: { ownerId: string; createdAt: number }[]) => {
    const ranked = [...list].sort((a, b) => a.createdAt - b.createdAt || a.ownerId.localeCompare(b.ownerId))
    const owners = ranked.map((entry) => entry.ownerId)
    const base = { projectId, owners, contested: owners.length > 1 }
    let entry: ProjectClaimBackfillEntry
    try {
      const claimRef = db.doc(claimPath(projectId))
      const current = await claimRef.get()
      if (current.exists) entry = { ...base, status: 'already-claimed', ownerId: String(current.data()?.ownerId ?? '') }
      else if (!ranked.length) entry = { ...base, status: 'no-owner', ownerId: null }
      else if (!options.apply) entry = { ...base, status: 'would-claim', ownerId: ranked[0].ownerId }
      else {
        const winner = ranked[0].ownerId
        const ownerId = await db.runTransaction(async (tx) => {
          const claim = await tx.get(claimRef)
          if (claim.exists) return String(claim.data()?.ownerId ?? '')
          tx.create(claimRef, { ownerId: winner, projectId, source: 'backfill', claimedAt: FieldValue.serverTimestamp() })
          return null
        })
        entry = ownerId === null ? { ...base, status: 'claimed', ownerId: winner } : { ...base, status: 'already-claimed', ownerId }
      }
    } catch (error) {
      entry = { ...base, status: 'failed', ownerId: null, error: String(error) }
    }
    totals.projects++
    if (entry.contested) totals.contested++
    if (entry.status === 'claimed') totals.claimed++
    else if (entry.status === 'would-claim') totals.wouldClaim++
    else if (entry.status === 'already-claimed') totals.alreadyClaimed++
    else if (entry.status === 'no-owner') totals.noOwner++
    else totals.failed++
    entries.push(entry)
    options.onEntry?.(entry)
  }
  const ids = [...candidates.entries()]
  for (let index = 0; index < ids.length; index += 10)
    await Promise.all(ids.slice(index, index + 10).map(([projectId, list]) => one(projectId, list)))
  return { ...totals, entries }
}
