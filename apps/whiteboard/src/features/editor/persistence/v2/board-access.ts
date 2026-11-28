/**
 * v2 board access, before a `BoardSession` exists: who may open the board, in which role, with
 * which metadata, and whether its scene lives in the cloud or only on this device. Never reads or
 * writes scene content (the open path's head and object reads are in board-open.ts).
 *
 * Board metadata (name, project, owner) and sharing stay where they were (workspace store,
 * `users/{uid}/projects/*`, `boardShares`/`projectShares`); only the scene moved to `sceneHeads` +
 * Storage (ADR 008).
 */
import type { BoardDocument, Project } from '@agentic-whiteboard/storage'
import { doc, getDoc } from 'firebase/firestore'
import { getFirebaseAuth, getFirestoreDb, isFirebaseConfigured } from '../../../../lib/firebase'
import { ensureAuthenticatedUser } from '../../../collaboration/anonymous-user'
import { readSharePolicy, type BoardShareConfig } from '../../../sharing/sharing-service'
import type { ProjectPolicy } from '../../../sharing/project-service'
import { workspaceApi, workspaceStore, workspaceValue } from '../../../workspace/workspace-api'
import { readV2Head } from '../../../scenes/scene-reader-v2'
import type { SceneHead } from '../../../board-core/format'
import type { BoardMeta } from '../../editor-types'
import { effectiveShareRole, roleFromPolicy, type PolicyUser } from './policy-role'
import { openMark } from './open-marks'

export type V2Role = 'owner' | 'editor' | 'viewer' | 'presentation'

export type V2Access =
  | {
      kind: 'allowed'
      mode: 'cloud' | 'local-only'
      role: V2Role
      meta: BoardMeta
      /** A sharing policy exists: the board can use the live room (RTDB access mirror). */
      isShared: boolean
      ownerId: string | null
      projectId: string | null
      /** The parent project was deleted: read-only recovery view (B73). */
      projectDeleted: boolean
      shareConfig?: BoardShareConfig
      /**
       * The share policy could not be read (timeouts): the owner opens their own copy without the
       * live room; the editor retries the read and applies the real policy once it answers (B70).
       */
      policyUnavailable?: boolean
    }
  | { kind: 'denied' }
  | { kind: 'not-found' }

export type AllowedV2Access = Extract<V2Access, { kind: 'allowed' }>

export type AuthUser = { uid: string; email?: string | null; isAnonymous?: boolean } | null

export type LocalBoard = { document: BoardDocument; project: Project | undefined }

/**
 * A server read of the board's head made while access was resolved: the head, null when the board
 * has none, undefined when the read failed or was not made (read it again).
 */
export type PrefetchedHead = SceneHead | null | undefined

export interface AccessOptions {
  /** First open: starts the head read (and its object) once the board is known to be a cloud board. */
  prefetchHead?: (context: { uid: string; local: LocalBoard | null }) => Promise<PrefetchedHead>
  /** First open only (see `parentPolicyFor`): an owner without a local copy does not wait for the parent policy. */
  ownerSkipsParent?: boolean
  /**
   * First open only: this device's own board that was never synced (`prefetchHead` started its
   * first-open call). It has no share policy before that call writes one, so the owner's access is
   * known without the policy read; the editor reads the access again once the call answered.
   */
  createdHere?: () => boolean
}

type BoardPolicy = BoardShareConfig & { deletedAt?: unknown }
type ParentPolicy = (ProjectPolicy & { ownerId?: string }) | null
type ParentReader = (projectId: string, expectOwner?: boolean) => Promise<ParentPolicy>

/** The signed-in caller and what this device knows about the board. */
interface Caller {
  uid: string | null
  who: PolicyUser
  local: LocalBoard | null
  /** The board is in one of the caller's own projects on this device. */
  ownsLocal: boolean
}

interface BoardPolicyRead {
  policy: BoardPolicy | null
  denied?: boolean
  policyUnavailable?: boolean
}

/** readSharePolicy gives up after 3 s; a cold Firestore connection can need longer. */
const POLICY_TIMEOUT_RETRIES = 3

const permissionDenied = (error: unknown) => /permission/i.test(String((error as { code?: string })?.code ?? ''))
const timedOut = (error: unknown) => /timeout/i.test(String((error as Error)?.message))

/** The promise's value if it has already settled, else null (without waiting for it). */
const settledOrNull = <T>(promise: Promise<T>): Promise<T | null> =>
  Promise.race([promise, new Promise<null>((resolve) => setTimeout(() => resolve(null), 0))])

