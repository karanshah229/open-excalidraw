import { RxDbWorkspaceStore, setWorkspaceIdentity } from '@agentic-whiteboard/storage'
import type { Board, BoardDocument, HistorySaveOptions, Project } from '@agentic-whiteboard/storage'
import { collection, doc, getDoc, getDocs, onSnapshot, query, runTransaction, setDoc, where } from 'firebase/firestore'
import { getFirestoreDb } from '../../lib/firebase'
import { sharingService } from '../sharing/sharing-service'
import { projectService, type VisibleProject } from '../sharing/project-service'

export type WorkspaceBoard = Board & {
  project: VisibleProject
  inheritProjectAccess?: boolean
  isPrivate?: boolean
  role?: 'owner' | 'editor' | 'viewer' | 'presentation'
}
/** The workspace group that holds boards shared with the user directly (not through a project). */
export const SHARED_WITH_ME_PROJECT_ID = 'shared-with-me'
function sharedWithMeProject(boards: readonly { createdAt: string; updatedAt: string }[]): VisibleProject {
  const dates = boards
    .flatMap((board) => [board.createdAt, board.updatedAt])
    .filter(Boolean)
    .sort()
  return {
    id: SHARED_WITH_ME_PROJECT_ID,
    name: 'Shared with me',
    // Owned by nobody: no project actions, never offered as a target for new boards.
    ownerId: '',
    members: [],
    createdAt: dates[0] ?? new Date(0).toISOString(),
    updatedAt: dates.at(-1) ?? new Date(0).toISOString(),
    role: 'viewer',
    isShared: true,
  }
}
export const workspaceStore = new RxDbWorkspaceStore()
const workspaceRequests = new Map<string, Promise<{ projects: VisibleProject[]; boards: WorkspaceBoard[] }>>()

let activeUserId: string | null = null
let activation = 0
const emitWorkspaceChange = () => window.dispatchEvent(new Event('workspace-changed'))
const archiveKey = (uid: string) => `project-archive:v1:${uid}`
function archivePreferences(uid: string): Record<string, boolean> {
  try {
    return JSON.parse(localStorage.getItem(archiveKey(uid)) ?? '{}')
  } catch {
    return {}
  }
}
const isOwnerProject = (project: Project) => project.ownerId === (activeUserId ?? 'local-user')
let syncInFlight: Promise<void> | undefined
let syncTimer: number | undefined
let nextWriteAt = 0
const dirtyProjectIds = new Set<string>()
const projectListeners = new Map<string, () => void>()
let projectsListener: (() => void) | undefined
const deletedProjectIds = new Set<string>()
/**
 * Projects the server has just confirmed to exist and not be deleted: the latest server snapshot
 * of `users/{uid}/projects`, plus project and board transactions that read the project. A board
 * of such a project needs no separate project transaction before its metadata is written; the
 * board transaction re-checks the project anyway (deleted or missing -> blocked, as before).
 */
let liveCloudProjectIds = new Set<string>()
let projectUpdates = Promise.resolve()
const PROJECT_DELETED_MESSAGE =
  'This project was deleted. Local changes are retained. Restore the project to resume cloud sync.'
class DeletedProjectError extends Error {}
const isProjectDeleted = (data: Record<string, unknown> | undefined) =>
  Boolean(data && (data.active === false || data.deletedAt))

async function blockProjectSync(projectId: string) {
  deletedProjectIds.add(projectId)
  dirtyProjectIds.delete(projectId)
  projectListeners.get(projectId)?.()
  projectListeners.delete(projectId)
  const boards = (await workspaceStore.listBoardsForSync(true)).filter((board) => board.projectId === projectId)
  await Promise.all(
    boards
      .filter((board) => board.syncStatus !== 'sync-blocked')
      .map((board) => workspaceStore.markBoardSyncBlocked(board.id, PROJECT_DELETED_MESSAGE)),
  )
  // Open editors re-resolve access on this event (B73: read-only without a reload).
  if (boards.length) emitWorkspaceChange()
}

