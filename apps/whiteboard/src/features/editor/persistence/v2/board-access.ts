/**
 * v2 board open, before a `BoardSession` exists: who may open the board, in
 * which role, with which metadata, and whether its scene lives in the cloud
 * or only on this device. Never reads or writes scene content except for the
 * lazy migration step (`prepareV2Scene`).
 *
 * Board metadata (name, project, owner) and sharing stay where they were
 * (workspace store, `users/{uid}/projects/*`, `boardShares`/`projectShares`);
 * only the scene moved to `sceneHeads` + Storage (ADR 008).
 */
import type { BoardDocument, Project } from '@agentic-whiteboard/storage'
import { doc, getDoc } from 'firebase/firestore'
import { getFirebaseAuth, getFirestoreDb, isFirebaseConfigured } from '../../../../lib/firebase'
import { ensureAuthenticatedUser } from '../../../collaboration/anonymous-user'
import { readSharePolicy, type BoardShareConfig } from '../../../sharing/sharing-service'
import { effectiveShareRole, roleFromPolicy, type PolicyUser } from './policy-role'
import type { ProjectPolicy } from '../../../sharing/project-service'
import { workspaceApi, workspaceStore, workspaceValue } from '../../../workspace/workspace-api'
import { ensureV2Head, readV2Head } from '../../../scenes/scene-reader-v2'
import type { BoardMeta } from '../../editor-types'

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

type AuthUser = { uid: string; email?: string | null; isAnonymous?: boolean } | null

const permissionDenied = (error: unknown) => /permission/i.test(String((error as { code?: string })?.code ?? ''))

