import { doc, getDoc, onSnapshot } from 'firebase/firestore'
import { projectService, type ProjectPolicy } from './project-service'
import { getFirebaseAuth, getFirestoreDb } from '../../lib/firebase'
import { workspaceStore, workspaceValue } from '../workspace/workspace-api'
import type { BoardScene } from '@agentic-whiteboard/storage'
import type { SceneFile } from '../board-core/board-session'
import { loadV2Scene, watchV2Scene } from '../scenes/scene-reader-v2'

export type ShareAccessLevel = 'restricted' | 'anyone_with_link'
export type ShareRole = 'viewer' | 'editor' | 'presentation'

export interface BoardCollaborator {
  email: string
  role: ShareRole
  addedAt: string
}

export interface BoardShareConfig {
  boardId: string
  projectId?: string
  inheritProjectAccess?: boolean
  effectiveRole?: 'owner' | ShareRole | null
  boardName: string
  ownerId: string
  ownerName: string
  ownerEmail?: string
  ownerPhotoURL?: string
  generalAccess: ShareAccessLevel
  generalRole: ShareRole
  invitedEmails: string[]
  collaborators: Record<string, BoardCollaborator>
  /** Hydrated by the share reader: the committed head scene. */
  scene?: BoardScene
  sceneRevisionId?: string
  createdAt: string
  updatedAt: string
  accessRevision?: number
  projectPolicy?: ProjectPolicy
  projectRole?: 'owner' | ShareRole | null
}
type SharedBoardResult = { status: 'allowed' | 'restricted' | 'not-found'; config?: BoardShareConfig }
const sharedBoardReadsInFlight = new Map<string, Promise<SharedBoardResult>>()

/** Matches the strongest grant used when opening a shared board. */
export function policyRole(
  policy?: ProjectPolicy & { ownerId?: string; pending?: boolean; deletedAt?: unknown },
  user = getFirebaseAuth()?.currentUser,
): 'owner' | ShareRole | null {
  if (!policy || policy.deletedAt) return null
  if (user?.uid && policy.ownerId === user.uid) return 'owner'
  if (policy.pending) return null
  const email = user?.emailVerified ? user.email?.trim().toLowerCase() : undefined
  const publicRole = policy.generalAccess === 'anyone_with_link' ? (policy.generalRole ?? 'viewer') : null
  const invited =
    email && policy.invitedEmails?.includes(email) ? (policy.collaborators?.[email]?.role ?? 'viewer') : null
  return strongestRole(publicRole, invited || null)
}
export function strongestRole(a: 'owner' | ShareRole | null, b: 'owner' | ShareRole | null) {
  const rank = { owner: 4, editor: 3, viewer: 2, presentation: 1 }
  return a && (!b || rank[a] >= rank[b]) ? a : b
}

async function getDocWithTimeout<T>(docRef: any, timeoutMs = 3000): Promise<T> {
  return Promise.race([
    getDoc(docRef) as Promise<T>,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Firestore getDoc timeout')), timeoutMs)),
  ])
}

type SharePolicyKind = 'board' | 'project'
const policyCollection: Record<SharePolicyKind, string> = { board: 'boardShares', project: 'projectShares' }
const policyViewCollection: Record<SharePolicyKind, string> = { board: 'boardShareViews', project: 'projectShareViews' }

type SettledRead = { snapshot: any; error: unknown }
const settle = (read: Promise<any>): Promise<SettledRead> =>
  read.then(
    (snapshot) => ({ snapshot, error: null }),
    (error: unknown) => ({ snapshot: null, error }),
  )
const verifiedEmail = (user: { emailVerified?: boolean; email?: string | null } | null | undefined) =>
  user?.emailVerified ? user.email?.trim().toLowerCase() : undefined

/**
 * The owner-only policy document. `undefined`: fall back to the view (the full read was denied or
 * empty while a view exists); `null`: no policy at all.
 */
async function ownerPolicy(pending: Promise<SettledRead>, viewExists: boolean) {
  const read = await pending
  if (read.error && !viewExists) throw read.error
  if (!read.error && read.snapshot?.exists()) return read.snapshot.data() as Record<string, any>
  return viewExists ? undefined : null
}

