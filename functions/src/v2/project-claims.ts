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
import { FieldValue, getFirestore, type DocumentSnapshot, type QueryDocumentSnapshot, type Timestamp } from 'firebase-admin/firestore'
import { onDocumentCreated } from 'firebase-functions/v2/firestore'
import { inBatches, ownerOfProject } from './iterate.js'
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
/** The owner recorded in an existing claim document (null when it names none). */
const claimOwner = (claim: DocumentSnapshot) => String(claim.data()?.ownerId ?? '') || null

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
  if (existing.exists) return { ownerId: claimOwner(existing), created: false }
  // Outside the transaction: these queries would lock every board policy of the project.
  const users = await projectIdUsers(projectId)
  if ([...users].some((user) => user !== ownerId)) return { ownerId: null, created: false, reason: 'used-by-others' }
  return db.runTransaction(async (tx) => {
    const [claim, project, policy] = await Promise.all([
      tx.get(claimRef),
      tx.get(db.doc(`users/${ownerId}/projects/${projectId}`)),
      tx.get(db.doc(`projectShares/${projectId}`)),
    ])
    if (claim.exists) return { ownerId: claimOwner(claim), created: false }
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

type OwnerCandidate = { ownerId: string; createdAt: number }
type BackfillOptions = { apply?: boolean; projectIds?: string[]; onEntry?: (entry: ProjectClaimBackfillEntry) => void }

/** The owner of a private project document (declared ownerId that uid or absent), or null. */
function candidateOwner(project: QueryDocumentSnapshot, only: Set<string> | null): string | null {
  const ownerId = ownerOfProject(project.ref)
  const declaredOwner = project.data().ownerId
  if (only && !only.has(project.id)) return null
  return declaredOwner == null || declaredOwner === ownerId ? ownerId : null
}

/**
 * Every owner of a private project document per project id (whose declared ownerId is that uid or
 * absent), earliest document first. `only`: just these ids (each listed even without an owner).
 */
async function ownerCandidates(only: Set<string> | null): Promise<Map<string, OwnerCandidate[]>> {
  const candidates = new Map<string, OwnerCandidate[]>()
  const projects = await getFirestore().collectionGroup('projects').select('ownerId').get()
  for (const project of projects.docs) {
    const ownerId = candidateOwner(project, only)
    if (!ownerId) continue
    const createdAt = (project.createTime as Timestamp | undefined)?.toMillis() ?? Number.MAX_SAFE_INTEGER
    candidates.set(project.id, [...(candidates.get(project.id) ?? []), { ownerId, createdAt }])
  }
  for (const projectId of only ?? []) if (!candidates.has(projectId)) candidates.set(projectId, [])
  for (const list of candidates.values()) list.sort((a, b) => a.createdAt - b.createdAt || a.ownerId.localeCompare(b.ownerId))
  return candidates
}

/** Creates the claim for `winner` unless one exists; returns the existing owner, or null when created. */
function createClaim(projectId: string, winner: string): Promise<string | null> {
  const db = getFirestore()
  const claimRef = db.doc(claimPath(projectId))
  return db.runTransaction(async (tx) => {
    const claim = await tx.get(claimRef)
    if (claim.exists) return String(claim.data()?.ownerId ?? '')
    tx.create(claimRef, { ownerId: winner, projectId, source: 'backfill', claimedAt: FieldValue.serverTimestamp() })
    return null
  })
}

async function backfillOne(projectId: string, ranked: OwnerCandidate[], apply: boolean): Promise<ProjectClaimBackfillEntry> {
  const owners = ranked.map((entry) => entry.ownerId)
  const base = { projectId, owners, contested: owners.length > 1 }
  try {
    const current = await getFirestore().doc(claimPath(projectId)).get()
    if (current.exists) return { ...base, status: 'already-claimed', ownerId: String(current.data()?.ownerId ?? '') }
    if (!owners.length) return { ...base, status: 'no-owner', ownerId: null }
    if (!apply) return { ...base, status: 'would-claim', ownerId: owners[0] }
    const existing = await createClaim(projectId, owners[0])
    return existing === null ? { ...base, status: 'claimed', ownerId: owners[0] } : { ...base, status: 'already-claimed', ownerId: existing }
  } catch (error) {
    return { ...base, status: 'failed', ownerId: null, error: String(error) }
  }
}

const TOTAL_KEYS = {
  claimed: 'claimed',
  'would-claim': 'wouldClaim',
  'already-claimed': 'alreadyClaimed',
  'no-owner': 'noOwner',
  failed: 'failed',
} as const

/**
 * Creates the missing claim of every existing project id. The claim goes to the owner whose
 * private project document was created first: ids become public only after that document exists,
 * so the earliest one is the real owner unless the id leaked before the project was created.
 * Existing claims are never changed. Contested ids (more than one owner) are reported for review.
 * Dry run unless `apply`. `projectIds` limits the run to those ids.
 */
export async function backfillProjectClaims(options: BackfillOptions = {}) {
  const only = options.projectIds?.length ? new Set(options.projectIds) : null
  const totals = { projects: 0, claimed: 0, wouldClaim: 0, alreadyClaimed: 0, noOwner: 0, contested: 0, failed: 0 }
  const entries: ProjectClaimBackfillEntry[] = []
  await inBatches([...(await ownerCandidates(only)).entries()], 10, async ([projectId, ranked]) => {
    const entry = await backfillOne(projectId, ranked, Boolean(options.apply))
    totals.projects++
    if (entry.contested) totals.contested++
    totals[TOTAL_KEYS[entry.status]]++
    entries.push(entry)
    options.onEntry?.(entry)
  })
  return { ...totals, entries }
}
