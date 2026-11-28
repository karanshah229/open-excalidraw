// C1: the local MCP bridge binds loopback, enforces an Origin allowlist (and an
// optional pairing token), and the browser adapter rejects malformed/unknown
// operations with an error result.
// Run: node packages/mcp/node_modules/tsx/dist/cli.mjs --test tests/security-fixes/mcp-bridge.test.ts
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { connect as tcpConnect } from 'node:net'
import { networkInterfaces } from 'node:os'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { WebSocket } from '../../packages/mcp/node_modules/ws/wrapper.mjs'
import {
  checkBridgeClient,
  HOSTED_ORIGINS,
  isLoopbackOrigin,
  resolveBridgeSecurityConfig,
} from '../../packages/mcp/src/bridge-security'
import {
  drawingOperationTypes,
  parseBridgeMessage,
  redactBridgeUrl,
  resolveMcpBridgeUrl,
} from '../../apps/whiteboard/src/features/mcp-bridge/bridge-protocol'

// Port block 9400-9499 belongs to the security-fixes agent (docs/rework/PROGRESS.md).
const BASE_PORT = Number(process.env.SECURITY_FIXES_BRIDGE_PORT ?? 9410)
const tsx = fileURLToPath(new URL('../../packages/mcp/node_modules/tsx/dist/cli.mjs', import.meta.url))
const server = fileURLToPath(new URL('../../packages/mcp/src/index.ts', import.meta.url))

async function startBridge(port: number, env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [tsx, server], {
    env: { ...process.env, AGENTIC_WHITEBOARD_BRIDGE_PORT: String(port), ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderr = ''
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`bridge did not start:\n${stderr}`)), 30_000)
    child.stderr!.on('data', (chunk) => {
      stderr += chunk
      if (stderr.includes('MCP is ready')) {
        clearTimeout(timer)
        resolve()
      }
    })
    child.once('exit', (code) => reject(new Error(`bridge exited ${code}:\n${stderr}`)))
  })
  // The stdio transport reports ready before the WebSocket server finishes listening.
  for (let attempt = 0; ; attempt++) {
    const listening = await new Promise<boolean>((resolve) => {
      const probe = tcpConnect(port, '127.0.0.1')
      probe.once('connect', () => {
        probe.destroy()
        resolve(true)
      })
      probe.once('error', () => resolve(false))
    })
    if (listening) break
    if (attempt > 100) throw new Error(`bridge never listened:\n${stderr}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return { child, logs: () => stderr }
}

async function stopBridge(child: ChildProcess) {
  if (child.exitCode !== null) return
  child.stdin?.end()
  child.kill()
  await once(child, 'exit')
}

/** Resolves 'open' or the HTTP status / error code of a refused handshake. */
function connect(url: string, headers: Record<string, string> = {}): Promise<string> {
  return new Promise((resolve) => {
    const socket = new WebSocket(url, { headers })
    socket.once('open', () => {
      socket.close()
      resolve('open')
    })
    socket.once('unexpected-response', (_req: unknown, res: { statusCode: number }) => {
      resolve(String(res.statusCode))
      socket.terminate()
    })
    socket.once('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? error.message))
  })
}

void describe('bridge security policy (unit)', () => {
  void test('defaults: loopback host, hosted origins, no missing-Origin, no token', () => {
    const config = resolveBridgeSecurityConfig({})
    assert.equal(config.host, '127.0.0.1')
    assert.equal(config.port, 8787)
    for (const origin of HOSTED_ORIGINS) assert.ok(config.allowedOrigins.has(origin))
    assert.equal(config.allowMissingOrigin, false)
    assert.equal(config.token, undefined)
  })

  void test('loopback dev origins on any port are allowed; look-alikes are not', () => {
    for (const origin of [
      'http://localhost:5173',
      'http://127.0.0.1:4173',
      'https://app.localhost:3000',
      'http://[::1]:5173',
    ])
      assert.ok(isLoopbackOrigin(origin), origin)
    for (const origin of [
      'http://localhost.evil.test',
      'http://127.0.0.1.nip.io',
      'file://',
      'null',
      'http://192.168.1.5:5173',
    ])
      assert.equal(isLoopbackOrigin(origin), false, origin)
  })

  void test('origin and token decisions', () => {
    const config = resolveBridgeSecurityConfig({
      AGENTIC_WHITEBOARD_BRIDGE_ALLOWED_ORIGINS: 'https://custom.example.test/',
    })
    assert.deepEqual(checkBridgeClient({ origin: 'https://open-excalidraw-b2ab4.web.app' }, config), { ok: true })
    assert.deepEqual(checkBridgeClient({ origin: 'https://custom.example.test' }, config), { ok: true })
    assert.equal(checkBridgeClient({ origin: 'https://evil.example.test' }, config).ok, false)
    assert.equal(checkBridgeClient({ origin: 'null' }, config).ok, false)
    assert.equal(checkBridgeClient({}, config).ok, false)
    assert.deepEqual(
      checkBridgeClient({}, resolveBridgeSecurityConfig({ AGENTIC_WHITEBOARD_BRIDGE_ALLOW_NO_ORIGIN: 'true' })),
      { ok: true },
    )
    const paired = resolveBridgeSecurityConfig({ AGENTIC_WHITEBOARD_BRIDGE_TOKEN: 's3cret' })
    assert.equal(checkBridgeClient({ origin: 'http://localhost:5173', url: '/' }, paired).ok, false)
    assert.equal(checkBridgeClient({ origin: 'http://localhost:5173', url: '/?token=wrong' }, paired).ok, false)
    assert.deepEqual(checkBridgeClient({ origin: 'http://localhost:5173', url: '/?token=s3cret' }, paired), {
      ok: true,
    })
    assert.throws(() => resolveBridgeSecurityConfig({ AGENTIC_WHITEBOARD_BRIDGE_ALLOWED_ORIGINS: 'not a url' }))
  })
})

void describe('bridge server (real MCP process)', () => {
  let bridge: Awaited<ReturnType<typeof startBridge>>
  const port = BASE_PORT
  before(async () => {
    bridge = await startBridge(port)
  })
  after(async () => {
    await stopBridge(bridge.child)
  })

  void test('allowed origins connect', async () => {
    assert.equal(await connect(`ws://127.0.0.1:${port}`, { Origin: 'http://localhost:5173' }), 'open')
    assert.equal(
      await connect(`ws://127.0.0.1:${port}`, { Origin: 'https://open-excalidraw-b2ab4.firebaseapp.com' }),
      'open',
    )
  })

  void test('foreign and missing origins are refused with 403', async () => {
    assert.equal(await connect(`ws://127.0.0.1:${port}`, { Origin: 'https://unrelated-attacker.example.test' }), '403')
    assert.equal(await connect(`ws://127.0.0.1:${port}`), '403')
    assert.match(bridge.logs(), /Rejected browser adapter connection: Origin not allowed/)
  })

  void test('not reachable on non-loopback interfaces', async (t) => {
    const lan = Object.values(networkInterfaces())
      .flat()
      .find((entry) => entry && entry.family === 'IPv4' && !entry.internal)
    if (!lan) return t.skip('no non-loopback IPv4 interface on this machine')
    const result = await connect(`ws://${lan.address}:${port}`, { Origin: 'http://localhost:5173' })
    assert.notEqual(result, 'open', `bridge must not accept connections on ${lan.address}`)
  })
})

