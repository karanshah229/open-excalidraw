// MCP tools: projects, boards and sharing.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { type BrowserBridge } from './bridge.js'

export function registerWorkspaceTools(mcp: McpServer, bridge: BrowserBridge) {
  // ==========================================
  // 7. WORKSPACE, PROJECTS & BOARDS MANAGEMENT
  // ==========================================

  mcp.registerTool(
    'list_projects',
    {
      description: 'List all workspace projects with their IDs, names, and timestamps.',
    },
    async () => bridge.dispatch({ type: 'list_projects' }),
  )

  mcp.registerTool(
    'list_boards',
    {
      description: 'List boards in the workspace, optionally filtered by projectId.',
      inputSchema: {
        projectId: z.string().optional().describe('Optional projectId to filter boards.'),
      },
    },
    async ({ projectId }) => bridge.dispatch({ type: 'list_boards', projectId }),
  )

  mcp.registerTool(
    'create_board',
    {
      description: 'Create a new board in the workspace and optionally navigate the browser to it.',
      inputSchema: {
        name: z.string().min(1).describe('Name for the new board.'),
        projectId: z
          .string()
          .optional()
          .describe('Project ID to place the board in. Defaults to the active or default project.'),
        openBoard: z.boolean().default(true).describe('Whether to immediately open the new board in the browser.'),
      },
    },
    async ({ name, projectId, openBoard }) => bridge.dispatch({ type: 'create_board', name, projectId, openBoard }),
  )

  mcp.registerTool(
    'rename_board',
    {
      description: 'Rename a board.',
      inputSchema: {
        name: z.string().min(1).describe('New name for the board.'),
        boardId: z.string().optional().describe('Board ID to rename. Defaults to currently open board.'),
      },
    },
    async ({ name, boardId }) => bridge.dispatch({ type: 'rename_board', name, boardId }),
  )

  mcp.registerTool(
    'switch_board',
    {
      description: 'Navigate the active browser whiteboard to a different board by ID.',
      inputSchema: {
        boardId: z.string().min(1).describe('Board ID to navigate to.'),
      },
    },
    async ({ boardId }) => bridge.dispatch({ type: 'switch_board', boardId }),
  )

  // ==========================================
  // 8. SHARING & PERMISSIONS
  // ==========================================

  mcp.registerTool(
    'get_share_info',
    {
      description:
        'Read board or project share URL, access revision, effective role and inherited policy. Does not change permissions or publish content.',
      inputSchema: {
        boardId: z.string().optional().describe('Board ID to inspect. Defaults to currently open board.'),
        projectId: z.string().optional().describe('Inspect a project instead of a board. Do not combine with boardId.'),
      },
    },
    async ({ boardId, projectId }) => bridge.dispatch({ type: 'get_share_info', boardId, projectId }),
  )

  mcp.registerTool(
    'share_board',
    {
      description:
        "Update sharing settings for the board (e.g., set public link access to 'anyone_with_link' or invite collaborators by email).",
      inputSchema: {
        boardId: z.string().optional().describe('Board ID to update. Defaults to currently open board.'),
        inheritProjectAccess: z.boolean().optional(),
        expectedAccessRevision: z.number().int().nonnegative().optional(),
        removeEmail: z.string().email().optional(),
        generalAccess: z
          .enum(['restricted', 'anyone_with_link'])
          .optional()
          .describe("Access level: 'restricted' or 'anyone_with_link'."),
        generalRole: z
          .enum(['viewer', 'editor', 'presentation'])
          .optional()
          .describe('Role for link visitors: viewer, editor or presentation (Present).'),
        inviteEmail: z.string().email().optional().describe('Email address to invite to this board.'),
        inviteRole: z
          .enum(['viewer', 'editor', 'presentation'])
          .default('editor')
          .describe('Role to grant the invited email: viewer, editor or presentation (Present).'),
      },
    },
    async ({
      boardId,
      generalAccess,
      generalRole,
      inviteEmail,
      inviteRole,
      inheritProjectAccess,
      expectedAccessRevision,
      removeEmail,
    }) =>
      bridge.dispatch(
        {
          type: 'share_board',
          boardId,
          generalAccess,
          generalRole,
          inviteEmail,
          inviteRole,
          inheritProjectAccess,
          expectedAccessRevision,
          removeEmail,
        },
        undefined,
        25_000,
      ),
  )

  mcp.registerTool(
    'share_project',
    {
      description:
        'Update project sharing, including Present access inherited by its boards. Uses the existing owner-only permission service; does not publish board snapshots.',
      inputSchema: {
        projectId: z.string().min(1),
        generalAccess: z.enum(['restricted', 'anyone_with_link']).optional(),
        generalRole: z.enum(['viewer', 'editor', 'presentation']).optional(),
        inviteEmail: z.string().email().optional(),
        inviteRole: z.enum(['viewer', 'editor', 'presentation']).default('editor'),
        removeEmail: z.string().email().optional(),
        expectedAccessRevision: z.number().int().nonnegative().optional(),
      },
    },
    async (args) => bridge.dispatch({ type: 'share_project', ...args }, undefined, 25_000),
  )
}
