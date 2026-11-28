import { RxDbWorkspaceStore, setWorkspaceIdentity } from '@agentic-whiteboard/storage'
import type { Board, BoardDocument, HistorySaveOptions, Project } from '@agentic-whiteboard/storage'
import {
  collection,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  runTransaction,
  setDoc,
  where,
  type DocumentChange,
  type QueryDocumentSnapshot,
} from 'firebase/firestore'
import { getFirestoreDb } from '../../lib/firebase'
import { sharingService, type BoardShareConfig } from '../sharing/sharing-service'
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
    .sort((left, right) => left.localeCompare(right))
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
/**
 * Counts `workspace-changed` events. A listing records the count it saw before reading the local
 * store, so the home page can tell whether a burst of changes is already in the list it has (the
 * first listing waits for the initial sync, whose own events would otherwise list everything again).
 */
let changeVersion = 0
window.addEventListener('workspace-changed', () => changeVersion++)
export const workspaceChangeVersion = () => changeVersion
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
/** Settles once the first server copy of the user's projects and their boards is stored locally. */
let initialDiscovery: Promise<void> | undefined
let discoveryDone: (() => void) | undefined
const DISCOVERY_WAIT_MS = 3_000

/**
 * A device that holds none of this user's projects yet (first sign-in here, cleared storage) waits
 * for the first server copy of the workspace, so the list renders complete once instead of growing
 * (and shifting) while sync fills the local store. Bounded, so an offline start is not held up.
 */
async function awaitFirstDiscovery() {
  const pending = initialDiscovery
  if (!pending || (await workspaceStore.listProjects()).length) return
  await Promise.race([pending, new Promise((resolve) => window.setTimeout(resolve, DISCOVERY_WAIT_MS))])
}
/**
 * Archive preferences (`users/{uid}/projectPreferences`), kept current by one listener while the
 * workspace page is shown: a listing reads them from memory instead of querying the collection each
 * time (on load, on every change and on every poll). The page's first listing starts the listener and
 * the page stops it when it closes (`releaseArchivePreferences`), so board pages never carry it.
 */
let preferencesListener: (() => void) | undefined
let cloudArchives: Record<string, boolean> | null = null
let preferencesReady: Promise<void> | undefined
let preferencesSettled: (() => void) | undefined
/** A listing used the preferences before the first server copy arrived (it waits at most 3 s). */
let archivesListedEarly = false

/**
 * The archive flags for a listing. With the listener (`follow`: the workspace page lists), waits for
 * its first server copy, at most 3 s once (after a timeout, listings use what this device has and the
 * server copy refreshes them), and returns null: the listing reads `cloudArchives`. Without it (a
 * listing from elsewhere, such as export), reads the collection once.
 */
async function archivePreferencesFromCloud(uid: string, follow: boolean): Promise<Record<string, boolean> | null> {
  const db = getFirestoreDb()
  if (!db || uid !== activeUserId) return null
  if (follow && !preferencesListener) subscribeToArchivePreferences({ db, userId: uid, generation: activation })
  if (!preferencesListener) {
    const snapshot = await getDocs(collection(db, 'users', uid, 'projectPreferences'))
    return Object.fromEntries(snapshot.docs.map((entry) => [entry.id, entry.data().archived === true]))
  }
  const pending = preferencesReady
  if (!pending) return null
  await Promise.race([pending, new Promise((resolve) => window.setTimeout(resolve, DISCOVERY_WAIT_MS))])
  if (preferencesReady === pending && preferencesSettled) {
    archivesListedEarly = true
    preferencesReady = undefined
  }
  return null
}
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

/**
 * Boards and projects created on this device a moment ago (id -> sync not before, ms). The board's
 * first open writes their missing documents itself (`migrateBoardToV2({ create })`); syncing them
 * at the same moment makes this device's transaction and the server's contend for the same
 * documents, and contention retries can hold the new board's first open for seconds. The background
 * sync leaves them alone for a short while and then merges the same metadata; an explicit flush
 * (`flushCloud`, `ensureBoardInCloud`) does not wait.
 */