/** The email-free view plus the caller's own member record, in the `BoardShareConfig` shape. */
function viewWithOwnMembership(data: Record<string, any> | undefined, member: any, email: string | undefined) {
  const record = member?.exists() ? (member.data() as { role?: ShareRole; addedAt?: string }) : undefined
  const own = record && email ? { email, role: record.role ?? 'viewer', addedAt: record.addedAt ?? '' } : undefined
  return {
    ...data,
    invitedEmails: own ? [own.email] : [],
    collaborators: own ? { [own.email]: own } : {},
  }
}

/**
 * Reads a sharing policy without exposing other people's emails.
 *
 * `boardShares` / `projectShares` hold invitee and owner emails and are readable
 * only by the owner. Everyone else reads the server-maintained view, which has
 * no emails, plus their own member record (keyed by their verified email). The
 * result keeps the `BoardShareConfig` shape: a non-owner sees only their own
 * entry in `invitedEmails` / `collaborators`, so role checks keep working.
 * Throws Firestore `permission-denied` when the caller has no access; returns
 * null when no policy exists.
 *
 * `expectOwner`: the caller probably owns the policy (its board is in the caller's own
 * workspace), so the owner-only document is read together with the view instead of after it.
 * The answer is the same; a denied early read is ignored unless the view is missing.
 * `onView`: called with the view (null when missing) as soon as it arrives, before an owner's
 * full read, so the caller can start reads that depend on it (the parent project's policy).
 */
export async function readSharePolicy(
  kind: SharePolicyKind,
  id: string,
  options: { expectOwner?: boolean; onView?: (view: Record<string, any> | null) => void } = {},
): Promise<Record<string, any> | null> {
  const db = getFirestoreDb()
  if (!db) return null
  const user = getFirebaseAuth()?.currentUser
  const email = verifiedEmail(user)
  const readFull = () => settle(getDocWithTimeout<any>(doc(db, policyCollection[kind], id)))
  const early = options.expectOwner ? readFull() : null
  const [view, member] = await Promise.all([
    getDocWithTimeout<any>(doc(db, policyViewCollection[kind], id)),
    email ? getDoc(doc(db, policyViewCollection[kind], id, 'members', email)).catch(() => null) : Promise.resolve(null),
  ])
  const viewExists = view.exists()
  options.onView?.(viewExists ? (view.data() ?? null) : null)
  // Owners read the full policy. A missing view means it was not backfilled yet; the
  // authoritative document then answers (owner-only once rules hide it).
  if (!viewExists || (user?.uid && view.data()?.ownerId === user.uid)) {
    const full = await ownerPolicy(early ?? readFull(), viewExists)
    if (full !== undefined) return full
  }
  return viewWithOwnMembership(view.data(), member, email)
}

const policyCache = new Map<string, BoardShareConfig>()
const policyUser = () => getFirebaseAuth()?.currentUser?.uid ?? 'local-user'
const policyKey = (id: string, uid = policyUser()) => `${uid}:${id}`