void describe('bridge server opt-ins', () => {
  void test('missing Origin accepted only with the explicit opt-in', async () => {
    const bridge = await startBridge(BASE_PORT + 1, { AGENTIC_WHITEBOARD_BRIDGE_ALLOW_NO_ORIGIN: 'true' })
    try {
      assert.equal(await connect(`ws://127.0.0.1:${BASE_PORT + 1}`), 'open')
      assert.equal(await connect(`ws://127.0.0.1:${BASE_PORT + 1}`, { Origin: 'https://evil.example.test' }), '403')
    } finally {
      await stopBridge(bridge.child)
    }
  })

  void test('pairing token is required when configured', async () => {
    const bridge = await startBridge(BASE_PORT + 2, { AGENTIC_WHITEBOARD_BRIDGE_TOKEN: 'pair-me' })
    const origin = { Origin: 'http://localhost:5173' }
    try {
      assert.equal(await connect(`ws://127.0.0.1:${BASE_PORT + 2}`, origin), '401')
      assert.equal(await connect(`ws://127.0.0.1:${BASE_PORT + 2}/?token=nope`, origin), '401')
      assert.equal(await connect(`ws://127.0.0.1:${BASE_PORT + 2}/?token=pair-me`, origin), 'open')
    } finally {
      await stopBridge(bridge.child)
    }
  })
})

void describe('browser adapter message validation', () => {
  const allowed = new Set([...drawingOperationTypes, 'get_slides'])
  const frame = (operation: unknown) => JSON.stringify({ type: 'operation', operation })

  void test('server status messages are ignored', () => {
    assert.deepEqual(parseBridgeMessage(JSON.stringify({ type: 'bridge_status', connected: true }), allowed), {
      kind: 'ignore',
    })
  })

  void test('valid operations pass through', () => {
    const parsed = parseBridgeMessage(frame({ id: 'op-1', type: 'delete_elements', ids: ['a', 'b'] }), allowed)
    assert.equal(parsed.kind, 'operation')
  })

  void test('unknown types are rejected with the operation id', () => {
    assert.deepEqual(parseBridgeMessage(frame({ id: 'op-2', type: 'format_disk' }), allowed), {
      kind: 'reject',
      operationId: 'op-2',
      error: "Unsupported operation type 'format_disk'.",
    })
    // Known protocol type that this adapter does not handle (presentation adapter case).
    const presentation = parseBridgeMessage(frame({ id: 'op-3', type: 'clear_canvas' }), new Set(['get_slides']))
    assert.equal(presentation.kind, 'reject')
  })

  void test('malformed payloads are rejected', () => {
    const badPatch = parseBridgeMessage(frame({ id: 'op-4', type: 'update_elements', patches: [{ id: 1 }] }), allowed)
    assert.equal(badPatch.kind, 'reject')
    assert.equal(badPatch.kind === 'reject' && badPatch.operationId, 'op-4')
    const badIds = parseBridgeMessage(frame({ id: 'op-5', type: 'delete_elements', ids: 'all' }), allowed)
    assert.equal(badIds.kind, 'reject')
    assert.deepEqual(parseBridgeMessage('{not json', allowed).kind, 'reject')
    assert.deepEqual(parseBridgeMessage(frame({ type: 'clear_canvas' }), allowed), {
      kind: 'reject',
      error: 'Operation id is missing or invalid.',
    })
  })

  void test('bridge URL carries the optional pairing token, masked for display', () => {
    assert.equal(resolveMcpBridgeUrl({}, undefined), 'ws://127.0.0.1:8787')
    const url = resolveMcpBridgeUrl({}, { getItem: () => 'pair-me' })
    assert.equal(url, 'ws://127.0.0.1:8787/?token=pair-me')
    assert.equal(redactBridgeUrl(url), 'ws://127.0.0.1:8787/?token=***')
  })
})