const FIRST_SYNC_GRACE_MS = 5_000
const freshIds = new Map<string, number>()
const holdFirstSync = (id: string) => freshIds.set(id, Date.now() + FIRST_SYNC_GRACE_MS)
function isHeld(id: string) {
  const until = freshIds.get(id)
  if (until === undefined) return false
  if (until > Date.now()) return true
  freshIds.delete(id)
  return false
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

/** One workspace sync run; it stops as soon as the user signs out or switches. */
type SyncRun = { db: NonNullable<ReturnType<typeof getFirestoreDb>>; userId: string; generation: number }
const isStale = (run: SyncRun) => activation !== run.generation || activeUserId !== run.userId
const needsUpload = (board: Pick<Board, 'syncStatus'>) =>
  board.syncStatus === 'local-only' || board.syncStatus === 'sync-failed'

/** Create the project document if missing. 'stop' ends the run (stale, or not the owner's project). */
async function syncProject(run: SyncRun, project: Project): Promise<'stop' | 'next'> {
  // Only there for an unsynced board, and the server just showed it live: the board
  // transaction re-checks it, so a separate read-only transaction adds nothing.
  if (!dirtyProjectIds.has(project.id) && liveCloudProjectIds.has(project.id)) return 'next'
  try {
    if (isStale(run) || project.ownerId !== run.userId) return 'stop'
    const projectRef = doc(run.db, 'users', run.userId, 'projects', project.id)
    await runTransaction(run.db, async (transaction) => {
      const existing = await transaction.get(projectRef)
      if (!existing.exists()) transaction.set(projectRef, firestoreValue(project))
      else if (isProjectDeleted(existing.data())) throw new DeletedProjectError(PROJECT_DELETED_MESSAGE)
    })
    if (!isStale(run)) liveCloudProjectIds.add(project.id)
    dirtyProjectIds.delete(project.id)
  } catch (error) {
    if (error instanceof DeletedProjectError) await blockProjectSync(project.id)
    else dirtyProjectIds.add(project.id)
  }
  return 'next'
}

/** Write one board's metadata document (the scene lives in sceneHeads) and mark it synced. */
async function writeBoardMetadata(run: SyncRun, boardId: string) {
  const { db, userId } = run
  const current = await workspaceStore.loadBoard(boardId)
  if (!current || !needsUpload(current)) return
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
    if (!parent.exists() || isProjectDeleted(parent.data())) throw new DeletedProjectError(PROJECT_DELETED_MESSAGE)
    if ('error' in remoteOrError) throw remoteOrError.error
    const remote = remoteOrError
    const remoteDeleted = remote.exists() && remote.data().active === false
    if (remoteDeleted && current.active) throw new Error('Board was deleted.')
    // A tombstone already present in Firestore is terminal. Updating it
    // again is denied by the rules (updates require resource.active),
    // and retrying that write only creates a permanent 403 loop.
    if (!current.active && (!remote.exists() || remoteDeleted)) return
    const { scene: _scene, ...metadata } = cloudBoard(current)
    transaction.set(ref, firestoreValue(metadata) as Record<string, unknown>, { merge: true })
  })
  if (isStale(run)) return
  liveCloudProjectIds.add(current.projectId)
  await workspaceStore.markBoardSynced(current.id, current.revision)
}

/** True when a failed board write means its project was deleted (the rules then deny writes). */
async function failedBecauseProjectDeleted(run: SyncRun, board: Board, error: unknown) {
  if (error instanceof DeletedProjectError || deletedProjectIds.has(board.projectId)) return true
  if ((error as { code?: string })?.code !== 'permission-denied') return false
  try {
    return isProjectDeleted((await getDoc(doc(run.db, 'users', run.userId, 'projects', board.projectId))).data())
  } catch {
    return false // Keep transient/auth failures on the normal retry path.
  }
}

/** Upload one board's metadata. 'stop' ends the run (the user changed). */
async function syncBoard(run: SyncRun, board: Board): Promise<'stop' | 'next'> {
  if (deletedProjectIds.has(board.projectId)) {
    await blockProjectSync(board.projectId)
    return 'next'
  }
  if (isStale(run)) return 'stop'
  const wait = Math.max(0, nextWriteAt - Date.now())
  if (wait) await new Promise<void>((resolve) => window.setTimeout(resolve, wait))
  nextWriteAt = Date.now() + MIN_WRITE_INTERVAL_MS
  try {
    await withSyncLock(() => writeBoardMetadata(run, board.id))
  } catch (error) {
    if (isStale(run)) return 'stop'
    if (await failedBecauseProjectDeleted(run, board, error)) {
      await blockProjectSync(board.projectId)
      return 'next'
    }
    const current = await workspaceStore.loadBoard(board.id)
    const nextAttempt = (current?.syncAttempts ?? 0) + 1
    await workspaceStore.markBoardSyncFailed(board.id, errorMessage(error), retryAt(nextAttempt))
  }
  return 'next'
}

