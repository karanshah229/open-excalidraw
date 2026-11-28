import { boardHistoryStore, setBoardHistoryIdentity, type HistorySaveOptions } from './board-history'
export { mergeBoardScenes } from './scene-merge'
export * from './board-history'
import { database, normalizedBoard, plain, toBoard } from './workspace-database'
import { acknowledgedBoard, type AcknowledgeOptions } from './board-acknowledgement'
export * from './workspace-types'
import type { Board, BoardDocument, BoardScene, Project, WorkspaceBootstrap, WorkspaceStore } from './workspace-types'

const LOCAL_PRINCIPAL_ID = 'local-user'
let workspaceIdentity = LOCAL_PRINCIPAL_ID
export function setWorkspaceIdentity(userId: string | null) {
  workspaceIdentity = userId ?? LOCAL_PRINCIPAL_ID
  setBoardHistoryIdentity(userId)
}
const now = () => new Date().toISOString()
const newId = () => crypto.randomUUID()
const defaultScene = (): BoardScene => ({ elements: [], appState: { viewBackgroundColor: 'transparent' } })


export class RxDbWorkspaceStore implements WorkspaceStore {
  private bootstrapPromise?: Promise<WorkspaceBootstrap>

  bootstrap() {
    this.bootstrapPromise ??= this.bootstrapInternal()
    return this.bootstrapPromise
  }

  private async bootstrapInternal(): Promise<WorkspaceBootstrap> {
    const projects = await this.listProjects()
    if (projects.length > 0) {
      const project = projects[0]
      const boards = await this.listBoards(project.id)
      const board = boards[0] ? await this.loadBoard(boards[0].id) : null
      return { project, board }
    }

    return { project: null, board: null }
  }

  async listProjects(includeDeleted?: boolean): Promise<Project[]> {
    const db = await database()
    const documents = await (db.projects as any).find().exec()
    return documents
      .map(plain<Project>)
      .filter((project: Project) => project.ownerId === workspaceIdentity && (includeDeleted || !project.deletedAt))
      .toSorted((left: Project, right: Project) => right.updatedAt.localeCompare(left.updatedAt))
  }

  /** Assign offline user-created projects to the signed-in user before cloud sync. */
  async claimLocalProjects(ownerId: string): Promise<string[]> {
    const db = await database()
    const documents = await (db.projects as any).find({ selector: { ownerId: LOCAL_PRINCIPAL_ID } }).exec()

    const legitimateDocs: any[] = documents

    const claimedProjects = new Set(legitimateDocs.map((document: any) => plain<Project>(document).id))
    const allBoards = await (db.boards as any).find().exec()
    await boardHistoryStore.claimLocalBoards(
      allBoards.map(plain<BoardDocument>).filter((board: BoardDocument) => claimedProjects.has(board.projectId)).map((board: BoardDocument) => board.id),
      ownerId,
    )
    await Promise.all(
      legitimateDocs.map(async (document: any) => {
        const project = plain<Project>(document)
        const members = project.members.map((member) =>
          member.principalId === LOCAL_PRINCIPAL_ID ? { ...member, principalId: ownerId } : member,
        )
        if (!members.some((member) => member.principalId === ownerId && member.role === 'owner')) {
          members.unshift({ principalId: ownerId, role: 'owner' })
        }
        await document.incrementalPatch({ ownerId, members, updatedAt: now() })
      }),
    )

    return [...claimedProjects] as string[]
  }