export async function resolveV2BoardAccess(
  boardId: string,
  authUser: AuthUser,
  options: AccessOptions = {},
): Promise<V2Access> {
  const local = await localBoard(boardId)
  openMark('local-workspace')
  // Guest ("continue without signing in") boards never touch the network (B47, B70).
  if (!isFirebaseConfigured || isGuestBoard(authUser, local))
    return local ? localOnlyAccess(local) : { kind: 'not-found' }

  const caller = await signedInCaller(local)
  openMark('auth')
  // Independent reads start together (each is a ~300 ms round trip on a real network): the board
  // policy, the head (first open only) and, when this device already knows the board's project,
  // that project's policy. An owner's own board reads the owner-only policy documents together
  // with their views. An early read that turns out not to be needed is ignored.
  const headRead = caller.uid ? options.prefetchHead?.({ uid: caller.uid, local }) : undefined
  if (local && caller.uid && caller.ownsLocal && options.createdHere?.()) return ownCopyAccess(local, caller.uid, undefined)
  const readParent = parentPolicyReader()
  if (local?.document.projectId) void readParent(local.document.projectId, caller.ownsLocal)
  const board = await readBoardPolicy(boardId, caller, (view) => readViewParent(view, caller, readParent))
  if (board.policy) return sharedAccess(caller, board.policy, readParent, Boolean(options.ownerSkipsParent))
  if (local && caller.uid && caller.ownsLocal) return ownCopyAccess(local, caller.uid, board.policyUnavailable)
  const headOwner = caller.uid ? await headOwnerAccess(boardId, caller.uid, headRead) : null
  return headOwner ?? (board.denied ? { kind: 'denied' } : { kind: 'not-found' })
}

async function localBoard(boardId: string): Promise<LocalBoard | null> {
  try {
    await workspaceStore.bootstrap()
    const document = await workspaceApi.loadBoard(boardId)
    if (!document) return null
    const project = (await workspaceStore.listProjects(true)).find((entry) => entry.id === document.projectId)
    return { document, project }
  } catch {
    return null
  }
}

function isGuestBoard(authUser: AuthUser, local: LocalBoard | null): boolean {
  const owner = local?.project?.ownerId
  return !authUser && Boolean(local) && (!owner || owner === 'local-user')
}

async function signedInCaller(local: LocalBoard | null): Promise<Caller> {
  const auth = getFirebaseAuth()
  if (auth && !auth.currentUser) await ensureAuthenticatedUser(auth)
  const user = auth?.currentUser
  const uid = user?.uid ?? null
  return {
    uid,
    who: { uid, email: user?.emailVerified ? user.email : null },
    local,
    ownsLocal: Boolean(local && uid && local.project?.ownerId === uid),
  }
}

/** Project policy reads, one per project id, started at most once. */
function parentPolicyReader(): ParentReader {
  const reads = new Map<string, Promise<ParentPolicy>>()
  return (projectId, expectOwner = false) => {
    let read = reads.get(projectId)
    if (!read) {
      read = readSharePolicy('project', projectId, { expectOwner }).catch(() => null) as Promise<ParentPolicy>
      reads.set(projectId, read)
    }
    return read
  }
}

/**
 * Without a local copy the parent project is known from the board's share view: its policy is read
 * while the owner's full board policy is still loading.
 */
function readViewParent(view: Record<string, any> | null, caller: Caller, readParent: ParentReader): void {
  if (typeof view?.projectId !== 'string' || !view.projectId || view.inheritProjectAccess === false) return
  void readParent(view.projectId, Boolean(caller.uid && view.ownerId === caller.uid))
}

async function readBoardPolicy(
  boardId: string,
  caller: Caller,
  onView: (view: Record<string, any> | null) => void,
): Promise<BoardPolicyRead> {
  // Without a local copy, ownership is only known from the share view: the owner-only policy is
  // read together with it (for anyone else that read is refused and ignored), instead of in a
  // second round trip after the view arrived.
  const expectOwner = caller.ownsLocal || (!caller.local && Boolean(caller.uid))
  for (let attempt = 0; ; attempt++) {
    try {
      const value = await readSharePolicy('board', boardId, { expectOwner, onView })
      return { policy: value ? (workspaceValue(value) as BoardPolicy) : null }
    } catch (error) {
      const failure = policyReadFailure(error, attempt, caller.ownsLocal)
      if (failure) return failure
    }
  }
}

/** What a failed policy read means; null: try again. */
function policyReadFailure(error: unknown, attempt: number, ownsLocal: boolean): BoardPolicyRead | null {
  if (permissionDenied(error)) return { policy: null, denied: true }
  if (attempt < POLICY_TIMEOUT_RETRIES && timedOut(error)) return null
  // B70: a cached board is not proof of access, but the owner's own copy still opens.
  if (!ownsLocal) throw error
  console.warn('[board-core] share policy unavailable; opening the owner copy', error)
  return { policy: null, policyUnavailable: true }
}

async function sharedAccess(
  caller: Caller,
  policy: BoardPolicy,
  readParent: ParentReader,
  ownerSkipsParent: boolean,
): Promise<V2Access> {
  const parent = await parentPolicyFor(caller, policy, readParent, ownerSkipsParent)
  const role = caller.ownsLocal ? 'owner' : effectiveShareRole(policy, parent, caller.who)
  if (!role) return { kind: 'denied' }
  const document = caller.local?.document
  return {
    kind: 'allowed',
    mode: 'cloud',
    role,
    isShared: true,
    ownerId: policy.ownerId,
    projectId: policy.projectId ?? document?.projectId ?? null,
    projectDeleted: document?.syncStatus === 'sync-blocked',
    shareConfig: {
      ...policy,
      projectPolicy: parent ?? undefined,
      effectiveRole: role,
      projectRole: parent ? roleFromPolicy(parent, caller.who) : null,
    },
    meta: sharedMeta(caller, policy, parent),
  }
}