/** Queue the next run for boards saved meanwhile, and a timer for the earliest retry. */
async function scheduleRemainingSync() {
  const remaining = await workspaceStore.listBoardsForSync()
  // A save can arrive after this run captured its board list or while its
  // acknowledgement was in flight. A timer consumed by that run must not
  // strand the newer revision in IndexedDB.
  if (remaining.some((board) => board.syncStatus === 'local-only' && !board.nextSyncAt && !isHeld(board.id))) queueSync()
  const held = [...freshIds.values()].filter((until) => until > Date.now())
  if (held.length) window.setTimeout(queueSync, Math.min(...held) - Date.now())
  const pending = remaining
    .filter((board) => needsUpload(board) && board.nextSyncAt)
    .map((board) => new Date(board.nextSyncAt!).getTime())
  if (pending.length) window.setTimeout(queueSync, Math.max(0, Math.min(...pending) - Date.now()))
}

/** `force`: an explicit flush, which also syncs boards and projects created a moment ago. */
async function performWorkspaceSync(userId: string, force: boolean) {
  const db = getFirestoreDb()
  if (!db) return
  const run: SyncRun = { db, userId, generation: activation }
  const [projects, boards] = await Promise.all([workspaceStore.listProjects(), workspaceStore.listBoardsForSync()])
  if (isStale(run)) return
  const now = new Date().toISOString()
  const due = (board: Board) => !board.nextSyncAt || board.nextSyncAt <= now
  const unsyncedBoards = boards.filter((board) => needsUpload(board) && due(board) && (force || !isHeld(board.id)))
  const projectIds = new Set([
    ...[...dirtyProjectIds].filter((id) => force || !isHeld(id)),
    ...unsyncedBoards.map((board) => board.projectId),
  ])
  for (const project of projects.filter((item) => projectIds.has(item.id)))
    if ((await syncProject(run, project)) === 'stop') return
  for (const board of unsyncedBoards) if ((await syncBoard(run, board)) === 'stop') return
  await scheduleRemainingSync()
}

async function syncWorkspace(userId: string, force = false) {
  if (syncInFlight) {
    await syncInFlight
    return
  }
  syncInFlight = performWorkspaceSync(userId, force).finally(() => {
    syncInFlight = undefined
  })
  await syncInFlight
}

/** The fields a metadata upsert can change on a synced board. */
const boardFingerprint = (board: Pick<Board, 'name' | 'active' | 'createdAt' | 'updatedAt'>) =>
  JSON.stringify([board.name, board.active, board.createdAt, board.updatedAt])

/**
 * Store one remote board's metadata (scenes live in sceneHeads and are read on open). `known`:
 * the local copy's fingerprint; the workspace is told only when the upsert changes something.
 */
function applyRemoteBoard(run: SyncRun, projectId: string, change: DocumentChange, known?: string) {
  const remote = {
    ...(workspaceValue(change.doc.data()) as BoardDocument),
    id: change.doc.id,
    projectId,
    active: change.type !== 'removed',
  }
  return (async () => {
    if (isStale(run) || deletedProjectIds.has(projectId)) return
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
    if (known !== boardFingerprint(remote)) emitWorkspaceChange()
  })().catch((error) => console.error(`Failed to restore cloud board ${remote.id}:`, error))
}

/** True when patching `local` with `project` would change nothing. */
const sameProject = (project: Project, local: Project | undefined) =>
  Boolean(local) &&
  Object.entries(project).every(
    ([key, value]) => JSON.stringify(value) === JSON.stringify((local as Record<string, unknown>)[key]),
  )

/**
 * Store one remote project, then follow its active boards. Returns, for a newly followed project,
 * a promise that settles once its first board snapshot is in the local store.
 */