async function resumeProjectSync(projectId: string) {
  if (!deletedProjectIds.delete(projectId)) return
  const boards = (await workspaceStore.listBoardsForSync(true)).filter(
    (board) => board.projectId === projectId && board.syncStatus === 'sync-blocked',
  )
  await Promise.all(boards.map((board) => workspaceStore.resumeBoardSync(board.id)))
  if (boards.length) {
    emitWorkspaceChange() // B73: open editors resume editing and saving without a reload
    queueSync()
  }
}
const SYNC_DEBOUNCE_MS = 150
const MIN_WRITE_INTERVAL_MS = 1_000
const MAX_RETRY_DELAY_MS = 60_000

const NESTED_ARRAY_KEY = '_agenticWhiteboardNestedArray'

/**
 * Firestore rejects undefined at any depth and arrays nested inside other
 * arrays. Excalidraw uses nested point arrays for arrows and lines, so encode
 * only those inner arrays as maps and restore them when reading the cloud copy.
 */
export function firestoreValue(value: unknown, insideArray = false): unknown {
  if (Array.isArray(value)) {
    const normalized = value.filter((item) => item !== undefined).map((item) => firestoreValue(item, true))
    return insideArray ? { [NESTED_ARRAY_KEY]: normalized } : normalized
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        // Reset insideArray to false because Firestore permits arrays directly inside maps.
        .map(([key, item]) => [key, firestoreValue(item, false)]),
    )
  }
  return value
}

export function workspaceValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(workspaceValue)
  if (value && typeof value === 'object') {
    const entries = Object.entries(value)
    if (
      entries.length === 1 &&
      (entries[0][0] === NESTED_ARRAY_KEY || entries[0][0] === '__agentic_whiteboard_nested_array__') &&
      Array.isArray(entries[0][1])
    ) {
      return entries[0][1].map(workspaceValue)
    }
    return Object.fromEntries(entries.map(([key, item]) => [key, workspaceValue(item)]))
  }
  return value
}

function queueSync() {
  if (!activeUserId || syncTimer) return
  const delay = Math.max(SYNC_DEBOUNCE_MS, nextWriteAt - Date.now())
  syncTimer = window.setTimeout(() => {
    syncTimer = undefined
    void syncWorkspace(activeUserId!)
  }, delay)
}

const retryAt = (attempt: number) =>
  new Date(Date.now() + Math.min(1_000 * 2 ** attempt, MAX_RETRY_DELAY_MS)).toISOString()
const errorMessage = (error: unknown) => (error instanceof Error ? error.message : 'Cloud sync failed')

async function withSyncLock<T>(work: () => Promise<T>) {
  if ('locks' in navigator) return navigator.locks.request('agentic-whiteboard:sync', work)
  return work()
}

const cloudBoard = (board: BoardDocument): BoardDocument => {
  const revision = board.revision ?? 0
  return {
    ...board,
    syncStatus: 'synced',
    revision,
    // A committed cloud document is its own base for the next local edit.
    baseRevision: revision,
    syncAttempts: 0,
    nextSyncAt: null,
    lastSyncError: null,
  }
}