export const sharingService = {
  cachedShareConfig(boardId: string) {
    return policyCache.get(policyKey(boardId))
  },
  rememberShareConfig(config: BoardShareConfig, expectedUser = policyUser()) {
    const { scene: _scene, ...policy } = config
    if (expectedUser === policyUser()) policyCache.set(policyKey(config.boardId, expectedUser), policy)
    return policy
  },
  async getShareConfig(
    boardId: string,
    fallback?: {
      boardName?: string
      ownerId?: string
      ownerName?: string
      ownerEmail?: string
      ownerPhotoURL?: string
      scene?: BoardScene
    },
  ): Promise<BoardShareConfig> {
    const requestUser = policyUser()
    const db = getFirestoreDb()
    if (db) {
      const policy = await readSharePolicy('board', boardId)
      if (policy) {
        const data = workspaceValue(policy) as BoardShareConfig
        if (
          (!data.scene?.elements || data.scene.elements.length === 0) &&
          fallback?.scene?.elements &&
          fallback.scene.elements.length > 0
        ) {
          data.scene = fallback.scene
        }
        return sharingService.rememberShareConfig(data, requestUser)
      }
    }

    // Default restricted configuration
    const defaultConfig: BoardShareConfig = {
      boardId,
      projectId: (await workspaceStore.loadBoard(boardId))?.projectId,
      boardName: fallback?.boardName ?? 'Untitled',
      ownerId: fallback?.ownerId ?? 'local-user',
      ownerName: fallback?.ownerName ?? 'User',
      ownerEmail: fallback?.ownerEmail,
      ownerPhotoURL: fallback?.ownerPhotoURL,
      generalAccess: 'restricted',
      generalRole: 'viewer',
      invitedEmails: [],
      collaborators: {},
      scene: fallback?.scene,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }

    return sharingService.rememberShareConfig(defaultConfig, requestUser)
  },

  async saveShareConfig(
    config: BoardShareConfig,
    _options?: { workspaceFlushed?: boolean },
  ): Promise<BoardShareConfig> {
    // The scene is not part of the policy (v2: it lives only in sceneHeads + Storage); the server
    // drops `scene` from the payload, so none is read or sent here.
    // Legacy local workspaces used the placeholder owner `local-user`. A new
    // share must be claimed by the signed-in Firebase identity before rules
    // permit it; never persist that placeholder as a cloud owner.
    const authenticatedOwnerId = getFirebaseAuth()?.currentUser?.uid
    const ownerId = config.ownerId === 'local-user' && authenticatedOwnerId ? authenticatedOwnerId : config.ownerId
    const normalizedConfig: BoardShareConfig = {
      ...config,
      ownerId,
      updatedAt: new Date().toISOString(),
      invitedEmails: Array.from(new Set(config.invitedEmails.map((e) => e.trim().toLowerCase()))),
    }

    const db = getFirestoreDb()
    if (db) {
      const local = await workspaceStore.loadBoard(config.boardId)
      const projectId = config.projectId ?? local?.projectId
      if (!projectId) throw new Error('Board ownership could not be verified. Reload the board.')

      const {
        scene: _scene,
        projectPolicy: _parent,
        projectRole: _role,
        effectiveRole: _effective,
        ...policy
      } = normalizedConfig
      const result = await projectService.boardAccess(config.boardId, projectId, 'share', policy)
      const committed = { ...normalizedConfig, ...result.policy }
      sharingService.rememberShareConfig(committed, authenticatedOwnerId ?? 'local-user')
      return committed
    }
    return normalizedConfig
  },

  /**
   * Live share view of a board (presentation page, Present role): re-reads the
   * policy and the committed scene (head and pending deltas) whenever the board
   * policy, the inherited project policy, the scene head or a delta changes. Denied reads report `onError`
   * and retry with backoff (a grant can arrive later).
   */
  subscribeToSharedBoard(
    boardId: string,
    onUpdate: (config: BoardShareConfig) => void,
    onError?: (error: any) => void,
  ): () => void {
    const db = getFirestoreDb()
    if (!db) return () => {}
    let generation = 0
    let knownFiles: BoardScene['files'] = {}
    let hydration = Promise.resolve()
    let disposed = false
    let boardUnsubscribe: (() => void) | undefined
    let sceneUnsubscribe: (() => void) | undefined
    let parentUnsubscribe: (() => void) | undefined
    let parentId: string | undefined
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    let retryAttempt = 0
    const scheduleRetry = () => {
      if (disposed || retryTimer) return
      retryTimer = setTimeout(
        () => {
          retryTimer = undefined
          refresh()
        },
        Math.min(250 * 2 ** retryAttempt++, 5000),
      )
    }
    // Firestore terminates a denied listener: drop it so the next successful read reattaches it.
    const denied = (error: any) => {
      if (disposed) return
      generation++
      onError?.(error)
      scheduleRetry()
    }
    const attach = () => {
      boardUnsubscribe ??= onSnapshot(
        doc(db, policyViewCollection.board, boardId),
        () => refresh(),
        (error) => {
          boardUnsubscribe = undefined
          denied(error)
        },
      )
      // The head and its pending deltas (delta saves): a new delta changes the scene without a new head.
      sceneUnsubscribe ??= watchV2Scene(
        boardId,
        () => refresh(),
        (error) => {
          // One of the two listeners was terminated: drop both, so the next attach starts them again.
          sceneUnsubscribe?.()
          sceneUnsubscribe = undefined
          denied(error)
        },
      )
    }
    const refresh = () => {
      if (disposed) return
      const current = ++generation
      hydration = hydration
        .catch(() => {})
        .then(async () => {
          if (disposed || current !== generation) return
          const result = await sharingService.getSharedBoard(boardId, knownFiles)
          // Image bytes are immutable: keep them for later reads.
          knownFiles = { ...knownFiles, ...result.config?.scene?.files }
          if (disposed || current !== generation) return
          if (result.status !== 'allowed' || !result.config) {
            onError?.({ code: 'permission-denied' })
            scheduleRetry()
            return
          }
          retryAttempt = 0
          if (retryTimer) clearTimeout(retryTimer)
          retryTimer = undefined
          onUpdate(result.config)
          attach()
          if (
            result.config.projectId &&
            result.config.projectRole &&
            (parentId !== result.config.projectId || !parentUnsubscribe)
          ) {
            parentUnsubscribe?.()
            parentId = result.config.projectId
            parentUnsubscribe = onSnapshot(
              doc(db, policyViewCollection.project, parentId),
              () => refresh(),
              () => {
                parentUnsubscribe = undefined
                // A direct board grant can survive loss of project membership.
                // Reauthorize the board rather than treating the parent as its ACL.
                scheduleRetry()
              },
            )
          }
        })
        .catch((error) => {
          if (disposed || current !== generation) return
          onError?.(error)
          scheduleRetry()
        })
    }
    attach()
    return () => {
      disposed = true
      generation++
      if (retryTimer) clearTimeout(retryTimer)
      boardUnsubscribe?.()
      sceneUnsubscribe?.()
      parentUnsubscribe?.()
    }
  },

  /** The board's policy with the caller's effective role and, when allowed, the committed head scene. */
  async getSharedBoard(boardId: string, knownFiles: BoardScene['files'] = {}): Promise<SharedBoardResult> {
    const key = `${policyUser()}:${boardId}`
    const existing = sharedBoardReadsInFlight.get(key)
    if (existing) return existing
    const pending = readSharedBoard(boardId, knownFiles)
    sharedBoardReadsInFlight.set(key, pending)
    try {
      return await pending
    } finally {
      if (sharedBoardReadsInFlight.get(key) === pending) sharedBoardReadsInFlight.delete(key)
    }
  },
}