async function applyRemoteProject(
  run: SyncRun,
  projectSnapshot: QueryDocumentSnapshot,
  local?: Project,
): Promise<Promise<void> | undefined> {
  const { db, userId } = run
  const stored = projectSnapshot.data() as Project
  const project: Project = { ...stored, id: projectSnapshot.id, ownerId: userId }
  if (!project.deletedAt && (stored.ownerId !== userId || stored.id !== project.id))
    void projectService
      .manage(project.id, 'repair')
      .catch((error) => console.error('Legacy project repair failed:', error))
  const unchanged = sameProject(project, local)
  await workspaceStore.upsertProject(project)
  if (isStale(run)) return
  if (!unchanged) emitWorkspaceChange()
  if (isProjectDeleted(project)) {
    if (!deletedProjectIds.has(project.id)) await blockProjectSync(project.id)
    return
  }
  await resumeProjectSync(project.id)
  if (projectListeners.has(project.id)) return
  let firstApplied!: () => void
  const first = new Promise<void>((resolve) => (firstApplied = resolve))
  const boards = query(collection(db, 'users', userId, 'projects', project.id, 'boards'), where('active', '==', true))
  projectListeners.set(
    project.id,
    onSnapshot(
      boards,
      (boardSnapshot) => {
        if (isStale(run) || deletedProjectIds.has(project.id)) return firstApplied()
        const changes = boardSnapshot.docChanges()
        void workspaceStore
          .listBoards(project.id)
          .catch(() => [] as Board[])
          .then((localBoards) => {
            const known = new Map(localBoards.map((board) => [board.id, boardFingerprint(board)]))
            return Promise.all(
              changes.map((change) => applyRemoteBoard(run, project.id, change, known.get(change.doc.id))),
            )
          })
          .finally(firstApplied)
      },
      () => firstApplied(),
    ),
  )
  return first
}

function subscribeToRemoteWorkspace(userId: string) {
  const db = getFirestoreDb()
  if (!db || projectsListener) return
  const run: SyncRun = { db, userId, generation: activation }
  const discovered = discoveryDone ?? (() => undefined)
  projectsListener = onSnapshot(
    collection(db, 'users', userId, 'projects'),
    (snapshot) => {
      // A cached snapshot is no proof that a project exists on the server.
      if (!snapshot.metadata.fromCache && !isStale(run))
        liveCloudProjectIds = new Set(
          snapshot.docs.filter((entry) => !isProjectDeleted(entry.data())).map((entry) => entry.id),
        )
      projectUpdates = projectUpdates
        .catch(console.error)
        .then(async () => {
          if (isStale(run)) return
          const local = new Map((await workspaceStore.listProjects(true)).map((project) => [project.id, project]))
          const firstBoards: Promise<void>[] = []
          for (const projectSnapshot of snapshot.docs) {
            if (isStale(run)) return
            const first = await applyRemoteProject(run, projectSnapshot, local.get(projectSnapshot.id))
            if (first) firstBoards.push(first)
          }
          if (!snapshot.metadata.fromCache) void Promise.all(firstBoards).then(() => discovered())
        })
        .catch(console.error)
    },
    discovered,
  )
}

function subscribeToArchivePreferences(run: SyncRun) {
  preferencesReady = new Promise<void>((resolve) => (preferencesSettled = resolve))
  archivesListedEarly = false
  const settle = () => {
    preferencesSettled?.()
    preferencesSettled = undefined
  }
  preferencesListener = onSnapshot(
    collection(run.db, 'users', run.userId, 'projectPreferences'),
    // Metadata changes too: a device with cached flags learns when the server has confirmed them.
    { includeMetadataChanges: true },
    (snapshot) => {
      if (isStale(run)) return
      const next = Object.fromEntries(snapshot.docs.map((entry) => [entry.id, entry.data().archived === true]))
      const changed = JSON.stringify(next) !== JSON.stringify(cloudArchives ?? {})
      cloudArchives = next
      const wasSettled = !preferencesSettled
      const first = !wasSettled && !snapshot.metadata.fromCache
      if (first) settle()
      // Listings wait for the first server copy; it refreshes the list only when one went ahead without it.
      if (changed && (wasSettled || (first && archivesListedEarly))) emitWorkspaceChange()
    },
    settle,
  )
}

