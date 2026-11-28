// MCP tools: selection, viewport and search, grouping, export, templates, layout and DAG checks.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { json, offline, type BrowserBridge } from './bridge.js'
import { expectedRevision } from './schemas.js'

export function registerLayoutTools(mcp: McpServer, bridge: BrowserBridge) {
  // ==========================================
  // 3. SELECTION, VIEWPORT & SEARCH
  // ==========================================

  mcp.registerTool(
    'set_selection',
    {
      description: 'Set or clear the selected elements on the live canvas to guide the user visually.',
      inputSchema: {
        ids: z.array(z.string()).describe('List of element IDs to select, or empty array to clear selection.'),
      },
    },
    async ({ ids }) => bridge.dispatch({ type: 'set_selection', ids }),
  )

  mcp.registerTool(
    'zoom_to_content',
    {
      description:
        'Fit and center the canvas viewport to all content or to specific element IDs with responsive padding.',
      inputSchema: {
        targetIds: z
          .array(z.string())
          .optional()
          .describe('Optional list of element IDs to focus on. If omitted, fits all content.'),
        animate: z.boolean().default(true).describe('Whether to smoothly animate the viewport transition.'),
      },
    },
    async ({ targetIds, animate }) => bridge.dispatch({ type: 'zoom_to_content', targetIds, animate }),
  )

  mcp.registerTool(
    'find_elements',
    {
      description:
        'Search canvas elements by text query, label, or element type without pulling the entire canvas JSON.',
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe('Text query to match against text elements, container labels, or element IDs.'),
        type: z
          .string()
          .optional()
          .describe('Filter by Excalidraw element type (e.g. rectangle, ellipse, diamond, text, arrow, line).'),
      },
    },
    async ({ query, type }) => bridge.dispatch({ type: 'find_elements', query, elementType: type }),
  )

  // ==========================================
  // 4. GROUPING & COMPOSITION
  // ==========================================

  mcp.registerTool(
    'group_elements',
    {
      description: 'Group multiple elements together by IDs so they move and interact as a single unit.',
      inputSchema: {
        ids: z.array(z.string()).min(2).describe('IDs of elements to group together.'),
        expectedRevision,
      },
    },
    async ({ ids, expectedRevision }) => bridge.dispatch({ type: 'group_elements', ids }, expectedRevision),
  )

  mcp.registerTool(
    'ungroup_elements',
    {
      description: 'Ungroup previously grouped elements by their IDs or a specific groupId.',
      inputSchema: {
        ids: z.array(z.string()).optional().describe('IDs of elements to remove from their groups.'),
        groupId: z.string().optional().describe('Optional specific groupId to dissolve.'),
        expectedRevision,
      },
    },
    async ({ ids, groupId, expectedRevision }) =>
      bridge.dispatch({ type: 'ungroup_elements', ids, groupId }, expectedRevision),
  )

  // ==========================================
  // 5. EXPORT & VISUAL ASSETS
  // ==========================================

  mcp.registerTool(
    'export_image',
    {
      description: 'Export the current canvas as a standalone SVG vector image string for inspection or documentation.',
      inputSchema: {
        darkMode: z.boolean().optional().describe('Whether to export in dark mode. Defaults to active canvas theme.'),
        exportBackground: z.boolean().default(true).describe('Whether to include background in the exported SVG.'),
        exportPadding: z.number().default(16).describe('Padding around exported elements in pixels.'),
      },
    },
    async ({ darkMode, exportBackground, exportPadding }) =>
      bridge.dispatch({ type: 'export_image', darkMode, exportBackground, exportPadding }),
  )

  mcp.registerTool(
    'set_canvas_background',
    {
      description:
        "Set the background color of the canvas (e.g. hex code like '#121212', '#f8fafc', or 'transparent').",
      inputSchema: {
        color: z.string().describe("Hex color code (e.g. '#ffffff', '#1e1e24') or 'transparent'."),
        expectedRevision,
      },
    },
    async ({ color, expectedRevision }) => bridge.dispatch({ type: 'set_canvas_background', color }, expectedRevision),
  )

  // ==========================================
  // 6. ARCHITECTURAL TEMPLATES & AUTO-LAYOUT
  // ==========================================

  mcp.registerTool(
    'insert_library_item',
    {
      description: 'Insert a pre-built architectural pattern, service block, cloud icon, or template onto the canvas.',
      inputSchema: {
        template: z
          .enum([
            'microservice',
            'database_cluster',
            'api_gateway',
            'queue',
            'client_frontend',
            'auth_service',
            'cloud_storage',
          ])
          .describe('The architectural pattern to insert.'),
        x: z.number().default(200).describe('X coordinate on canvas.'),
        y: z.number().default(200).describe('Y coordinate on canvas.'),
        label: z.string().optional().describe('Custom text label for the inserted template.'),
        expectedRevision,
      },
    },
    async ({ template, x, y, label, expectedRevision }) =>
      bridge.dispatch({ type: 'insert_library_item', template, x, y, label }, expectedRevision),
  )

  mcp.registerTool(
    'auto_layout',
    {
      description:
        'Automatically arrange elements into a clean, aligned layout (horizontal pipeline, vertical hierarchy, or grid) and update connector paths.',
      inputSchema: {
        layout: z
          .enum(['horizontal', 'vertical', 'grid'])
          .default('horizontal')
          .describe('Layout orientation: horizontal (left-to-right), vertical (top-to-bottom), or grid.'),
        ids: z
          .array(z.string())
          .optional()
          .describe('Specific element IDs to layout. If omitted, layouts all non-arrow shapes.'),
        spacing: z.number().default(80).describe('Spacing gap between shapes in pixels.'),
        columns: z.number().default(3).describe('Number of columns when using grid layout.'),
        startX: z.number().optional().describe('Starting X position. Defaults to current leftmost element.'),
        startY: z.number().optional().describe('Starting Y position. Defaults to current topmost element.'),
        expectedRevision,
      },
    },
    async ({ layout, ids, spacing, columns, startX, startY, expectedRevision }) =>
      bridge.dispatch({ type: 'auto_layout', layout, ids, spacing, columns, startX, startY }, expectedRevision),
  )
}