async function performWorkspaceSync(userId: string) {
  const generation = activation
  const db = getFirestoreDb()
  if (!db) return
  const [projects, boards] = await Promise.all([workspaceStore.listProjects(), workspaceStore.listBoardsForSync()])
  if (activation !== generation || activeUserId !== userId) return
  const now = new Date().toISOString()
  const unsyncedBoards = boards.filter(
    (board) =>
      (board.syncStatus === 'local-only' || board.syncStatus === 'sync-failed') &&
      (!board.nextSyncAt || board.nextSyncAt <= now),
  )
  const projectIds = new Set([...dirtyProjectIds, ...unsyncedBoards.map((board) => board.projectId)])

  for (const project of projects.filter((item) => projectIds.has(item.id))) {
    // Only there for an unsynced board, and the server just showed it live: the board
    // transaction below re-checks it, so a separate read-only transaction adds nothing.
    if (!dirtyProjectIds.has(project.id) && liveCloudProjectIds.has(project.id)) continue
    try {
      if (activation !== generation || activeUserId !== userId || project.ownerId !== userId) return
      const projectRef = doc(db, 'users', userId, 'projects', project.id)
      await runTransaction(db, async (transaction) => {
        const existing = await transaction.get(projectRef)
        if (!existing.exists()) transaction.set(projectRef, firestoreValue(project))
        else if (isProjectDeleted(existing.data())) throw new DeletedProjectError(PROJECT_DELETED_MESSAGE)
      })
      if (activation === generation && activeUserId === userId) liveCloudProjectIds.add(project.id)
      dirtyProjectIds.delete(project.id)
    } catch (error) {
      if (error instanceof DeletedProjectError) await blockProjectSync(project.id)
      else dirtyProjectIds.add(project.id)
    }
  }

  for (const board of unsyncedBoards) {
    if (deletedProjectIds.has(board.projectId)) {
      await blockProjectSync(board.projectId)
      continue
    }
    if (generation !== activation || activeUserId !== userId) return
    const wait = Math.max(0, nextWriteAt - Date.now())
    if (wait) await new Promise<void>((resolve) => window.setTimeout(resolve, wait))
    nextWriteAt = Date.now() + MIN_WRITE_INTERVAL_MS
    try {
      await withSyncLock(async () => {
        const current = await workspaceStore.loadBoard(board.id)
        if (!current || (current.syncStatus !== 'local-only' && current.syncStatus !== 'sync-failed')) return
        const ref = doc(db, 'users', userId, 'projects', current.projectId, 'boards', current.id)
        // The metadata document (with the name) is the only workspace write: the scene lives in
        // sceneHeads, and the rules refuse `scene`/`sceneId` on board metadata.
        await runTransaction(db, async (transaction) => {
          // Both reads in one round trip. The rules refuse the board read when the project is
          // missing or deleted; the project read then decides, as when the reads ran in order.
          const [parent, remoteOrError] = await Promise.all([
            transaction.get(doc(db, 'users', userId, 'projects', current.projectId)),
            transaction.get(ref).catch((error: unknown) => ({ error })),
          ])
          if (!parent.exists() || isProjectDeleted(parent.data()))
            throw new DeletedProjectError(PROJECT_DELETED_MESSAGE)
          if ('error' in remoteOrError) throw remoteOrError.error
          const remote = remoteOrError
          if (remote.exists() && remote.data().active === false && current.active) throw new Error('Board was deleted.')
          // A tombstone already present in Firestore is terminal. Updating it
          // again is denied by the rules (updates require resource.active),
          // and retrying that write only creates a permanent 403 loop.
          if (!current.active && (!remote.exists() || remote.data().active === false)) return
          const { scene: _scene, ...metadata } = cloudBoard(current)
          transaction.set(ref, firestoreValue(metadata) as Record<string, unknown>, { merge: true })
        })
        if (generation !== activation || activeUserId !== userId) return
        liveCloudProjectIds.add(current.projectId)
        await workspaceStore.markBoardSynced(current.id, current.revision)
      })
    } catch (error) {
      if (generation !== activation || activeUserId !== userId) return
      // The project can be deleted while the metadata is written; the rules then deny the write.
      const permissionDenied = (error as { code?: string })?.code === 'permission-denied'
      let deleted = error instanceof DeletedProjectError || deletedProjectIds.has(board.projectId)
      if (!deleted && permissionDenied) {
        try {
          deleted = isProjectDeleted((await getDoc(doc(db, 'users', userId, 'projects', board.projectId))).data())
        } catch {
          /* Keep transient/auth failures on the normal retry path. */
        }
      }
      if (deleted) {
        await blockProjectSync(board.projectId)
        continue
      }
      const current = await workspaceStore.loadBoard(board.id)
      const nextAttempt = (current?.syncAttempts ?? 0) + 1
      await workspaceStore.markBoardSyncFailed(board.id, errorMessage(error), retryAt(nextAttempt))
    }
  }

  const remaining = await workspaceStore.listBoardsForSync()
  // A save can arrive after this run captured its board list or while its
  // acknowledgement was in flight. A timer consumed by that run must not
  // strand the newer revision in IndexedDB.
  if (remaining.some((board) => board.syncStatus === 'local-only' && !board.nextSyncAt)) queueSync()
  const pending = remaining
    .filter((board) => (board.syncStatus === 'local-only' || board.syncStatus === 'sync-failed') && board.nextSyncAt)
    .map((board) => new Date(board.nextSyncAt!).getTime())
  if (pending.length) {
    const earliest = Math.min(...pending)
    window.setTimeout(queueSync, Math.max(0, earliest - Date.now()))
  }
}

