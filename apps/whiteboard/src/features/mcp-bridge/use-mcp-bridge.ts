/**
 * The editor's local MCP bridge: WebSocket lifecycle (connect, backoff,
 * reconnect on focus), scene publication, and operation dispatch.
 *
 * Split in two so the scene sender exists before the persistence boundary
 * (which publishes after every local edit) and the socket effect runs after it
 * (it needs the board's access state):
 * - `useMcpBridgeSender` owns the socket ref and the outgoing messages;
 * - `useMcpBridge` owns the socket lifecycle and incoming operations.
 *
 * Incoming frames are validated by `parseBridgeMessage` (bridge-protocol.ts,
 * security fix C1) before dispatch.
 */
import { useCallback, useEffect, useMemo, useRef } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import { workspaceApi } from '../workspace/workspace-api'
import { isFirebaseConfigured } from '../../lib/firebase'
import type { useAuth } from '../../lib/auth-context'
import type { EditorRefs } from '../editor/editor-refs'
import type { BoardMeta } from '../editor/editor-types'
import { zoomToContentWithPadding } from '../editor/canvas-viewport'
import type { BoardPersistence } from '../editor/persistence/use-board-persistence'
import { parseBridgeMessage, resolveMcpBridgeUrl } from './bridge-protocol'
import { dispatchBridgeOperation, type OperationDispatchRuntime } from './operation-dispatch'
import { editorBridgeOperationTypes, editorOperationHandlers, type EditorOperationContext } from './operation-handlers'
import { createSlideDataHandler } from './slide-data-operations'

type AuthUser = ReturnType<typeof useAuth>['user']

export interface McpBridgeSender {
  socketRef: React.MutableRefObject<WebSocket | null>
  sendScene(elements?: any[], operationId?: string, result?: unknown): void
  sendOperationResult(operationId: string, ok: boolean, data?: unknown, error?: string): void
}

export function useMcpBridgeSender(boardId: string, refs: Pick<EditorRefs, 'elementsRef' | 'appStateRef'>): McpBridgeSender {
  const { elementsRef, appStateRef } = refs
  const socketRef = useRef<WebSocket | null>(null)

  const sendScene = useCallback(
    (elements = elementsRef.current, operationId?: string, result?: unknown) => {
      if (socketRef.current?.readyState !== WebSocket.OPEN) return
      const selected = appStateRef.current?.selectedElementIds as Record<string, boolean> | undefined
      const selectionIds = selected ? Object.keys(selected).filter((id) => selected[id]) : []
      socketRef.current.send(
        JSON.stringify({
          type: 'scene',
          boardId,
          operationId,
          scene: { elements, appState: appStateRef.current },
          selectionIds,
          result,
        }),
      )
    },
    [boardId],
  )

  const sendOperationResult = useCallback((operationId: string, ok: boolean, data?: unknown, error?: string) => {
    if (socketRef.current?.readyState !== WebSocket.OPEN) return
    socketRef.current.send(JSON.stringify({ type: 'operation_result', operationId, ok, data, error }))
  }, [])

  return { socketRef, sendScene, sendOperationResult }
}

export interface McpBridgeOptions {
  boardId: string
  refs: Pick<EditorRefs, 'apiRef'>
  sender: McpBridgeSender
  persistence: BoardPersistence
  authUser: AuthUser
  boardMeta: BoardMeta | null
  resolvedTheme: 'light' | 'dark'
}

