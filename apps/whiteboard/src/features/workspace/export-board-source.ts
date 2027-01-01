// Where a bulk export reads from: the boards the user may export (enumerateExportBoards) and the
// scene of each one (captureBoard). Rendering and archiving are in export-boards.ts.
import type { BoardScene } from '@agentic-whiteboard/storage'
import { collection, getDocs, query, where, type Firestore, type QuerySnapshot } from 'firebase/firestore'
import { getFirebaseAuth, getFirestoreDb } from '../../lib/firebase'
import { workspaceApi, workspaceStore, workspaceValue, type WorkspaceBoard } from './workspace-api'
import { projectService, type VisibleProject } from '../sharing/project-service'
import { sceneReader, type ReadScene } from '../scenes/scene-reader'
import { boardCoreServices, ensureV2Head } from '../scenes/scene-reader-v2'
import { localKeyValueBackend } from '../board-core/services'
import { LocalSceneStore } from '../board-core/local-scene-store'
import { mergeElements } from '../board-core/merge'
import { unavailableImageIds } from '../board-core/scene-reader-core'

export type ExportBoard = WorkspaceBoard & { cloudStored?: boolean }
type SharedInventory = Awaited<ReturnType<typeof projectService.list>>
/** '' is the current scene; 'local' / 'cloud' name the two sides when they are exported separately. */
export type ExportVariant = '' | 'local' | 'cloud'
export type Capture = { scenes: { scene: BoardScene; variant: ExportVariant }[]; localEdits: boolean }

async function localInventory() {
  await workspaceStore.bootstrap()
  const projects = await workspaceStore.listProjects()
  const boards = (
    await Promise.all(
      projects.map(async (project) =>
        (await workspaceStore.listBoards(project.id)).map((board) => ({ ...board, project })),
      ),
    )
  ).flat()
  return { projects, boards }
}

/** Applies the cloud project list: drops deleted projects, adds owned ones. Returns the deleted ids. */
function applyRemoteProjects(
  projects: Map<string, VisibleProject>,
  remoteProjects: QuerySnapshot | null,
  projectId: string | undefined,
  uid: string | undefined,
) {
  const deleted = new Set<string>()
  for (const snapshot of remoteProjects?.docs ?? []) {
    if (snapshot.data().deletedAt) {
      deleted.add(snapshot.id)
      projects.delete(snapshot.id)
    } else if (!projectId || snapshot.id === projectId) {
      projects.set(snapshot.id, {
        ...(workspaceValue(snapshot.data()) as VisibleProject),
        id: snapshot.id,
        ownerId: uid!,
      })
    }
  }
  return deleted
}

/** Query every cloud-owned project even before workspace listeners hydrate RxDB. */
async function addCloudBoards(
  boards: Map<string, ExportBoard>,
  projects: Map<string, VisibleProject>,
  remoteProjects: QuerySnapshot,
  db: Firestore,
  uid: string,
) {
  for (const project of projects.values()) {
    if (project.ownerId !== uid || !remoteProjects.docs.some((snapshot) => snapshot.id === project.id)) continue
    const snapshots = await getDocs(
      query(collection(db, 'users', uid, 'projects', project.id, 'boards'), where('active', 'in', [true, false])),
    )
    for (const snapshot of snapshots.docs) {
      const remote = workspaceValue(snapshot.data()) as WorkspaceBoard
      if (remote.active === false) boards.delete(snapshot.id)
      else
        boards.set(snapshot.id, {
          ...remote,
          scene: undefined,
          cloudStored: true,
          id: snapshot.id,
          projectId: project.id,
          project,
        })
    }
  }
}

function addSharedBoards(
  boards: Map<string, ExportBoard>,
  projects: Map<string, VisibleProject>,
  shared: SharedInventory | null,
) {
  for (const board of shared?.boards ?? []) {
    const project = projects.get(board.projectId)
    if (project) boards.set(board.id, { ...board, project })
  }
  for (const board of shared?.directBoards ?? []) if (!boards.has(board.id)) boards.set(board.id, board)
}

export async function enumerateExportBoards(projectId?: string, includeShared = false): Promise<ExportBoard[]> {
  const uid = getFirebaseAuth()?.currentUser?.uid
  const db = getFirestoreDb()
  const online = Boolean(db && uid && navigator.onLine)
  const [workspace, remoteProjects, shared] = await Promise.all([
    projectId ? workspaceApi.listWorkspace(projectId) : localInventory(),
    online ? getDocs(collection(db!, 'users', uid!, 'projects')) : Promise.resolve(null),
    online && includeShared && !projectId ? projectService.list(undefined, false, true) : Promise.resolve(null),
  ])
  const ownerId = uid ?? 'local-user'
  const visible = (project: VisibleProject) =>
    projectId ? project.id === projectId : project.ownerId === ownerId || includeShared
  const projects = new Map<string, VisibleProject>(
    workspace.projects.filter(visible).map((project) => [project.id, project]),
  )
  const deleted = applyRemoteProjects(projects, remoteProjects, projectId, uid)
  for (const project of shared?.projects ?? []) projects.set(project.id, project)
  const boards = new Map<string, ExportBoard>(
    workspace.boards
      .filter((board) => projects.has(board.projectId) && !deleted.has(board.projectId))
      .map((board) => [board.id, board]),
  )
  if (online && remoteProjects) await addCloudBoards(boards, projects, remoteProjects, db!, uid!)
  addSharedBoards(boards, projects, shared)
  return [...boards.values()]
}