async function syncWorkspace(userId: string) {
  if (syncInFlight) {
    await syncInFlight
    return
  }
  syncInFlight = performWorkspaceSync(userId).finally(() => {
    syncInFlight = undefined
  })
  await syncInFlight
}

function subscribeToRemoteWorkspace(userId: string) {
  const generation = activation
  const db = getFirestoreDb()
  if (!db || projectsListener) return
  projectsListener = onSnapshot(collection(db, 'users', userId, 'projects'), (snapshot) => {
    // A cached snapshot is no proof that a project exists on the server.
    if (!snapshot.metadata.fromCache && generation === activation && activeUserId === userId)
      liveCloudProjectIds = new Set(
        snapshot.docs.filter((entry) => !isProjectDeleted(entry.data())).map((entry) => entry.id),
      )
    projectUpdates = projectUpdates
      .catch(console.error)
      .then(async () => {
        if (generation !== activation || activeUserId !== userId) return
        for (const projectSnapshot of snapshot.docs) {
          if (generation !== activation || activeUserId !== userId) return
          const stored = projectSnapshot.data() as Project
          const project: Project = { ...stored, id: projectSnapshot.id, ownerId: userId }
          if (!project.deletedAt && (stored.ownerId !== userId || stored.id !== project.id))
            void projectService
              .manage(project.id, 'repair')
              .catch((error) => console.error('Legacy project repair failed:', error))
          await workspaceStore.upsertProject(project)
          if (generation !== activation || activeUserId !== userId) return
          emitWorkspaceChange()
          if (isProjectDeleted(project)) {
            if (!deletedProjectIds.has(project.id)) await blockProjectSync(project.id)
            continue
          }
          await resumeProjectSync(project.id)
          if (projectListeners.has(project.id)) continue
          projectListeners.set(
            project.id,
            onSnapshot(
              query(collection(db, 'users', userId, 'projects', project.id, 'boards'), where('active', '==', true)),
              (boardSnapshot) => {
                if (generation !== activation || activeUserId !== userId || deletedProjectIds.has(project.id)) return
                for (const change of boardSnapshot.docChanges()) {
                  const boardDocument = change.doc
                  const remote = {
                    ...(workspaceValue(boardDocument.data()) as BoardDocument),
                    id: boardDocument.id,
                    projectId: project.id,
                    active: change.type === 'removed' ? false : true,
                  }
                  void (async () => {
                    if (generation !== activation || activeUserId !== userId || deletedProjectIds.has(project.id))
                      return
                    // Workspace discovery is metadata-only: scenes live in sceneHeads and are read
                    // on open, for thumbnails or for export.
                    await workspaceStore.upsertBoardMetadata(
                      cloudBoard({
                        ...remote,
                        // The scene is never taken from this copy (sceneHeads is authoritative), so
                        // it is not "pending": a pending flag makes the store refuse later saves,
                        // such as the owner renaming the board on this device.
                        cloudScenePending: false,
                        scene: (remote as BoardDocument & { sceneId?: string }).sceneId
                          ? { elements: [], appState: {} }
                          : (remote.scene ?? { elements: [], appState: {} }),
                        formatVersion: 1,
                      }),
                    )
                    emitWorkspaceChange()
                  })().catch((error) => console.error(`Failed to restore cloud board ${remote.id}:`, error))
                }
              },
            ),
          )
        }
      })
      .catch(console.error)
  })
}