function stopArchivePreferences() {
  preferencesListener?.()
  preferencesListener = undefined
  preferencesSettled?.()
  preferencesSettled = undefined
  preferencesReady = undefined
  archivesListedEarly = false
}

window.addEventListener('online', () => queueSync())

type WorkspaceMetadata = Awaited<ReturnType<typeof projectService.list>>
type OwnedPolicies = WorkspaceMetadata['ownedPolicies']
const defaultProjectPolicy = () => ({
  generalAccess: 'restricted' as const,
  generalRole: 'viewer' as const,
  collaborators: {},
  invitedEmails: [],
})

/** Sharing metadata, once the archive preferences and the first sync are in (all awaited together; no drawings). */
async function readWorkspaceMetadata(uid: string | null, projectId: string | undefined, follow: boolean) {
  const db = getFirestoreDb()
  const online = Boolean(db) && navigator.onLine
  const [shared, preferences] = await Promise.all([
    online
      ? projectService.list(projectId, Boolean(uid), Boolean(uid) && !projectId)
      : Promise.resolve({ projects: [], boards: [] } as WorkspaceMetadata),
    online && uid ? archivePreferencesFromCloud(uid, follow) : null,
    workspaceStore.bootstrap().then(() => (uid ? awaitFirstDiscovery() : undefined)),
  ])
  return { shared, preferences }
}

/** The user's own projects with their sharing policy and personal archive flag. */
async function listOwnedProjects(
  uid: string | null,
  projectId: string | undefined,
  policies: OwnedPolicies,
  archives: Record<string, boolean>,
): Promise<VisibleProject[]> {
  const projectPolicies = new Map(policies?.projects.map((policy) => [policy.projectId, policy]))
  return (await workspaceStore.listProjects())
    .filter((project) => (uid || !projectId) && !deletedProjectIds.has(project.id))
    .map((project) => {
      const policy = projectPolicies.get(project.id)
      return {
        ...project,
        role: 'owner' as const,
        archived: archives[project.id] === true,
        sharePolicy: policy ?? defaultProjectPolicy(),
        isShared: Boolean(policy && (policy.generalAccess === 'anyone_with_link' || policy.invitedEmails?.length)),
      }
    })
}

/** Seed the share dialog's policy cache: the board's own policy, else the default (inherits its project). */
function rememberBoardPolicy(board: Board, project: VisibleProject, owner: string, policy?: BoardShareConfig) {
  sharingService.rememberShareConfig(
    {
      ...(policy ?? {
        boardId: board.id,
        projectId: project.id,
        boardName: board.name,
        ownerId: owner,
        ownerName: '',
        createdAt: board.createdAt,
        updatedAt: board.updatedAt,
        ...defaultProjectPolicy(),
        inheritProjectAccess: true,
      }),
      projectPolicy: project.sharePolicy,
    },
    owner,
  )
}

/** Boards of the user's own projects; seeds the share-policy cache once the metadata is verified. */
function ownedBoards(
  projects: VisibleProject[],
  groups: Board[][],
  policies: OwnedPolicies,
  uid: string | null,
): WorkspaceBoard[] {
  const boardPolicies = new Map(policies?.boards.map((policy) => [policy.boardId, policy]))
  const owner = uid ?? 'local-user'
  return groups.flatMap((group, index) =>
    group.map((board) => {
      const project = projects[index]
      const policy = boardPolicies.get(board.id)
      // Only seed a verified default after the metadata request completed successfully.
      if (policies) rememberBoardPolicy(board, project, owner, policy)
      const isPrivate =
        policy?.inheritProjectAccess === false && policy.generalAccess === 'restricted' && !policy.invitedEmails?.length
      return {
        ...board,
        project,
        role: 'owner' as const,
        inheritProjectAccess: policy?.inheritProjectAccess !== false,
        isPrivate,
      }
    }),
  )
}

/**
 * Projects shared with the user, then boards shared with them directly (not through their project),
 * grouped under one "Shared with me" section; that invitation grants no access to the parent project.
 */