const isPermissionDenied = (error: any) =>
  error?.code === 'permission-denied' || error?.code === 'functions/permission-denied'

/** The board policy, `'restricted'` when the caller may not read it, null when there is none. */
async function readBoardPolicy(boardId: string): Promise<BoardShareConfig | 'restricted' | null> {
  try {
    const policy = await readSharePolicy('board', boardId)
    return policy ? (workspaceValue(policy) as BoardShareConfig) : null
  } catch (error) {
    if (isPermissionDenied(error)) return 'restricted'
    throw error
  }
}

type ParentPolicy = ProjectPolicy & { ownerId?: string; pending?: boolean; deletedAt?: unknown }

/** Fills in the parent project's policy and the caller's inherited and effective roles. */
async function resolveRoles(config: BoardShareConfig) {
  const parent = config.projectId
    ? ((await readSharePolicy('project', config.projectId).catch(() => null)) as ParentPolicy | null)
    : null
  config.projectPolicy = parent ?? undefined
  const inheritedRole = config.inheritProjectAccess === false ? null : policyRole(parent ?? undefined)
  config.projectRole = inheritedRole
  config.effectiveRole = strongestRole(policyRole(config), inheritedRole)
}

async function readSharedBoard(boardId: string, knownFiles: BoardScene['files']): Promise<SharedBoardResult> {
  if (!getFirestoreDb()) return { status: 'not-found' }
  const requestUser = policyUser()
  const config = await readBoardPolicy(boardId)
  if (config === 'restricted') return { status: 'restricted' }
  if (!config) return { status: 'not-found' }

  // Start the scene read while the project policy is fetched. Rules enforce
  // access to the head independently, so bytes are never trusted solely
  // because a client-side policy lookup is pending.
  const sceneRead = loadV2Scene(boardId, knownFiles as Record<string, SceneFile>).then(
    (loaded) => ({ ok: true as const, loaded }),
    (error: unknown) => ({ ok: false as const, error }),
  )
  await resolveRoles(config)
  if (!config.effectiveRole) return { status: 'restricted' }
  sharingService.rememberShareConfig(config, requestUser)

  const read = await sceneRead
  if (!read.ok) {
    if (isPermissionDenied(read.error)) return { status: 'restricted' }
    throw read.error
  }
  const loaded = read.loaded
  config.scene = loaded
    ? {
        elements: loaded.scene.elements as unknown as BoardScene['elements'],
        appState: { ...loaded.scene.appState } as BoardScene['appState'],
        files: loaded.scene.files as BoardScene['files'],
      }
    : undefined
  config.sceneRevisionId = loaded ? `v2:${loaded.head.revision}` : undefined
  return { status: 'allowed', config }
}