/** Registered last so the tool list keeps its order. */
export function registerAnalysisTools(mcp: McpServer, bridge: BrowserBridge) {
  // ==========================================
  // 9. GRAPH & DAG ANALYSIS
  // ==========================================

  mcp.registerTool(
    'validate_dag',
    {
      description: 'Validate that arrows between Excalidraw elements do not contain directed cycles.',
    },
    () => {
      const { scene, revision } = bridge
      if (!scene) return offline()
      const arrows = scene.elements.filter((element) => element.type === 'arrow')
      const edges = arrows.flatMap((arrow) => {
        const start = (arrow.startBinding as { elementId?: string } | null)?.elementId
        const end = (arrow.endBinding as { elementId?: string } | null)?.elementId
        return start && end ? [[start, end] as const] : []
      })
      const graph = new Map<string, string[]>()
      for (const [from, to] of edges) graph.set(from, [...(graph.get(from) ?? []), to])
      const visiting = new Set<string>(),
        visited = new Set<string>(),
        cycles: string[][] = []
      const visit = (node: string, trail: string[]) => {
        if (visiting.has(node)) {
          cycles.push([...trail, node])
          return
        }
        if (visited.has(node)) return
        visiting.add(node)
        for (const child of graph.get(node) ?? []) visit(child, [...trail, node])
        visiting.delete(node)
        visited.add(node)
      }
      for (const node of graph.keys()) visit(node, [])
      return json({ valid: cycles.length === 0, cycles, inspectedBoundArrows: edges.length, revision })
    },
  )
}