async function localBoard(boardId: string): Promise<{ document: BoardDocument; project: Project | undefined } | null> {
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

export async function resolveV2BoardAccess(boardId: string, authUser: AuthUser): Promise<V2Access> {
  const local = await localBoard(boardId)
  const localOwner = local?.project?.ownerId
  // Guest ("continue without signing in") boards never touch the network (B47, B70).
  const guestLocal = !authUser && local && (!localOwner || localOwner === 'local-user')
  if (!isFirebaseConfigured || guestLocal) {
    if (!local) return { kind: 'not-found' }
    return {
      kind: 'allowed',
      mode: 'local-only',
      role: 'owner',
      isShared: false,
      ownerId: 'local-user',
      projectId: local.document.projectId,
      projectDeleted: false,
      meta: {
        boardName: local.document.name,
        projectId: local.document.projectId,
        projectName: local.project?.name ?? 'Project',
        projectOwnerId: 'local-user',
        createdAt: local.document.createdAt,
        updatedAt: local.document.updatedAt,
      },
    }
  }

  const auth = getFirebaseAuth()
  if (auth && !auth.currentUser) await ensureAuthenticatedUser(auth)
  const uid = auth?.currentUser?.uid ?? null
  const who: PolicyUser = { uid, email: auth?.currentUser?.emailVerified ? auth.currentUser.email : null }
  const ownsLocal = Boolean(local && uid && localOwner === uid)

  let policy: (BoardShareConfig & { deletedAt?: unknown }) | null = null
  let denied = false
  let policyUnavailable = false
  for (let attempt = 0; ; attempt++) {
    try {
      const value = await readSharePolicy('board', boardId)
      policy = value ? (workspaceValue(value) as BoardShareConfig) : null
      break
    } catch (error) {
      if (permissionDenied(error)) {
        denied = true
        break
      }
      // readSharePolicy gives up after 3 s; a cold Firestore connection can need longer.
      if (attempt >= 3 || !/timeout/i.test(String((error as Error)?.message))) {
        // B70: a cached board is not proof of access, but the owner's own copy still opens.
        if (!ownsLocal) throw error
        console.warn('[board-core] share policy unavailable; opening the owner copy', error)
        policyUnavailable = true
        break
      }
    }
  }

  if (policy) {
    const parent =
      policy.projectId && policy.inheritProjectAccess !== false
        ? ((await readSharePolicy('project', policy.projectId).catch(() => null)) as ProjectPolicy & {
            ownerId?: string
          })
        : null
    const role = ownsLocal ? 'owner' : effectiveShareRole(policy, parent, who)
    if (!role)
      return local?.document.syncStatus === 'sync-blocked' && ownsLocal ? deletedProject(local) : { kind: 'denied' }
    const shareConfig: BoardShareConfig = {
      ...policy,
      projectPolicy: parent ?? undefined,
      effectiveRole: role,
      projectRole: parent ? roleFromPolicy(parent, who) : null,
    }
    return {
      kind: 'allowed',
      mode: 'cloud',
      role,
      isShared: true,
      ownerId: policy.ownerId,
      projectId: policy.projectId ?? local?.document.projectId ?? null,
      projectDeleted: local?.document.syncStatus === 'sync-blocked',
      shareConfig,
      meta: {
        // A non-owner's local copy can predate a rename by the owner or another editor; the share
        // policy carries the current name (renameBoardV2 writes it).
        boardName: ownsLocal ? (local?.document.name ?? policy.boardName) : (policy.boardName ?? local?.document.name),
        projectId: local?.document.projectId ?? policy.projectId ?? '',
        projectName: local?.project?.name ?? parent?.name ?? 'Shared board',
        projectOwnerId: policy.ownerId,
        projectOwnerName: policy.ownerName,
        projectOwnerEmail: policy.ownerEmail,
        createdAt: policy.createdAt ?? local?.document.createdAt,
        updatedAt: policy.updatedAt ?? local?.document.updatedAt,
      },
    }
  }

  if (local && ownsLocal) {
    if (local.document.syncStatus === 'sync-blocked') return deletedProject(local)
    return {
      kind: 'allowed',
      mode: 'cloud',
      role: 'owner',
      isShared: false,
      ownerId: uid,
      projectId: local.document.projectId,
      projectDeleted: false,
      ...(policyUnavailable ? { policyUnavailable: true } : {}),
      meta: {
        boardName: local.document.name,
        projectId: local.document.projectId,
        projectName: local.project?.name ?? 'Project',
        projectOwnerId: uid ?? undefined,
        createdAt: local.document.createdAt,
        updatedAt: local.document.updatedAt,
      },
    }
  }

  // A private board opened on a device whose workspace list has not arrived yet:
  // the head binds the owner (readable only by the owner when unshared).
  if (uid) {
    const head = await readV2Head(boardId).catch(() => null)
    if (head && head.ownerId === uid) {
      const db = getFirestoreDb()
      const project =
        db && head.projectId ? await getDoc(doc(db, 'users', uid, 'projects', head.projectId)).catch(() => null) : null
      const board =
        db && head.projectId
          ? await getDoc(doc(db, 'users', uid, 'projects', head.projectId, 'boards', boardId)).catch(() => null)
          : null
      return {
        kind: 'allowed',
        mode: 'cloud',
        role: 'owner',
        isShared: false,
        ownerId: uid,
        projectId: head.projectId,
        projectDeleted: false,
        meta: {
          boardName: String(board?.data()?.name ?? 'Untitled'),
          projectId: head.projectId ?? '',
          projectName: String(project?.data()?.name ?? 'Project'),
          projectOwnerId: uid,
        },
      }
    }
  }
  return denied ? { kind: 'denied' } : { kind: 'not-found' }
}

function deletedProject(local: { document: BoardDocument; project: Project | undefined }): V2Access {
  return {
    kind: 'allowed',
    mode: 'cloud',
    role: 'owner',
    isShared: false,
    ownerId: local.project?.ownerId ?? null,
    projectId: local.document.projectId,
    projectDeleted: true,
    meta: {
      boardName: local.document.name,
      projectId: local.document.projectId,
      projectName: local.project?.name ?? 'Project',
      projectOwnerId: local.project?.ownerId,
      createdAt: local.document.createdAt,
      updatedAt: local.document.updatedAt,
    },
  }
}

/**
 * Lazy migration on open (ADR §3): make sure the board has a head before the
 * session loads. A new private board's metadata is flushed first (rules bind
 * the head to it), then the server migrates the legacy scene or writes an
 * empty head. Any reader may migrate (the server only converts what exists);
 * if that fails for a viewer, the board fails to load. Owners and editors open
 * without a head and retry on their next open.
 */
export async function prepareV2Scene(boardId: string, access: Extract<V2Access, { kind: 'allowed' }>): Promise<boolean> {
  if (access.mode !== 'cloud' || access.projectDeleted || !navigator.onLine) return false
  if (await readV2Head(boardId).catch(() => null)) return false
  if (access.role === 'owner' || access.role === 'editor') {
    if (access.role === 'owner' && !access.isShared) await workspaceApi.ensureBoardInCloud(boardId)
    // ensureV2Head resolves "skipped" for the legitimate no-head cases (offline, metadata not in the
    // cloud yet, no access). A thrown error is a failed migration: opening the board anyway would
    // show it empty (and "synced") while its content is still only in the legacy store, so retry
    // once and otherwise let the editor show "Could not load board".
    const outcome = await ensureV2Head(boardId, access.projectId).catch(async (error) => {
      console.warn('[board-core] lazy migration failed; retrying once', error)
      await new Promise((resolve) => setTimeout(resolve, 1500))
      return ensureV2Head(boardId, access.projectId)
    })
    return outcome.status === 'migrated'
  }
  const outcome = await ensureV2Head(boardId, access.projectId)
  if (outcome.status === 'skipped' || !outcome.head) throw new Error(`Board could not be migrated (${outcome.status}).`)
  return outcome.status === 'migrated'
}
