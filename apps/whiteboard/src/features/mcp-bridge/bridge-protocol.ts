/**
 * Browser side of the local MCP bridge protocol: where to connect, and strict
 * validation of incoming operation messages. The bridge server enforces a
 * loopback bind and an Origin allowlist; this module makes the adapter refuse
 * malformed or unknown operations explicitly instead of silently ignoring them.
 */

export const DEFAULT_MCP_BRIDGE_URL = 'ws://127.0.0.1:8787'
export const MCP_BRIDGE_TOKEN_STORAGE_KEY = 'agentic-whiteboard:mcp-bridge-token'

/** Bridge URL with the optional pairing token (AGENTIC_WHITEBOARD_BRIDGE_TOKEN on the server). */
export function resolveMcpBridgeUrl(
  env: { VITE_MCP_BRIDGE_URL?: string; VITE_MCP_BRIDGE_TOKEN?: string } | undefined = import.meta.env as Record<
    string,
    string | undefined
  >,
  storage: Pick<Storage, 'getItem'> | undefined = typeof localStorage === 'undefined' ? undefined : localStorage,
): string {
  const base = env?.VITE_MCP_BRIDGE_URL || DEFAULT_MCP_BRIDGE_URL
  let token = env?.VITE_MCP_BRIDGE_TOKEN
  try {
    token = storage?.getItem(MCP_BRIDGE_TOKEN_STORAGE_KEY) || token
  } catch {
    // Storage can be unavailable (private mode, blocked site data).
  }
  if (!token) return base
  const url = new URL(base)
  url.searchParams.set('token', token)
  return url.toString()
}

/** Bridge URL safe to show on screen (pairing token masked). */
export function redactBridgeUrl(bridgeUrl: string): string {
  const url = new URL(bridgeUrl)
  if (url.searchParams.has('token')) url.searchParams.set('token', '***')
  return url.toString().replace('%2A%2A%2A', '***')
}

/** Plain http(s) URL of the bridge, used only to trigger the browser's local-network permission prompt. */
export function mcpBridgeProbeUrl(bridgeUrl: string): string {
  const url = new URL(bridgeUrl)
  url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:'
  url.search = ''
  return url.toString()
}

export const drawingOperationTypes = new Set([
  'add_elements',
  'update_elements',
  'create_slide',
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
])

export type BridgeOperation = { id: string; type: string } & Record<string, any>
export type ParsedBridgeMessage =
  | { kind: 'operation'; operation: BridgeOperation }
  | { kind: 'ignore' }
  | { kind: 'reject'; operationId?: string; error: string }

type FieldCheck = (operation: Record<string, unknown>) => string | null
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const stringArray = (value: unknown) => Array.isArray(value) && value.every((entry) => typeof entry === 'string')
const required =
  (field: string, check: (value: unknown) => boolean, expected: string): FieldCheck =>
  (operation) =>
    check(operation[field]) ? null : `'${field}' must be ${expected}.`
const optional =
  (field: string, check: (value: unknown) => boolean, expected: string): FieldCheck =>
  (operation) =>
    operation[field] === undefined || operation[field] === null || check(operation[field])
      ? null
      : `'${field}' must be ${expected} when provided.`
const isString = (value: unknown) => typeof value === 'string'
const isNonEmptyString = (value: unknown) => typeof value === 'string' && value.length > 0
const isNumber = (value: unknown) => typeof value === 'number' && Number.isFinite(value)
const isBoolean = (value: unknown) => typeof value === 'boolean'