export function useMcpBridge(options: McpBridgeOptions) {
  const { boardId, refs, sender, persistence, authUser, boardMeta, resolvedTheme } = options
  // Slide previews are cached per board and identity.
  const slideDataHandler = useMemo(createSlideDataHandler, [boardId, authUser?.uid])
  useEffect(() => () => slideDataHandler.clear(), [slideDataHandler])
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { sendScene, sendOperationResult, socketRef } = sender
  const { initialData, accessDenied, boardNotFound, presentationConfig } = persistence.load
  const { isReadOnly } = persistence.status
  const bridge = persistence.bridge

  // Handlers read the latest render's values; the socket is not recreated for them.
  const context: EditorOperationContext = {
    boardId,
    getApi: () => refs.apiRef.current,
    theme: resolvedTheme,
    scene: bridge,
    sendScene,
    reply: sendOperationResult,
    zoomToContent: (elements, animate) => {
      const api = refs.apiRef.current
      if (api) zoomToContentWithPadding(api, elements, animate)
    },
    notes: () => ({
      identity: authUser?.uid || 'local-user',
      boardId,
      projectId: boardMeta?.projectId || '',
      cloud: Boolean(isFirebaseConfigured && (bridge.isShared() || (authUser && !authUser.isAnonymous))),
    }),
    slideData: {
      handle: (operation, slideContext) => slideDataHandler.handle(operation, slideContext),
      context: () => ({
        boardId,
        projectId: boardMeta?.projectId ?? '',
        identity: authUser?.uid ?? 'local-user',
        role: isReadOnly
          ? 'viewer'
          : !bridge.isShared() || boardMeta?.projectOwnerId === authUser?.uid
            ? 'owner'
            : 'editor',
        local: !isFirebaseConfigured || (!bridge.isShared() && (!authUser || authUser.isAnonymous)),
        scene: {
          elements: bridge.getElements(),
          files: refs.apiRef.current?.getFiles() ?? {},
          background: String(bridge.getAppState().viewBackgroundColor ?? '#ffffff'),
          theme: resolvedTheme,
        },
      }),
    },
    share: {
      isShared: bridge.isShared,
      publishToShareIfPrivate: bridge.publishToShareIfPrivate,
      markShared: bridge.markShared,
    },
    workspace: {
      listWorkspace: () => workspaceApi.listWorkspace(),
      createProject: (name) => workspaceApi.createProject(name),
      createBoard: (projectId, name) => workspaceApi.createBoard(projectId, name),
      renameBoard: bridge.renameBoard,
      changed: () => void queryClient.invalidateQueries({ queryKey: ['workspace'] }),
      openBoard: (targetBoardId) => void navigate({ to: '/boards/$boardId', params: { boardId: targetBoardId } }),
    },
  }
  const runtime: OperationDispatchRuntime = {
    reply: sendOperationResult,
    canMutateCanvas: bridge.canMutateCanvas,
    beginCanvasOperation: bridge.beginProgrammaticEdit,
    endCanvasOperation: bridge.endProgrammaticEdit,
  }
  const latest = useRef({ context, runtime })
  latest.current = { context, runtime }

  useEffect(() => {
    if (presentationConfig || accessDenied || boardNotFound || !initialData) return
    let disposed = false
    let retryId: number | undefined
    let retryDelay = 5_000
    let failedAttempts = 0

    const connect = async () => {
      if (disposed) return

      const socket = new WebSocket(resolveMcpBridgeUrl())
      socketRef.current = socket
      socket.onopen = () => {
        failedAttempts = 0
        retryDelay = 5_000
        sendScene()
      }
      socket.onmessage = async ({ data }) => {
        const parsed = parseBridgeMessage(data, editorBridgeOperationTypes)
        if (parsed.kind === 'ignore') return
        if (parsed.kind === 'reject') {
          if (parsed.operationId) sendOperationResult(parsed.operationId, false, undefined, parsed.error)
          else console.warn('[MCP bridge] Ignored malformed message:', parsed.error)
          return
        }
        await dispatchBridgeOperation(
          parsed.operation,
          editorOperationHandlers,
          latest.current.context,
          latest.current.runtime,
        )
      }
      socket.onclose = () => {
        if (!disposed) {
          failedAttempts++
          const delay = Math.min(retryDelay * Math.pow(1.5, Math.min(failedAttempts, 5)), 60_000)
          retryId = window.setTimeout(connect, delay)
        }
      }
    }

    const onFocus = () => {
      if (!socketRef.current || socketRef.current.readyState === WebSocket.CLOSED) {
        if (retryId) window.clearTimeout(retryId)
        failedAttempts = 0
        retryDelay = 5_000
        void connect()
      } else {
        sendScene()
      }
    }

    window.addEventListener('focus', onFocus)
    void connect()

    return () => {
      disposed = true
      window.removeEventListener('focus', onFocus)
      if (retryId) window.clearTimeout(retryId)
      socketRef.current?.close()
    }
    // The socket reconnects on the same inputs as before the split (risk register:
    // "MCP socket effect re-connects whenever any of these change"); kept as-is.
  }, [
    isReadOnly,
    sendScene,
    authUser,
    boardId,
    boardMeta?.projectId,
    Boolean(presentationConfig),
    accessDenied,
    boardNotFound,
    Boolean(initialData),
    slideDataHandler,
    resolvedTheme,
  ])
}