window.addEventListener('online', () => queueSync())

export const workspaceApi = {
  listWorkspace(projectId?: string): Promise<{ projects: VisibleProject[]; boards: WorkspaceBoard[] }> {
    const uid = activeUserId,
      generation = activation
    const key = `${generation}:${uid ?? 'guest'}:${projectId ?? 'all'}`
    const existing = workspaceRequests.get(key)
    if (existing) return existing
    const request = (async () => {
      const db = getFirestoreDb()
      // Independent metadata sources start together; no board drawings are fetched for policies.
      const [shared, preferences] = await Promise.all([
        db && navigator.onLine
          ? projectService.list(projectId, Boolean(uid), Boolean(uid) && !projectId)
          : Promise.resolve({ projects: [], boards: [] }),
        db && uid && navigator.onLine
          ? getDocs(collection(db, 'users', uid, 'projectPreferences'))
          : Promise.resolve(null),
        workspaceStore.bootstrap(),
      ])
      if (generation !== activation || uid !== activeUserId) return { projects: [], boards: [] }
      const personalArchives = archivePreferences(uid ?? 'local-user')
      for (const preference of preferences?.docs ?? [])
        personalArchives[preference.id] = preference.data().archived === true
      const policies = 'ownedPolicies' in shared ? shared.ownedPolicies : undefined
      const projectPolicies = new Map(policies?.projects.map((policy) => [policy.projectId, policy]))
      const boardPolicies = new Map(policies?.boards.map((policy) => [policy.boardId, policy]))
      const projects: VisibleProject[] = (await workspaceStore.listProjects())
        .filter((project) => (uid || !projectId) && !deletedProjectIds.has(project.id))
        .map((project) => {
          const policy = projectPolicies.get(project.id)
          return {
            ...project,
            role: 'owner' as const,
            archived: personalArchives[project.id] === true,
            sharePolicy: policy ?? {
              generalAccess: 'restricted',
              generalRole: 'viewer',
              collaborators: {},
              invitedEmails: [],
            },
            isShared: Boolean(policy && (policy.generalAccess === 'anyone_with_link' || policy.invitedEmails?.length)),
          }
        })
      const groups = await Promise.all(projects.map((project) => workspaceStore.listBoards(project.id)))
      if (generation !== activation || uid !== activeUserId) return { projects: [], boards: [] }
      const boards: WorkspaceBoard[] = groups.flatMap((group, index) =>
        group.map((board) => {
          const project = projects[index],
            policy = boardPolicies.get(board.id)
          // Only seed a verified default after the metadata request completed successfully.
          if (policies)
            sharingService.rememberShareConfig(
              {
                ...(policy ?? {
                  boardId: board.id,
                  projectId: project.id,
                  boardName: board.name,
                  ownerId: uid ?? 'local-user',
                  ownerName: '',
                  createdAt: board.createdAt,
                  updatedAt: board.updatedAt,
                  generalAccess: 'restricted',
                  generalRole: 'viewer',
                  collaborators: {},
                  invitedEmails: [],
                  inheritProjectAccess: true,
                }),
                projectPolicy: project.sharePolicy,
              },
              uid ?? 'local-user',
            )
          return {
            ...board,
            project,
            role: 'owner' as const,
            inheritProjectAccess: policy?.inheritProjectAccess !== false,
            isPrivate:
              policy?.inheritProjectAccess === false &&
              policy.generalAccess === 'restricted' &&
              !policy.invitedEmails?.length,
          }
        }),
      )
      for (const project of shared.projects) {
        if (projects.some((owned) => owned.id === project.id)) continue
        project.archived = personalArchives[project.id] === true
        projects.push(project)
        boards.push(
          ...shared.boards.filter((board) => board.projectId === project.id).map((board) => ({ ...board, project })),
        )
      }
      // Boards shared with this user directly (not through their project) are grouped under one
      // "Shared with me" section; the invitation grants no access to the parent project.
      const direct = ('directBoards' in shared ? shared.directBoards : undefined)?.filter(
        (board) => !boards.some((known) => known.id === board.id),
      )
      if (direct?.length) {
        const group = sharedWithMeProject(direct)
        projects.push(group)
        boards.push(
          ...direct.map(({ project: _parent, ...board }) => ({ ...board, projectId: group.id, project: group })),
        )
      }
      return { projects, boards }
    })()
    workspaceRequests.set(key, request)
    void request
      .finally(() => {
        if (workspaceRequests.get(key) === request) workspaceRequests.delete(key)
      })
      .catch(() => {})
    return request
  },
  async flushCloud() {
    if (!activeUserId) return
    if (!navigator.onLine) throw new Error('Connect to the internet to update cloud projects and sharing.')
    await syncWorkspace(activeUserId)
    await syncWorkspace(activeUserId)
  },
  /**
   * The first scene head of a board created on this device needs its metadata document in
   * the cloud (rules bind the head to it, B20). Flushes the workspace until the board is synced.
   * Returns false when it could not be confirmed (offline, deleted project, timeout).
   */
  async ensureBoardInCloud(boardId: string, timeoutMs = 15_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const board = await workspaceStore.loadBoard(boardId)
      if (!board) return false
      if (board.syncStatus === 'synced') return true
      if (board.syncStatus === 'sync-blocked' || !navigator.onLine) return false
      await workspaceApi.flushCloud().catch(() => {})
      const after = await workspaceStore.loadBoard(boardId)
      if (after?.syncStatus === 'synced') return true
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    return false
  },
  async renameProject(projectId: string, name: string) {
    const local = (await workspaceStore.listProjects()).find((project) => project.id === projectId)
    const project: VisibleProject | undefined =
      local ?? (await projectService.list(projectId)).projects.find((project) => project.id === projectId)
    // Rename and delete are owner-only (the server enforces the same rule).
    if (!project || !isOwnerProject(project)) throw new Error('Only the project owner can manage this project.')
    if (getFirestoreDb()) {
      const parent = await getDoc(doc(getFirestoreDb()!, 'users', activeUserId!, 'projects', projectId))
      if (!parent.exists()) await workspaceApi.flushCloud()
      await projectService.manage(projectId, 'rename', { name })
    }
    await workspaceStore.upsertProject({ ...project, name: name.trim(), updatedAt: new Date().toISOString() })
    emitWorkspaceChange()
  },
  async archiveProject(projectId: string, archived: boolean) {
    const db = getFirestoreDb()
    if (!db || !activeUserId) throw new Error('Sign in to archive projects.')
    const preferences = archivePreferences(activeUserId)
    localStorage.setItem(archiveKey(activeUserId), JSON.stringify({ ...preferences, [projectId]: archived }))
    const pending = setDoc(doc(db, 'users', activeUserId, 'projectPreferences', projectId), { archived })
    emitWorkspaceChange()
    if (navigator.onLine) {
      try {
        await pending
      } catch (error) {
        localStorage.setItem(archiveKey(activeUserId), JSON.stringify(preferences))
        emitWorkspaceChange()
        throw error
      }
    } else void pending.catch((error) => console.error('Archive preference sync failed:', error))
  },
  async deleteProject(projectId: string) {
    const local = (await workspaceStore.listProjects()).find((project) => project.id === projectId)
    const project: VisibleProject | undefined =
      local ?? (await projectService.list(projectId)).projects.find((project) => project.id === projectId)
    // Rename and delete are owner-only (the server enforces the same rule).
    if (!project || !isOwnerProject(project)) throw new Error('Only the project owner can manage this project.')
    await workspaceApi.flushCloud()
    await projectService.manage(projectId, 'delete')
    await workspaceStore.upsertProject({ ...project, deletedAt: new Date().toISOString() })
    emitWorkspaceChange()
  },
  async createBoard(projectId: string, name: string) {
    const project = (await workspaceApi.listWorkspace()).projects.find((project) => project.id === projectId)
    if (project?.isShared) {
      const board = await projectService.createBoard(projectId, name)
      if (isOwnerProject(project)) await workspaceStore.upsertBoard(board)
      emitWorkspaceChange()
      return board
    }
    const board = await workspaceStore.createBoard(projectId, name)
    queueSync()
    return board
  },
  async createProject(name: string) {
    const project = await workspaceStore.createProject(name, activeUserId ?? 'local-user')
    dirtyProjectIds.add(project.id)
    queueSync()
    return project
  },
  async deleteBoard(boardId: string) {
    const board = await workspaceStore.loadBoard(boardId)
    if (!board) throw new Error('Only the owner can delete a board.')
    if (getFirestoreDb()) {
      await workspaceApi.flushCloud()
      await projectService.boardAccess(boardId, board.projectId, 'delete')
    }
    await workspaceStore.deleteBoard(boardId)
    queueSync()
  },
  async loadBoard(boardId: string): Promise<BoardDocument | null> {
    const document = await workspaceStore.loadBoard(boardId)
    return document?.active ? document : null
  },
  async renameBoard(boardId: string, name: string): Promise<BoardDocument | null> {
    await workspaceStore.bootstrap()
    const document = await workspaceStore.loadBoard(boardId)
    if (!document?.active) return null
    const ownedProject = (await workspaceStore.listProjects(true)).find((project) => project.id === document.projectId)
    // Shared editors can have a local board shadow; they rename through `renameBoardV2`.
    if (!ownedProject || ownedProject.ownerId !== (activeUserId ?? 'local-user')) return null
    const trimmed = name.trim() || 'Untitled'
    const updated: BoardDocument = {
      ...document,
      name: trimmed,
    }
    return saveBoard(updated, {
      reason: 'rename',
      changedFields: { name: true },
      expectedFence: document.cloudRestoreFence,
      fieldBases: { nameRevision: document.cloudNameRevision },
      // The workspace sync publishes the name with the metadata; nothing publishes a history entry.
      skipOutbox: true,
    })
  },
  async activateCloudWorkspace(userId: string) {
    if (activeUserId === userId) return
    workspaceApi.deactivateCloudWorkspace()
    activeUserId = userId
    setWorkspaceIdentity(userId)
    const generation = activation
    await workspaceStore.bootstrap()
    if (activation !== generation || activeUserId !== userId) return
    for (const board of await workspaceStore.listBoardsForSync(true)) {
      if (board.syncStatus === 'sync-blocked') deletedProjectIds.add(board.projectId)
    }
    const claimedProjectIds = await workspaceStore.claimLocalProjects(userId)
    claimedProjectIds.forEach((projectId) => dirtyProjectIds.add(projectId))
    subscribeToRemoteWorkspace(userId)
    emitWorkspaceChange()
    const boards = await workspaceStore.listBoardsForSync()
    if (activation !== generation || activeUserId !== userId) return
    if (
      boards.some((board) => board.syncStatus === 'local-only' || board.syncStatus === 'sync-failed') ||
      dirtyProjectIds.size
    )
      queueSync()
  },
  deactivateCloudWorkspace() {
    activation++
    if (syncTimer) window.clearTimeout(syncTimer)
    syncTimer = undefined
    dirtyProjectIds.clear()
    deletedProjectIds.clear()
    liveCloudProjectIds = new Set()
    activeUserId = null
    setWorkspaceIdentity(null)
    emitWorkspaceChange()
    for (const unsubscribe of projectListeners.values()) unsubscribe()
    projectListeners.clear()
    projectsListener?.()
    projectsListener = undefined
  },
}

async function saveBoard(document: BoardDocument, options: HistorySaveOptions) {
  const saved = await workspaceStore.saveBoard(document, options)
  emitWorkspaceChange()
  if (deletedProjectIds.has(saved.projectId)) {
    await blockProjectSync(saved.projectId)
    return (await workspaceStore.loadBoard(saved.id))!
  }
  queueSync()
  return saved
}
