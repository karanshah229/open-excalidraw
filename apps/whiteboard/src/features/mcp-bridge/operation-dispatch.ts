/**
 * Dispatch of validated MCP bridge operations to handlers, with uniform error
 * replies. Free of Excalidraw and Firebase imports so it can be unit tested;
 * the handlers themselves live in `operation-handlers.ts`.
 *
 * - `data` handlers (slide data, share info) run without the canvas guard.
 * - `canvas` handlers require editor access and a mounted editor. While one
 *   runs, the editor suppresses its own scene echo (`operationRef`); the
 *   dispatcher always ends that window, even when the handler throws (risk M2).
 * - A handler that throws gets an error reply instead of leaving the MCP call
 *   hanging until the server times out.
 */
import type { BridgeOperation } from './bridge-protocol'

export type OperationReply = (operationId: string, ok: boolean, data?: unknown, error?: string) => void

export interface OperationHandlerEntry<Context> {
  kind: 'data' | 'canvas'
  run(operation: BridgeOperation, context: Context): void | Promise<void>
}

export type OperationHandlerMap<Context> = Readonly<Record<string, OperationHandlerEntry<Context>>>

export interface OperationDispatchRuntime {
  reply: OperationReply
  /** False when the editor is read-only, restore-gated or unmounted. */
  canMutateCanvas(): boolean
  /** Marks a programmatic edit (B94) and suppresses scene echo for this operation id. */
  beginCanvasOperation(operationId: string): void
  endCanvasOperation(): void
}

export const CANVAS_MUTATION_REFUSED = 'Canvas mutations require editor access and a mounted editor.'

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export async function dispatchBridgeOperation<Context>(
  operation: BridgeOperation,
  handlers: OperationHandlerMap<Context>,
  context: Context,
  runtime: OperationDispatchRuntime,
): Promise<void> {
  const entry = Object.prototype.hasOwnProperty.call(handlers, operation.type) ? handlers[operation.type] : undefined
  if (!entry) {
    runtime.reply(operation.id, false, undefined, `Unsupported operation type '${operation.type}'.`)
    return
  }
  if (entry.kind === 'data') {
    try {
      await entry.run(operation, context)
    } catch (error) {
      runtime.reply(operation.id, false, undefined, errorMessage(error))
    }
    return
  }
  if (!runtime.canMutateCanvas()) {
    runtime.reply(operation.id, false, undefined, CANVAS_MUTATION_REFUSED)
    return
  }
  runtime.beginCanvasOperation(operation.id)
  try {
    await entry.run(operation, context)
  } catch (error) {
    runtime.reply(operation.id, false, undefined, errorMessage(error))
  } finally {
    runtime.endCanvasOperation()
  }
}
