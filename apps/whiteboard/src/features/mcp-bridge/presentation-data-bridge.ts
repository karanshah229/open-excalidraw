import { useEffect, useMemo, useRef } from 'react'
import { createSlideDataHandler, slideDataOperations, type SlideDataContext } from './slide-data-operations'
import { parseBridgeMessage, resolveMcpBridgeUrl } from './bridge-protocol'

const sceneMessage = (context: SlideDataContext) =>
  JSON.stringify({
    type: 'scene',
    boardId: context.boardId,
    scene: {
      elements: context.scene.elements,
      appState: { viewBackgroundColor: context.scene.background, theme: context.scene.theme },
    },
    selectionIds: [],
  })

const rejection = (error: string) =>
  error.startsWith('Unsupported operation')
    ? 'Presentation access permits data operations only; drawing mutations require an editor.'
    : error

/** Presentation recipients have a data adapter, never an editor mutation adapter. */
export function usePresentationDataBridge(context: SlideDataContext | null) {
  const latest = useRef(context)
  latest.current = context
  const handler = useMemo(createSlideDataHandler, [context?.boardId, context?.identity])
  const socketRef = useRef<WebSocket>()
  useEffect(() => () => handler.clear(), [handler])
  const enabled = Boolean(context?.role)
  useEffect(() => {
    if (!enabled) return
    let disposed = false,
      retry: number | undefined
    const publish = () => {
      const current = latest.current,
        socket = socketRef.current
      if (!current?.role || socket?.readyState !== WebSocket.OPEN) return
      socket.send(sceneMessage(current))
    }
    const connect = () => {
      if (disposed) return
      const socket = new WebSocket(resolveMcpBridgeUrl())
      socketRef.current = socket
      const reply = (payload: Record<string, unknown>) => {
        if (!disposed && socket.readyState === WebSocket.OPEN)
          socket.send(JSON.stringify({ type: 'operation_result', ...payload }))
      }
      socket.onopen = publish
      socket.onmessage = async ({ data }) => {
        const parsed = parseBridgeMessage(data, slideDataOperations)
        if (parsed.kind === 'ignore') return
        if (parsed.kind === 'reject') {
          if (parsed.operationId) reply({ operationId: parsed.operationId, ok: false, error: rejection(parsed.error) })
          return
        }
        const operation = parsed.operation,
          current = latest.current
        try {
          if (!current?.role) throw new Error('Presentation access permits data operations only.')
          const result = await handler.handle(operation, current)
          reply({ operationId: operation.id, ok: true, data: result })
        } catch (error) {
          reply({ operationId: operation.id, ok: false, error: error instanceof Error ? error.message : String(error) })
        }
      }
      socket.onclose = () => {
        if (!disposed) retry = window.setTimeout(connect, 5000)
      }
    }
    window.addEventListener('focus', publish)
    connect()
    return () => {
      disposed = true
      window.clearTimeout(retry)
      window.removeEventListener('focus', publish)
      socketRef.current?.close()
    }
  }, [enabled, context?.boardId, context?.identity, context?.role, handler])
  useEffect(() => {
    const socket = socketRef.current
    if (context?.role && socket?.readyState === WebSocket.OPEN) socket.send(sceneMessage(context))
  }, [context?.scene.elements, context?.scene.background, context?.scene.theme])
}
