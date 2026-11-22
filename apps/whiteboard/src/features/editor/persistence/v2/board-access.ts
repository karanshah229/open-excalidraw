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
import { ensureV2Head, legacySceneExists, readV2Head } from '../../../scenes/scene-reader-v2'
import { sceneReader } from '../../../scenes/scene-reader'
import type { BoardScene } from '@agentic-whiteboard/storage'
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
      if (attempt >= 3 || !/timeout/i.test(String((error as Error)?.message))) throw error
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

export interface PreparedScene {
  /** Read-only legacy scene for a viewer of a board that was not migrated yet. */
  legacyScene: BoardScene | null
}

/**
 * Lazy migration on open (ADR §3). Editors make sure the board has a v2 head
 * before the session loads: a new board's metadata is flushed first (rules bind
 * the head to it), then the server migrates the legacy scene or writes an empty
 * head. Viewers migrate a board that has legacy content (the server only
 * converts what exists); only if that fails do they get the legacy scene
 * read-only, switching to the v2 head live once someone migrates the board.
 */
export async function prepareV2Scene(
  boardId: string,
  access: Extract<V2Access, { kind: 'allowed' }>,
): Promise<PreparedScene> {
  if (access.mode !== 'cloud' || access.projectDeleted || !navigator.onLine) return { legacyScene: null }
  if (access.role === 'owner' || access.role === 'editor') {
    const head = await readV2Head(boardId).catch(() => null)
    if (head) return { legacyScene: null }
    if (access.role === 'owner' && !access.isShared) await workspaceApi.ensureBoardInCloud(boardId)
    await ensureV2Head(boardId, access.projectId).catch((error) => {
      console.warn('[board-core] lazy migration failed; opening without a head', error)
    })
    return { legacyScene: null }
  }
  const head = await readV2Head(boardId).catch(() => null)
  if (head || !(await legacySceneExists(boardId))) return { legacyScene: null }
  // Readers may migrate too (server-side conversion of existing content, idempotent).
  const migrated = await ensureV2Head(boardId, access.projectId).then(
    (outcome) => outcome.status === 'present' || (outcome.status === 'migrated' && outcome.head !== null),
    (error) => {
      console.warn('[board-core] lazy migration by a viewer failed; reading the legacy scene', error)
      return false
    },
  )
  if (migrated) return { legacyScene: null }
  // Last resort: the legacy scene read-only; the head listener switches to v2 once someone migrates.
  const legacy = await sceneReader.load(boardId).catch(() => null)
  return { legacyScene: legacy?.scene ?? null }
}
