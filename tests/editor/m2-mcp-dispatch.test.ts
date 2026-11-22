// Risk M2: an MCP canvas operation that threw (or an unsupported slide command)
// left operationRef set, which stopped scene publishing to the bridge for the
// rest of the session, and the caller got no reply.
import assert from 'node:assert/strict'
import {
  CANVAS_MUTATION_REFUSED,
  dispatchBridgeOperation,
  type OperationHandlerMap,
} from '../../apps/whiteboard/src/features/mcp-bridge/operation-dispatch.js'

const replies: Array<[string, boolean, unknown, string | undefined]> = []
let operationRef: string | null = null
let canMutate = true
const runtime = {
  reply: (id: string, ok: boolean, data?: unknown, error?: string) => void replies.push([id, ok, data, error]),
  canMutateCanvas: () => canMutate,
  beginCanvasOperation: (id: string) => {
    operationRef = id
  },
  endCanvasOperation: () => {
    operationRef = null
  },
}
const seen: Array<string | null> = []
const handlers: OperationHandlerMap<null> = {
  explode: {
    kind: 'canvas',
    run: () => {
      seen.push(operationRef)
      throw new Error('bad skeleton')
    },
  },
  explode_async: {
    kind: 'canvas',
    run: async () => {
      await Promise.resolve()
      throw new Error('async failure')
    },
  },
  early_return: { kind: 'canvas', run: (op) => runtime.reply(op.id, false, null, 'Unsupported slide command.') },
  ok: { kind: 'canvas', run: (op) => runtime.reply(op.id, true, { done: true }) },
  data_fail: {
    kind: 'data',
    run: () => {
      throw new Error('Board access denied.')
    },
  },
}

await dispatchBridgeOperation({ id: 'op1', type: 'explode' }, handlers, null, runtime)
assert.deepEqual(seen, ['op1'], 'scene echo is suppressed while the operation runs')
assert.equal(operationRef, null, 'a throwing handler always clears the operation window')
assert.deepEqual(replies.at(-1), ['op1', false, undefined, 'bad skeleton'], 'the caller gets an error reply')

await dispatchBridgeOperation({ id: 'op2', type: 'explode_async' }, handlers, null, runtime)
assert.equal(operationRef, null)
assert.deepEqual(replies.at(-1), ['op2', false, undefined, 'async failure'])

await dispatchBridgeOperation({ id: 'op3', type: 'early_return' }, handlers, null, runtime)
assert.equal(operationRef, null, 'an early-returning handler also clears the operation window')

await dispatchBridgeOperation({ id: 'op4', type: 'nope' }, handlers, null, runtime)
assert.deepEqual(
  replies.at(-1),
  ['op4', false, undefined, "Unsupported operation type 'nope'."],
  'unknown types get a reply',
)

await dispatchBridgeOperation({ id: 'op5', type: 'data_fail' }, handlers, null, runtime)
assert.deepEqual(replies.at(-1), ['op5', false, undefined, 'Board access denied.'])

canMutate = false
await dispatchBridgeOperation({ id: 'op6', type: 'ok' }, handlers, null, runtime)
assert.deepEqual(replies.at(-1), ['op6', false, undefined, CANVAS_MUTATION_REFUSED], 'read-only editors refuse mutations')
assert.equal(operationRef, null, 'a refused operation never opens the window')

canMutate = true
await dispatchBridgeOperation({ id: 'op7', type: 'ok' }, handlers, null, runtime)
assert.deepEqual(replies.at(-1), ['op7', true, { done: true }, undefined])
assert.equal(operationRef, null)
console.log('M2 MCP dispatch always clears the operation and replies on failure: PASS')
