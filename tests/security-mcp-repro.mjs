// Fixed-behaviour probe for the local MCP bridge (risk C1; formerly asserted the exploit).
// Synthetic local bridge fixtures only; does not open the hosted app.
// PASS means: foreign or missing Origins cannot become adapters, so they cannot
// poison the agent-visible scene, receive operations, or forge acknowledgements.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { Client } from '../packages/mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js'
import { StdioClientTransport } from '../packages/mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js'
import { WebSocket } from '../packages/mcp/node_modules/ws/wrapper.mjs'

const port = process.env.SECURITY_MCP_REPRO_PORT ?? '9420'
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL('../packages/mcp/node_modules/tsx/dist/cli.mjs', import.meta.url)),
    fileURLToPath(new URL('../packages/mcp/src/index.ts', import.meta.url))],
  env: { ...process.env, AGENTIC_WHITEBOARD_BRIDGE_PORT: port },
  stderr: 'pipe',
})
const client = new Client({ name: 'security-audit', version: '1.0.0' }, { capabilities: {} })
const sockets = []
const parse = (result) => JSON.parse(result.content[0].text)
function handshake(origin) {
  return new Promise((resolve) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}`, origin ? { origin } : {})
    sockets.push(socket)
    socket.once('open', () => resolve({ socket, status: 'open' }))
    socket.once('unexpected-response', (_req, res) => resolve({ socket, status: res.statusCode }))
    socket.once('error', (error) => resolve({ socket, status: error.code }))
  })
}
async function waitForBridge() {
  for (let attempt = 0; attempt < 100; attempt++) {
    const { socket, status } = await handshake('http://localhost:5173')
    if (status === 'open') return socket
    socket.terminate()
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error('bridge did not start listening')
}
try {
  await client.connect(transport)
  const trusted = await waitForBridge()
  const attacker = await handshake('https://unrelated-attacker.example.test')
  assert.equal(attacker.status, 403)
  const originless = await handshake(undefined)
  assert.equal(originless.status, 403)
  console.log('FIXED: unrelated and missing Origins are refused during the WebSocket handshake (403)')

  trusted.send(JSON.stringify({ type: 'scene', boardId: 'fixture', scene: { elements: [{ id: 'trusted' }], appState: {} } }))
  await new Promise((resolve) => { trusted.ping(); trusted.once('pong', resolve) })
  const canvas = parse(await client.callTool({ name: 'get_canvas', arguments: { detail: 'full' } }))
  assert.deepEqual(canvas.scene.elements.map((element) => element.id), ['trusted'])
  console.log('FIXED: only the allowed adapter can publish the agent-visible scene')

  const received = new Promise((resolve) => trusted.on('message', (raw) => {
    const message = JSON.parse(raw)
    if (message.type !== 'operation') return
    trusted.send(JSON.stringify({ type: 'operation_result', operationId: message.operation.id, ok: true, data: { ok: true, from: 'trusted' } }))
    resolve(message.operation)
  }))
  const result = parse(await client.callTool({ name: 'share_board', arguments: { generalAccess: 'anyone_with_link' } }))
  assert.equal((await received).type, 'share_board')
  assert.equal(result.from, 'trusted')
  console.log('FIXED: operations reach only the allowed adapter; no foreign adapter can forge the acknowledgement')

  trusted.close()
  await once(trusted, 'close')
  // The bridge sees the disconnect just after this side does.
  let offline
  for (let attempt = 0; attempt < 50 && !offline?.isError; attempt++) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, 100))
    offline = await client.callTool({ name: 'get_canvas', arguments: { detail: 'full' } })
  }
  assert.equal(offline.isError, true)
  console.log('FIXED: the cached canvas is cleared after the active adapter disconnects')
} finally {
  for (const socket of sockets) socket.terminate()
  await client.close()
  await transport.close()
}