// Shapes mirror the zod schemas of the MCP tools (packages/mcp/src/index.ts).
const operationShapes: Record<string, FieldCheck[]> = {
  add_elements: [required('elements', (value) => Array.isArray(value) && value.every(isRecord), 'an array of objects')],
  update_elements: [
    required(
      'patches',
      (value) =>
        Array.isArray(value) &&
        value.every((patch) => isRecord(patch) && isNonEmptyString(patch.id) && isRecord(patch.changes)),
      'an array of { id, changes } objects',
    ),
  ],
  create_slide: [],
  slide_command: [
    required('slideId', isNonEmptyString, 'a slide id'),
    required('action', isNonEmptyString, 'a slide action'),
    optional('targetSlideId', isString, 'a slide id'),
  ],
  delete_elements: [required('ids', stringArray, 'an array of element ids')],
  clear_canvas: [],
  set_selection: [optional('ids', stringArray, 'an array of element ids')],
  zoom_to_content: [
    optional('targetIds', stringArray, 'an array of element ids'),
    optional('animate', isBoolean, 'a boolean'),
  ],
  find_elements: [optional('query', isString, 'a string'), optional('elementType', isString, 'a string')],
  group_elements: [optional('ids', stringArray, 'an array of element ids')],
  ungroup_elements: [
    optional('ids', stringArray, 'an array of element ids'),
    optional('groupId', isString, 'a group id'),
  ],
  export_image: [optional('exportPadding', isNumber, 'a number')],
  insert_library_item: [
    required('template', isNonEmptyString, 'a template name'),
    optional('x', isNumber, 'a number'),
    optional('y', isNumber, 'a number'),
    optional('label', isString, 'a string'),
  ],
  auto_layout: [optional('layout', isString, 'a layout name'), optional('ids', stringArray, 'an array of element ids')],
  set_canvas_background: [optional('color', isString, 'a color string')],
  list_projects: [],
  list_boards: [optional('projectId', isString, 'a project id')],
  create_board: [optional('name', isString, 'a string'), optional('projectId', isString, 'a project id')],
  rename_board: [optional('name', isString, 'a string'), optional('boardId', isString, 'a board id')],
  switch_board: [required('boardId', isNonEmptyString, 'a board id')],
  get_slides: [],
  get_slide_notes: [required('slideId', isNonEmptyString, 'a slide id')],
  set_slide_notes: [required('slideId', isNonEmptyString, 'a slide id'), required('text', isString, 'a string')],
  get_slide_preview: [required('slideId', isNonEmptyString, 'a slide id'), optional('size', isNumber, 'a number')],
  get_share_info: [optional('boardId', isString, 'a board id'), optional('projectId', isString, 'a project id')],
  share_board: [optional('boardId', isString, 'a board id'), optional('inviteEmail', isString, 'an email')],
  share_project: [
    required('projectId', isNonEmptyString, 'a project id'),
    optional('inviteEmail', isString, 'an email'),
  ],
}

/**
 * Parses one raw WebSocket frame. Non-operation server messages are ignored;
 * malformed or unsupported operations are rejected, with the operation id when
 * one could be recovered so the caller can reply with an error result.
 */
export function parseBridgeMessage(raw: unknown, allowedTypes: ReadonlySet<string>): ParsedBridgeMessage {
  if (typeof raw !== 'string') return { kind: 'reject', error: 'Bridge messages must be JSON text.' }
  let message: unknown
  try {
    message = JSON.parse(raw)
  } catch {
    return { kind: 'reject', error: 'Bridge message is not valid JSON.' }
  }
  if (!isRecord(message)) return { kind: 'reject', error: 'Bridge message must be an object.' }
  if (message.type !== 'operation') return { kind: 'ignore' }
  const operation = message.operation
  if (!isRecord(operation)) return { kind: 'reject', error: 'Operation message has no operation object.' }
  const id = operation.id
  if (typeof id !== 'string' || !/^[\w-]{1,128}$/.test(id))
    return { kind: 'reject', error: 'Operation id is missing or invalid.' }
  if (typeof operation.type !== 'string')
    return { kind: 'reject', operationId: id, error: 'Operation type is missing.' }
  const shape = operationShapes[operation.type]
  if (!shape || !allowedTypes.has(operation.type))
    return { kind: 'reject', operationId: id, error: `Unsupported operation type '${operation.type}'.` }
  for (const check of shape) {
    const problem = check(operation)
    if (problem) return { kind: 'reject', operationId: id, error: `Invalid '${operation.type}' operation: ${problem}` }
  }
  return { kind: 'operation', operation: operation as BridgeOperation }
}
