// Public types of the workspace store (index.ts).
import type { HistorySaveOptions } from './history-types'
import type { AcknowledgeOptions } from './board-acknowledgement'

export type ProjectRole = 'owner' | 'editor' | 'viewer'
export type BoardSyncStatus = 'local-only' | 'synced' | 'sync-failed' | 'sync-blocked' | 'conflict'
export type ProjectMember = { principalId: string; role: ProjectRole }

export type Project = {
  id: string
  name: string
  ownerId: string
  members: ProjectMember[]
  createdAt: string
  updatedAt: string
  deletedAt?: string | null
  revision?: number
}
export type Board = {
  id: string
  projectId: string
  name: string
  active: boolean
  createdAt: string
  updatedAt: string
  syncStatus: BoardSyncStatus
  /** Monotonic local revision used to detect concurrent full-scene writes. */
  revision: number
  /** Cloud revision from which this local edit was made. */
  baseRevision: number
  /** Canonical cloud head identity; independent of this device's local revision. */
  cloudRevisionId?: string
  cloudGeneration?: number
  cloudVersionId?: string
  cloudRestoreFence?: number
  cloudNameRevision?: number
  /** Metadata discovered, but no complete local scene has been hydrated yet. */
  cloudScenePending?: boolean
  syncAttempts: number
  nextSyncAt: string | null
  lastSyncError: string | null
  scene?: BoardScene
}
export type BoardFile = {
  id: string
  dataURL: string
  mimeType: string
  created: number
  lastRetrieved?: number
  storagePath?: string
}
export type BoardScene = {
  elements: Record<string, unknown>[]
  appState: Record<string, unknown>
  /** Includes deleted elements' assets so undo remains possible. */
  files?: Record<string, BoardFile>
  /** Server-authored compact tombstones; these are metadata, never Excalidraw elements. */
  deletionLedger?: Array<{
    id: string
    version: number
    versionNonce: number
    firstObservedDeletedAt: string
    compacted: boolean
  }>
}
export type BoardDocument = Board & { scene: BoardScene; formatVersion: 1 }
export type WorkspaceBootstrap = { project: Project | null; board: BoardDocument | null }

/** Product-level boundary for local, desktop, and cloud persistence adapters. */
export interface WorkspaceStore {
  bootstrap(): Promise<WorkspaceBootstrap>
  listProjects(includeDeleted?: boolean): Promise<Project[]>
  claimLocalProjects(ownerId: string): Promise<string[]>
  createProject(name: string, ownerId: string): Promise<Project>
  listBoards(projectId: string): Promise<Board[]>
  createBoard(projectId: string, name: string): Promise<BoardDocument>
  loadBoard(boardId: string): Promise<BoardDocument | null>
  saveBoard(document: BoardDocument, options?: HistorySaveOptions): Promise<BoardDocument>
  upsertProject(project: Project): Promise<void>
  upsertBoard(document: BoardDocument): Promise<void>
  upsertBoardMetadata(document: BoardDocument): Promise<void>
  markBoardSynced(boardId: string, revision: number): Promise<void>
  acknowledgeBoardScene(
    boardId: string,
    revision: number,
    scene: BoardScene,
    cloudRevisionId: string,
    cloudGeneration: number,
    options?: AcknowledgeOptions,
  ): Promise<void>
  markBoardSyncFailed(boardId: string, error: string, nextSyncAt: string): Promise<void>
  markBoardSyncBlocked(boardId: string, error: string): Promise<void>
  resumeBoardSync(boardId: string): Promise<void>
  listBoardsForSync(includeDeletedProjects?: boolean): Promise<Board[]>
  deleteBoard(boardId: string): Promise<void>
}