// ---------------------------------------------------------------------------------------------
// What each board contains

type LocalRecord = Awaited<ReturnType<LocalSceneStore['read']>>

const emptyScene = (): BoardScene =>
  ({ elements: [], appState: { viewBackgroundColor: 'transparent' }, files: {} }) as unknown as BoardScene

const single = (scene: BoardScene, localEdits = false): Capture => ({ scenes: [{ scene, variant: '' }], localEdits })

/**
 * The user's own board that the cloud does not list yet (created here, metadata still syncing). The
 * server refuses to migrate it, as it does a board without access, but nothing was revoked.
 */
const onlyOnThisDevice = (board: ExportBoard) =>
  !board.cloudStored && [getFirebaseAuth()?.currentUser?.uid, 'local-user'].includes(board.project.ownerId)

/** Reads the committed head, migrating a board never opened on v2 like the editor's first open. */
async function readCloud(
  board: ExportBoard,
  knownFiles: BoardScene['files'],
  cloudReadable: boolean,
  hasLocal: boolean,
) {
  let cloud: ReadScene | null = cloudReadable && navigator.onLine ? await sceneReader.load(board.id, knownFiles) : null
  // Confirmed by the server: the board has no content to export.
  let confirmedEmpty = !cloudReadable
  if (!cloud && !hasLocal && cloudReadable && navigator.onLine) {
    // Never opened on v2 (no head, no local record). Any reader may migrate; the server writes an
    // empty head for a board without content.
    const outcome = await ensureV2Head(board.id, board.projectId)
    // The reason is the callable's own code: `functions/permission-denied`.
    if (outcome.status === 'skipped' && outcome.reason.endsWith('permission-denied') && !onlyOnThisDevice(board))
      throw new Error('Board access was revoked or the board was deleted.')
    if (outcome.status !== 'skipped') {
      cloud = await sceneReader.load(board.id, knownFiles)
      confirmedEmpty = true
    }
  }
  return { cloud, confirmedEmpty }
}

/** A board whose content is still in the local workspace store (local-only, or not yet in the cloud). */
async function captureLegacy(boardId: string, confirmedEmpty: boolean): Promise<Capture> {
  const legacy = (await workspaceApi.loadBoard(boardId).catch(() => null))?.scene
  if (legacy?.elements?.length) return single({ ...legacy, files: legacy.files ?? {} })
  if (!confirmedEmpty && !navigator.onLine)
    throw new Error('Board has no readable scene on this device. Connect to the internet and try again.')
  return single(emptyScene())
}

function captureMerged(cloud: ReadScene, local: LocalRecord | null): Capture {
  const scene: BoardScene = local?.pending
    ? {
        ...cloud.scene,
        elements: mergeElements(local.scene.elements as any[], cloud.scene.elements as any[]) as BoardScene['elements'],
        appState: { ...cloud.scene.appState, ...local.scene.appState } as BoardScene['appState'],
        files: { ...cloud.scene.files, ...(local.scene.files as BoardScene['files']) },
      }
    : cloud.scene
  // B80: never export a board without its images; the failure is retried with `previous`.
  const missing = unavailableImageIds(scene as never, cloud.missingFileIds)
  if (missing.length)
    throw new Error(
      `${missing.length} image${missing.length === 1 ? '' : 's'} could not be loaded from the cloud. Try the export again later.`,
    )
  return single(scene, Boolean(local?.pending))
}

/**
 * The committed head plus this device's unsynced edits (merged LWW), so an
 * export taken while offline or mid-save still contains the latest drawing.
 */
export async function captureBoard(board: ExportBoard): Promise<Capture> {
  const uid = getFirebaseAuth()?.currentUser?.uid ?? null
  // Guest ("continue without signing in") boards never touch the network (B47), as in the editor.
  const guestLocal = !uid && (!board.project.ownerId || board.project.ownerId === 'local-user')
  const cloudReadable = Boolean(boardCoreServices()) && !guestLocal
  const local = await new LocalSceneStore({ backend: localKeyValueBackend(), boardId: board.id, ownerUid: uid })
    .read()
    .catch(() => null)
  const knownFiles = (local?.scene.files ?? {}) as BoardScene['files']
  const { cloud, confirmedEmpty } = await readCloud(board, knownFiles, cloudReadable, Boolean(local))
  if (cloud) return captureMerged(cloud, local)
  if (local) return single(local.scene as unknown as BoardScene, Boolean(local.pending))
  return captureLegacy(board.id, confirmedEmpty)
}