function addSharedProjects(
  projects: VisibleProject[],
  boards: WorkspaceBoard[],
  shared: WorkspaceMetadata,
  archives: Record<string, boolean>,
) {
  for (const project of shared.projects) {
    if (projects.some((owned) => owned.id === project.id)) continue
    project.archived = archives[project.id] === true
    projects.push(project)
    boards.push(
      ...shared.boards.filter((board) => board.projectId === project.id).map((board) => ({ ...board, project })),
    )
  }
  const direct = shared.directBoards?.filter((board) => !boards.some((known) => known.id === board.id))
  if (!direct?.length) return
  const group = sharedWithMeProject(direct)
  projects.push(group)
  boards.push(...direct.map(({ project: _parent, ...board }) => ({ ...board, projectId: group.id, project: group })))
}

export const workspaceApi = {
  /**
   * `version`: the `workspaceChangeVersion()` whose changes the listing includes.
   * `followPreferences`: the workspace page lists; keep the archive flags current with a listener
   * (until `releaseArchivePreferences`) instead of reading them for each listing.
   */
  listWorkspace(
    projectId?: string,
    { followPreferences = false }: { followPreferences?: boolean } = {},
  ): Promise<{ projects: VisibleProject[]; boards: WorkspaceBoard[]; version?: number }> {
    const uid = activeUserId,
      generation = activation
    const key = `${generation}:${uid ?? 'guest'}:${projectId ?? 'all'}`
    const existing = workspaceRequests.get(key)
    if (existing) return existing
    const request = (async () => {
      const isStaleList = () => generation !== activation || uid !== activeUserId
      const { shared, preferences } = await readWorkspaceMetadata(uid, projectId, followPreferences)
      if (isStaleList()) return { projects: [], boards: [] }
      // Every change counted so far is in the store (events follow the writes) or in memory.
      const version = changeVersion
      const archives = archivePreferences(uid ?? 'local-user')
      if (uid) Object.assign(archives, preferences ?? (preferencesListener ? cloudArchives : null))
      const policies = 'ownedPolicies' in shared ? shared.ownedPolicies : undefined
      const projects = await listOwnedProjects(uid, projectId, policies, archives)
      const groups = await Promise.all(projects.map((project) => workspaceStore.listBoards(project.id)))
      if (isStaleList()) return { projects: [], boards: [] }
      const boards = ownedBoards(projects, groups, policies, uid)
      addSharedProjects(projects, boards, shared, archives)
      return { projects, boards, version }
    })()
    workspaceRequests.set(key, request)
    void request
      .finally(() => {
        if (workspaceRequests.get(key) === request) workspaceRequests.delete(key)
      })
      .catch(() => {})
    return request
  },
  /** The workspace page closed: stop following the archive preferences. */
  releaseArchivePreferences() {
    stopArchivePreferences()
  },
  async flushCloud() {
    if (!activeUserId) return
    if (!navigator.onLine) throw new Error('Connect to the internet to update cloud projects and sharing.')
    await syncWorkspace(activeUserId, true)
    await syncWorkspace(activeUserId, true)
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
  /**
   * `knownProject`: the caller's already-loaded copy of the project (the workspace page has it).
   * Without one the workspace is listed first, which costs a callable round trip.
   */
  async createBoard(projectId: string, name: string, knownProject?: VisibleProject) {
    const project =
      knownProject?.id === projectId
        ? knownProject
        : (await workspaceApi.listWorkspace()).projects.find((project) => project.id === projectId)
    if (project?.isShared) {
      const board = await projectService.createBoard(projectId, name)
      if (isOwnerProject(project)) await workspaceStore.upsertBoard(board)
      emitWorkspaceChange()
      return board
    }
    const board = await workspaceStore.createBoard(projectId, name)
    // A new board has no policy of its own: its share dialog opens with the default at once. The
    // project's policy is the verified one from the list it was chosen from (a new project has none).
    if (project && activeUserId) rememberBoardPolicy(board, project, activeUserId)
    holdFirstSync(board.id)
    queueSync()
    return board
  },
  async createProject(name: string) {
    const project = await workspaceStore.createProject(name, activeUserId ?? 'local-user')
    dirtyProjectIds.add(project.id)
    holdFirstSync(project.id)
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
    // Pending from the start of the activation, so a list read before the remote listeners attach waits too.
    initialDiscovery = new Promise<void>((resolve) => (discoveryDone = resolve))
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
    freshIds.clear()
    liveCloudProjectIds = new Set()
    initialDiscovery = undefined
    discoveryDone = undefined
    stopArchivePreferences()
    cloudArchives = null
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