/**
 * The owner's role never depends on the parent project. Without a local copy its policy is only
 * known from the share view (a second round trip), so on the first open the owner does not wait
 * for it: the parent shows in the share config with the re-check that follows every open (its
 * listeners' first snapshots). Everyone else's role may come from the parent, so it is awaited.
 */
function parentPolicyFor(
  caller: Caller,
  policy: BoardPolicy,
  readParent: ParentReader,
  ownerSkipsParent: boolean,
): Promise<ParentPolicy> {
  if (!policy.projectId || policy.inheritProjectAccess === false) return Promise.resolve(null)
  const read = readParent(policy.projectId)
  const ownerWithoutLocal = ownerSkipsParent && !caller.local && Boolean(caller.uid) && policy.ownerId === caller.uid
  return ownerWithoutLocal ? settledOrNull(read) : read
}

function sharedMeta(caller: Caller, policy: BoardPolicy, parent: ParentPolicy): BoardMeta {
  const document = caller.local?.document
  return {
    // A non-owner's local copy can predate a rename by the owner or another editor; the share
    // policy carries the current name (renameBoardV2 writes it).
    boardName: caller.ownsLocal ? (document?.name ?? policy.boardName) : (policy.boardName ?? document?.name),
    projectId: document?.projectId ?? policy.projectId ?? '',
    projectName: caller.local?.project?.name ?? parent?.name ?? 'Shared board',
    projectOwnerId: policy.ownerId,
    projectOwnerName: policy.ownerName,
    projectOwnerEmail: policy.ownerEmail,
    createdAt: policy.createdAt ?? document?.createdAt,
    updatedAt: policy.updatedAt ?? document?.updatedAt,
  }
}

function localMeta(local: LocalBoard, projectOwnerId: string | undefined): BoardMeta {
  return {
    boardName: local.document.name,
    projectId: local.document.projectId,
    projectName: local.project?.name ?? 'Project',
    projectOwnerId,
    createdAt: local.document.createdAt,
    updatedAt: local.document.updatedAt,
  }
}

function localOnlyAccess(local: LocalBoard): V2Access {
  return {
    kind: 'allowed',
    mode: 'local-only',
    role: 'owner',
    isShared: false,
    ownerId: 'local-user',
    projectId: local.document.projectId,
    projectDeleted: false,
    meta: localMeta(local, 'local-user'),
  }
}

/** The caller's own unshared board (or one whose policy could not be read, B70). */
function ownCopyAccess(local: LocalBoard, uid: string, policyUnavailable: boolean | undefined): V2Access {
  if (local.document.syncStatus === 'sync-blocked') return deletedProjectAccess(local)
  return {
    kind: 'allowed',
    mode: 'cloud',
    role: 'owner',
    isShared: false,
    ownerId: uid,
    projectId: local.document.projectId,
    projectDeleted: false,
    ...(policyUnavailable ? { policyUnavailable: true } : {}),
    meta: localMeta(local, uid),
  }
}

function deletedProjectAccess(local: LocalBoard): V2Access {
  return {
    kind: 'allowed',
    mode: 'cloud',
    role: 'owner',
    isShared: false,
    ownerId: local.project?.ownerId ?? null,
    projectId: local.document.projectId,
    projectDeleted: true,
    meta: localMeta(local, local.project?.ownerId),
  }
}

/**
 * A private board opened on a device whose workspace list has not arrived yet: the head binds the
 * owner (readable only by the owner when unshared). Null when the caller is not that owner.
 */
async function headOwnerAccess(
  boardId: string,
  uid: string,
  headRead: Promise<PrefetchedHead> | undefined,
): Promise<V2Access | null> {
  const prefetched = headRead ? await headRead : undefined
  const head = prefetched === undefined ? await readV2Head(boardId).catch(() => null) : prefetched
  if (head?.ownerId !== uid) return null
  const { project, board } = await readOwnerMetadata(uid, head.projectId, boardId)
  return {
    kind: 'allowed',
    mode: 'cloud',
    role: 'owner',
    isShared: false,
    ownerId: uid,
    projectId: head.projectId,
    projectDeleted: false,
    meta: {
      boardName: String(board?.name ?? 'Untitled'),
      projectId: head.projectId ?? '',
      projectName: String(project?.name ?? 'Project'),
      projectOwnerId: uid,
    },
  }
}

/** The owner's project and board documents, read together (one round trip). */
async function readOwnerMetadata(
  uid: string,
  projectId: string | null,
  boardId: string,
): Promise<{ project?: Record<string, unknown>; board?: Record<string, unknown> }> {
  const db = getFirestoreDb()
  if (!db || !projectId) return {}
  const read = (...path: string[]) =>
    getDoc(doc(db, 'users', uid, 'projects', projectId, ...path)).then(
      (snapshot) => snapshot.data(),
      () => undefined,
    )
  const [project, board] = await Promise.all([read(), read('boards', boardId)])
  return { project, board }
}
