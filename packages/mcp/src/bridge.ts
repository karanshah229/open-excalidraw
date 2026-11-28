// The browser side of the MCP server: connected whiteboard adapters, the scene they last
// published, and operation dispatch with acknowledgement.
import { randomUUID } from 'node:crypto'
import { WebSocket } from 'ws'

export type Scene = { elements: Record<string, unknown>[]; appState: Record<string, unknown> }
type PendingOperation = { adapter: WebSocket; resolve: (value?: unknown) => void; reject: (error: Error) => void }
type AdapterMessage = {
  type?: string
  boardId?: string
  scene?: Scene
  operationId?: string
  selectionIds?: string[]
  result?: unknown
  ok?: boolean
  data?: unknown
  error?: string
}

export const json = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }] })
export const failure = (error: string, detail?: Record<string, unknown>) => ({
  content: [{ type: 'text' as const, text: JSON.stringify({ ok: false, error, ...detail }, null, 2) }],
  isError: true,
})
export const offline = () => failure('whiteboard_offline', { message: 'No browser scene has connected yet.' })

export class BrowserBridge {
  scene: Scene | null = null
  revision = 0
  activeBoardId: string | undefined
  selectionIds: string[] = []
  readonly adapters = new Set<WebSocket>()
  private activeAdapter: WebSocket | undefined
  private readonly pending = new Map<string, PendingOperation>()

  summarize() {
    const elements = this.scene?.elements ?? []
    const byType = elements.reduce<Record<string, number>>((counts, element) => {
      const type = typeof element.type === 'string' ? element.type : 'unknown'
      counts[type] = (counts[type] ?? 0) + 1
      return counts
    }, {})
    return { revision: this.revision, elementCount: elements.length, byType }
  }

  private openAdapter() {
    if (this.activeAdapter?.readyState === WebSocket.OPEN) return this.activeAdapter
    return [...this.adapters].find((entry) => entry.readyState === WebSocket.OPEN)
  }

  /** Sends one operation and waits for the adapter's acknowledgement. */
  private send(adapter: WebSocket, operation: Record<string, unknown>, id: string, timeoutMs: number) {
    return new Promise<unknown>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`The browser adapter did not acknowledge the operation '${String(operation.type)}' in time.`))
      }, timeoutMs)
      this.pending.set(id, {
        adapter,
        resolve: (value) => {
          clearTimeout(timeout)
          resolve(value)
        },
        reject: (error) => {
          clearTimeout(timeout)
          reject(error)
        },
      })
      adapter.send(JSON.stringify({ type: 'operation', operation: { ...operation, id } }))
    })
  }

  private toolResult(operation: Record<string, unknown>, data: Record<string, unknown>) {
    if (data.ok === false) return failure(String(data.error ?? 'operation_failed'), data)
    if (operation.type === 'get_slide_preview' && typeof data.image === 'string') {
      const { image, ...metadata } = data
      return {
        content: [
          ...json({ ...metadata, revision: this.revision }).content,
          { type: 'image' as const, mimeType: 'image/png', data: image },
        ],
      }
    }
    return json({ ...data, revision: this.revision })
  }

  async dispatch(operation: Record<string, unknown>, expectedRevision?: number, timeoutMs = 12_000) {
    if (expectedRevision !== undefined && expectedRevision !== this.revision)
      return failure('revision_conflict', { expectedRevision, currentRevision: this.revision })
    if (this.adapters.size === 0)
      return failure('whiteboard_offline', {
        message: 'Start the whiteboard and connect its browser adapter before issuing operations.',
      })
    const adapter = this.openAdapter()
    if (!adapter) return failure('whiteboard_offline')
    const id = randomUUID()
    try {
      const result = await this.send(adapter, operation, id, timeoutMs)
      return this.toolResult(operation, (result ?? { ok: true, operationId: id }) as Record<string, unknown>)
    } catch (error) {
      return failure('operation_failed', {
        operation: operation.type,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private settle(operationId: string, outcome: (operation: PendingOperation) => void) {
    const operation = this.pending.get(operationId)
    if (operation) outcome(operation)
    this.pending.delete(operationId)
  }

  private receive(socket: WebSocket, message: AdapterMessage) {
    const { operationId } = message
    if (operationId && this.pending.get(operationId)?.adapter !== socket) return
    if (message.type === 'scene' && message.scene && Array.isArray(message.scene.elements)) {
      this.activeAdapter = socket
      this.activeBoardId = message.boardId
      this.scene = message.scene
      this.selectionIds = Array.isArray(message.selectionIds) ? message.selectionIds : []
      this.revision += 1
      if (operationId)
        this.settle(operationId, (operation) =>
          operation.resolve(message.result ?? { ok: true, operationId, ...this.summarize() }),
        )
    } else if (message.type === 'operation_result' && operationId) {
      this.settle(operationId, (operation) => {
        if (message.ok) operation.resolve(message.data ?? { ok: true, operationId })
        else operation.reject(new Error(message.error || 'Operation failed in browser adapter'))
      })
    }
  }

  private disconnect(socket: WebSocket) {
    this.adapters.delete(socket)
    for (const [id, operation] of this.pending)
      if (operation.adapter === socket) {
        operation.reject(new Error('The active browser adapter disconnected.'))
        this.pending.delete(id)
      }
    if (this.activeAdapter !== socket) return
    this.activeAdapter = undefined
    this.activeBoardId = undefined
    this.scene = null
    this.selectionIds = []
  }

  /** Serves one browser adapter connection until it closes. */
  connect(socket: WebSocket) {
    this.adapters.add(socket)
    console.error(`Browser adapter connected (${this.adapters.size} active).`)
    socket.send(JSON.stringify({ type: 'bridge_status', connected: true, revision: this.revision }))
    socket.on('message', (raw) => {
      try {
        this.receive(socket, JSON.parse(raw.toString()) as AdapterMessage)
      } catch {
        socket.send(JSON.stringify({ type: 'error', message: 'Invalid bridge message.' }))
      }
    })
    socket.on('close', () => this.disconnect(socket))
  }
}