  async createProject(name: string, ownerId: string): Promise<Project> {
    const timestamp = now()
    const project: Project = {
      id: newId(),
      name: name.trim() || 'Untitled project',
      ownerId,
      members: [{ principalId: ownerId, role: 'owner' }],
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    const db = await database()
    await (db.projects as any).insert(project)
    return project
  }

  async listBoards(projectId: string): Promise<Board[]> {
    const db = await database()
    if (!(await this.listProjects()).some((project) => project.id === projectId)) return []
    const documents = await (db.boards as any).find({ selector: { projectId } }).exec()
    const boards = new Map<string, BoardDocument>(documents.map((document: any) => {
      const board = plain<BoardDocument>(document)
      return [board.id, board]
    }))
    for (const document of await boardHistoryStore.listCurrentDocuments())
      if (document.projectId === projectId) boards.set(document.id, document)
    return [...boards.values()].filter((board) => board.active).map(toBoard)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
  }

  async createBoard(projectId: string, name: string): Promise<BoardDocument> {
    const parent = (await this.listProjects()).find((project) => project.id === projectId)
    if (!parent) throw new Error('Project is unavailable.')
    const timestamp = now()
    const document: BoardDocument = {
      id: newId(),
      projectId,
      name: name.trim() || 'Untitled',
      active: true,
      createdAt: timestamp,
      updatedAt: timestamp,
      syncStatus: 'local-only',
      revision: 0,
      baseRevision: 0,
      syncAttempts: 0,
      nextSyncAt: null,
      lastSyncError: null,
      formatVersion: 1,
      scene: defaultScene(),
    }
    const committed = await boardHistoryStore.initialize(document)
    await this.projectCommittedBoard(committed.document).catch(() => undefined)
    return committed.document
  }

  async loadBoard(boardId: string): Promise<BoardDocument | null> {
    const db = await database()
    const document = await (db.boards as any).findOne(boardId).exec()
    const committed = await boardHistoryStore.getCommittedContent(boardId)
    if (!document && !committed) return null
    const board = committed?.document ?? plain<BoardDocument>(document)
    const parent = (await this.listProjects(true)).find((project) => project.id === board.projectId)
    if (!parent) return null
    if (!committed) return board
    await this.projectCommittedBoard(committed.document).catch(() => undefined)
    return committed.document
  }

  async saveBoard(document: BoardDocument, options?: HistorySaveOptions): Promise<BoardDocument> {
    if (!(await this.listProjects(true)).some((project) => project.id === document.projectId))
      throw new Error('Project is unavailable.')
    const db = await database()
    const existing = await (db.boards as any).findOne(document.id).exec()
    if (existing && !(await boardHistoryStore.getCommittedContent(document.id)))
      await boardHistoryStore.initialize(plain<BoardDocument>(existing))
    const committed = await boardHistoryStore.save(document, options)
    // Once the native transaction succeeds, a projection failure cannot turn a
    // durable save into an apparent failure. Authoritative reads repair it later.
    await this.projectCommittedBoard(committed.document).catch(() => undefined)
    return committed.document
  }

  /** The board's RxDB record, after loadBoard has repaired its projection. */
  private async boardRecord(boardId: string) {
    await this.loadBoard(boardId)
    const db = await database()
    return (db.boards as any).findOne(boardId).exec()
  }

  private async projectCommittedBoard(document: BoardDocument): Promise<void> {
    const db = await database()
    const existing = await (db.boards as any).findOne(document.id).exec()
    if (existing) await existing.incrementalModify((current: BoardDocument) =>
      current.revision > document.revision ? current : document)
    else await (db.boards as any).insert(document)
  }

  private async reconcileProjectedBoard(boardId: string): Promise<void> {
    const db = await database()
    const existing = await (db.boards as any).findOne(boardId).exec()
    if (existing) await boardHistoryStore.reconcileDocument(plain<BoardDocument>(existing))

  }

  async upsertProject(project: Project): Promise<void> {
    const db = await database()
    const existing = await (db.projects as any).findOne(project.id).exec()
    if (existing) await existing.incrementalPatch(project)
    else await (db.projects as any).insert(project)
  }

  async upsertBoard(document: BoardDocument): Promise<void> {
    const db = await database()
    const existing = await (db.boards as any).findOne(document.id).exec()
    const normalized = normalizedBoard(document)
    if (existing) await existing.incrementalPatch(normalized)
    else await (db.boards as any).insert(normalized)
    await this.reconcileProjectedBoard(document.id)
  }

  /** Metadata discovery must not erase a scene/save that arrived after its network read. */
  async upsertBoardMetadata(metadata: BoardDocument): Promise<void> {
    const db = await database()
    const document = await (db.boards as any).findOne(metadata.id).exec()
    if (!document) {
      try {
        await (db.boards as any).insert(normalizedBoard(metadata))
        return
      } catch (error) {
        // Another tab can create it after findOne; continue through the atomic merge.
        const created = await (db.boards as any).findOne(metadata.id).exec()
        if (!created) throw error
      }
    }
    const currentDocument = document ?? (await (db.boards as any).findOne(metadata.id).exec())
    if (!currentDocument) return
    await currentDocument.incrementalModify((current: BoardDocument) => {
      const pending = current.syncStatus !== 'synced'
      if (pending && !metadata.active)
        return {
          ...current,
          syncStatus: 'sync-blocked',
          lastSyncError: 'Board was deleted. Local changes are retained.',
          nextSyncAt: null,
        }
      return {
        ...current,
        name: pending ? current.name : metadata.name,
        active: metadata.active,
        createdAt: metadata.createdAt,
        updatedAt: pending ? current.updatedAt : metadata.updatedAt,
      }
    })
    await this.reconcileProjectedBoard(metadata.id)
  }

  async listBoardsForSync(includeDeletedProjects?: boolean): Promise<Board[]> {
    const db = await database()
    const documents = await (db.boards as any).find().exec()
    const projects = new Set((await this.listProjects(includeDeletedProjects)).map((project) => project.id))
    const boards = new Map<string, BoardDocument>(documents.map((document: any) => {
      const board = plain<BoardDocument>(document)
      return [board.id, board]
    }))
    for (const document of await boardHistoryStore.listCurrentDocuments()) boards.set(document.id, document)
    return [...boards.values()].filter((board) => projects.has(board.projectId)).map(toBoard)
  }

  async deleteBoard(boardId: string): Promise<void> {
    const document = await this.boardRecord(boardId)
    if (!document) return
    const current = plain<BoardDocument>(document)
    await document.incrementalPatch({
      active: false,
      updatedAt: now(),
      syncStatus: 'local-only',
      revision: current.revision + 1,
      syncAttempts: 0,
      nextSyncAt: null,
      lastSyncError: null,
    })
    await this.reconcileProjectedBoard(boardId)
  }

  async markBoardSynced(boardId: string, revision: number): Promise<void> {
    const document = await this.boardRecord(boardId)
    if (document) {
      const current = plain<BoardDocument>(document)
      // A project tombstone can arrive while an earlier write is being acknowledged.
      if (current.syncStatus === 'sync-blocked') {
        await document.incrementalPatch({ baseRevision: Math.max(current.baseRevision, revision) })
        await this.reconcileProjectedBoard(boardId)
        return
      }
      // Sync runs asynchronously. A newer local edit may have been saved while
      // the cloud acknowledgement for `revision` was in flight. In that case
      // acknowledge the committed base without replacing the newer local
      // revision; otherwise the editor's next optimistic write sees a stale
      // revision and fails with BOARD_REVISION_CONFLICT.
      if (current.revision > revision) {
        await document.incrementalPatch({
          baseRevision: Math.max(current.baseRevision, revision),
          syncStatus: current.syncStatus === 'sync-failed' ? 'sync-failed' : 'local-only',
        })
        await this.reconcileProjectedBoard(boardId)
        return
      }
      await document.incrementalPatch({
        syncStatus: 'synced',
        baseRevision: revision,
        revision,
        syncAttempts: 0,
        nextSyncAt: null,
        lastSyncError: null,
      })
    }
    await this.reconcileProjectedBoard(boardId)
  }

  /** Atomic ACK: a slow save must never overwrite edits made while it was uploading. */
  async acknowledgeBoardScene(
    boardId: string,
    revision: number,
    scene: BoardScene,
    cloudRevisionId: string,
    cloudGeneration: number,
    options?: AcknowledgeOptions,
  ): Promise<void> {
    const document = await this.boardRecord(boardId)
    if (!document) return
    const pendingRename = (await boardHistoryStore.listOutbox(boardId))
      .some((entry) => !entry.headAcknowledged && entry.changedFields.name)
    await document.incrementalModify((current: BoardDocument) =>
      acknowledgedBoard(current, { revision, scene, cloudRevisionId, cloudGeneration, options, pendingRename }),
    )
    await this.reconcileProjectedBoard(boardId)
  }

  async markBoardSyncFailed(boardId: string, error: string, nextSyncAt: string): Promise<void> {
    const document = await this.boardRecord(boardId)
    if (document) {
      const current = plain<BoardDocument>(document)
      await document.incrementalPatch({
        syncStatus: 'sync-failed',
        syncAttempts: current.syncAttempts + 1,
        nextSyncAt,
        lastSyncError: error,
      })
    }
    await this.reconcileProjectedBoard(boardId)
  }

  async markBoardSyncBlocked(boardId: string, error: string): Promise<void> {
    const document = await this.boardRecord(boardId)
    if (document)
      await document.incrementalPatch({ syncStatus: 'sync-blocked', lastSyncError: error, nextSyncAt: null })
    await this.reconcileProjectedBoard(boardId)
  }

  async resumeBoardSync(boardId: string): Promise<void> {
    const document = await this.boardRecord(boardId)
    if (document)
      await document.incrementalPatch({
        syncStatus: 'local-only',
        syncAttempts: 0,
        nextSyncAt: null,
        lastSyncError: null,
      })
    await this.reconcileProjectedBoard(boardId)
  }


}
