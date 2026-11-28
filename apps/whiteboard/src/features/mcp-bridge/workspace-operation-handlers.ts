// MCP bridge handlers for projects and boards (list, create, rename, switch). They run under
// the canvas guard like the drawing handlers in operation-handlers.ts.
import type { Handler } from './editor-operation-context'

/** Runs `run`, answering a failure with its message (or `fallback`) instead of throwing. */
const guarded =
  (fallback: string, run: Handler): Handler =>
  async (operation, context) => {
    try {
      await run(operation, context)
    } catch (err: any) {
      context.reply(operation.id, false, null, err?.message || fallback)
    }
  }

const listProjects: Handler = async (operation, context) => {
  const result = await context.workspace.listWorkspace()
  context.reply(operation.id, true, {
    ok: true,
    projects: result.projects.map((p) => ({
      id: p.id,
      name: p.name,
      ownerId: p.ownerId,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
    })),
  })
}

const listBoards: Handler = async (operation, context) => {
  const result = await context.workspace.listWorkspace()
  const boards = operation.projectId ? result.boards.filter((b) => b.projectId === operation.projectId) : result.boards
  context.reply(operation.id, true, {
    ok: true,
    boards: boards.map((b) => ({
      id: b.id,
      name: b.name,
      projectId: b.projectId,
      projectName: b.project?.name,
      updatedAt: b.updatedAt,
      syncStatus: b.syncStatus,
    })),
  })
}

const createBoard: Handler = async (operation, context) => {
  const name = String(operation.name || 'Untitled')
  let projectId = operation.projectId
  if (!projectId) {
    const result = await context.workspace.listWorkspace()
    projectId = result.projects[0]?.id || (await context.workspace.createProject('General')).id
  }
  const newBoard = await context.workspace.createBoard(projectId, name)
  context.workspace.changed()
  if (operation.openBoard) context.workspace.openBoard(newBoard.id)
  context.reply(operation.id, true, {
    ok: true,
    board: { id: newBoard.id, name: newBoard.name, projectId: newBoard.projectId },
  })
}

const renameBoard: Handler = async (operation, context) => {
  const targetBoardId = (operation.boardId as string) || context.boardId
  const newName = String(operation.name || 'Untitled').trim()
  await context.workspace.renameBoard(targetBoardId, newName)
  context.reply(operation.id, true, { ok: true, boardId: targetBoardId, name: newName })
}

const switchBoard: Handler = (operation, context) => {
  const targetBoardId = String(operation.boardId)
  context.workspace.openBoard(targetBoardId)
  context.reply(operation.id, true, { ok: true, boardId: targetBoardId })
}

export const workspaceHandlers: Record<string, Handler> = {
  list_projects: guarded('Failed to list projects', listProjects),
  list_boards: guarded('Failed to list boards', listBoards),
  create_board: guarded('Failed to create board', createBoard),
  rename_board: guarded('Failed to rename board', renameBoard),
  switch_board: guarded('Failed to switch board', switchBoard),
}
