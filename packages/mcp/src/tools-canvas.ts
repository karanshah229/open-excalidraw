// MCP tools: capabilities and schema, the scene, elements and slides.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { json, offline, type BrowserBridge } from './bridge.js'
import { expectedRevision } from './schemas.js'

export function registerCanvasTools(mcp: McpServer, bridge: BrowserBridge) {
  // ==========================================
  // 1. CAPABILITIES, STATUS & SCHEMA INTROSPECTION
  // ==========================================

  mcp.registerTool(
    'get_capabilities',
    {
      description: 'Return the bridge status, write guarantees, and the complete suite of supported operations.',
    },
    () =>
      json({
        whiteboardConnected: bridge.adapters.size > 0,
        activeBoardId: bridge.activeBoardId,
        revision: bridge.revision,
        writeGuarantee:
          'Drawing writes acknowledge the applied undoable scene; notes and sharing writes acknowledge their permission/revision-checked storage service.',
        tools: [
          'get_capabilities',
          'get_canvas',
          'get_selection',
          'get_schema',
          'add_elements',
          'update_elements',
          'get_slides',
          'create_slide',
          'get_slide_notes',
          'set_slide_notes',
          'get_slide_preview',
          'share_project',
          'slide_command',
          'delete_elements',
          'clear_canvas',
          'set_selection',
          'zoom_to_content',
          'find_elements',
          'group_elements',
          'ungroup_elements',
          'export_image',
          'insert_library_item',
          'auto_layout',
          'set_canvas_background',
          'list_projects',
          'list_boards',
          'create_board',
          'rename_board',
          'switch_board',
          'get_share_info',
          'share_board',
          'validate_dag',
        ],
      }),
  )

  mcp.registerTool(
    'get_canvas',
    {
      description: 'Read the current Excalidraw JSON scene or a compact summary.',
      inputSchema: { detail: z.enum(['summary', 'full']).default('summary') },
    },
    ({ detail }) => {
      const { scene, revision } = bridge
      if (!scene) return offline()
      return json(detail === 'full' ? { revision, scene } : bridge.summarize())
    },
  )

  mcp.registerTool(
    'get_selection',
    {
      description: 'Read the currently selected live-canvas elements.',
    },
    () => {
      const { scene, revision, selectionIds } = bridge
      if (!scene) return offline()
      return json({
        revision,
        selectionIds,
        elements: scene.elements.filter((element) => selectionIds.includes(String(element.id))),
      })
    },
  )

  mcp.registerTool(
    'get_schema',
    {
      description: 'Return the supported Excalidraw skeleton formats and operational rules for live write operations.',
    },
    () =>
      json({
        addElements: {
          elements: [{ type: 'rectangle', x: 120, y: 120, width: 220, height: 100, label: { text: 'Service' } }],
        },
        updateElements: {
          patches: [{ id: 'existing-element-id', changes: { x: 160, y: 120, backgroundColor: '#dbeafe' } }],
        },
        deleteElements: { ids: ['existing-element-id'] },
        supportedSkeletonTypes: ['rectangle', 'ellipse', 'diamond', 'text', 'arrow', 'line', 'freedraw', 'image'],
        supportedTemplates: [
          'microservice',
          'database_cluster',
          'api_gateway',
          'queue',
          'client_frontend',
          'auth_service',
          'cloud_storage',
        ],
        supportedLayouts: ['horizontal', 'vertical', 'grid'],
        rule: 'Read get_canvas first, pass expectedRevision for optimistic concurrency, and use element IDs returned by the canvas.',
      }),
  )

  // ==========================================
  // 2. ELEMENT CREATION, MUTATION & DELETION
  // ==========================================

  mcp.registerTool(
    'add_elements',
    {
      description:
        'Append Excalidraw element skeletons to the live canvas. The browser normalizes skeletons into valid Excalidraw JSON.',
      inputSchema: {
        elements: z.array(z.record(z.unknown())).min(1).describe('Array of Excalidraw element skeletons to append.'),
        expectedRevision,
      },
    },
    async ({ elements, expectedRevision }) => bridge.dispatch({ type: 'add_elements', elements }, expectedRevision),
  )

  mcp.registerTool(
    'update_elements',
    {
      description: 'Patch existing live-canvas elements by ID. IDs and element types cannot be changed.',
      inputSchema: {
        patches: z
          .array(z.object({ id: z.string().min(1), changes: z.record(z.unknown()) }))
          .min(1)
          .describe('Array of patches with target element id and dictionary of changed properties.'),
        expectedRevision,
      },
    },
    async ({ patches, expectedRevision }) => {
      const safePatches = patches.map(({ id, changes }) => {
        const { id: _ignoredId, type: _ignoredType, ...safeChanges } = changes
        return { id, changes: safeChanges }
      })
      return bridge.dispatch({ type: 'update_elements', patches: safePatches }, expectedRevision)
    },
  )

  mcp.registerTool(
    'get_slides',
    {
      description:
        'List ordered Slides, bounds and contained element IDs on the current board. Includes scene revision; speaker notes are never included.',
    },
    async () => bridge.dispatch({ type: 'get_slides' }),
  )

  mcp.registerTool(
    'slide_command',
    {
      description:
        'Reorder, duplicate or remove a Slide boundary without deleting its drawings. move_before/move_after place it relative to targetSlideId.',
      inputSchema: {
        slideId: z.string().min(1),
        action: z.enum(['earlier', 'later', 'duplicate', 'remove', 'move_before', 'move_after']),
        targetSlideId: z.string().min(1).optional().describe('Required for move_before/move_after.'),
        expectedRevision: z.number().int().nonnegative().optional(),
      },
    },
    async ({ slideId, action, targetSlideId, expectedRevision }) => {
      return bridge.dispatch({ type: 'slide_command', slideId, action, targetSlideId }, expectedRevision)
    },
  )

  mcp.registerTool(
    'create_slide',
    {
      description:
        'Create an undoable Slide boundary around existing element IDs, or explicit canvas bounds. Drawings are preserved.',
      inputSchema: {
        elementIds: z.array(z.string().min(1)).min(1).optional(),
        bounds: z
          .object({
            x: z.number().finite(),
            y: z.number().finite(),
            width: z.number().positive().finite(),
            height: z.number().positive().finite(),
          })
          .optional(),
        padding: z.number().min(0).max(1000).default(24),
        expectedRevision: z.number().int().nonnegative().optional(),
      },
    },
    async ({ expectedRevision, ...args }) => bridge.dispatch({ type: 'create_slide', ...args }, expectedRevision),
  )

  mcp.registerTool(
    'get_slide_notes',
    {
      description:
        'Read speaker notes and their note revision. Owner/editor/Present only; ordinary Viewer access is denied. Notes stay outside canvas elements.',
      inputSchema: { slideId: z.string().min(1) },
    },
    async (args) => bridge.dispatch({ type: 'get_slide_notes', ...args }, undefined, 25_000),
  )

  mcp.registerTool(
    'set_slide_notes',
    {
      description:
        'Set or clear speaker notes. Owner/editor only. Read get_slide_notes first and pass its note revision; unsynced browser drafts are protected.',
      inputSchema: {
        slideId: z.string().min(1),
        text: z.string().max(20000),
        expectedRevision: z.number().int().nonnegative().describe('Note revision, not the scene revision.'),
        mutationId: z.string().uuid().optional().describe('Reuse for an idempotent retry.'),
        expectedDraftMutationId: z
          .string()
          .optional()
          .describe('Pass draftMutationId from get_slide_notes for local notes.'),
      },
    },
    async (args) => bridge.dispatch({ type: 'set_slide_notes', ...args }, undefined, 25_000),
  )

  mcp.registerTool(
    'get_slide_preview',
    {
      description:
        'Return a cropped PNG image of a Slide, using the board theme and bounded preview cache. Does not include speaker notes.',
      inputSchema: { slideId: z.string().min(1), size: z.number().int().min(64).max(2048).default(800) },
    },
    async (args) => bridge.dispatch({ type: 'get_slide_preview', ...args }, undefined, 25_000),
  )

  mcp.registerTool(
    'delete_elements',
    {
      description: 'Soft-delete elements by ID from the live Excalidraw scene.',
      inputSchema: {
        ids: z.array(z.string().min(1)).min(1).describe('Array of element IDs to delete.'),
        expectedRevision,
      },
    },
    async ({ ids, expectedRevision }) => bridge.dispatch({ type: 'delete_elements', ids }, expectedRevision),
  )

  mcp.registerTool(
    'clear_canvas',
    {
      description: 'Remove all elements from the active canvas, resetting the board to a clean state.',
      inputSchema: {
        expectedRevision,
      },
    },
    async ({ expectedRevision }) => bridge.dispatch({ type: 'clear_canvas' }, expectedRevision),
  )
}
