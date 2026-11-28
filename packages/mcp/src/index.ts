import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { WebSocketServer } from 'ws'
import { createBridgeClientVerifier, isLoopbackHost, resolveBridgeSecurityConfig } from './bridge-security.js'
import { BrowserBridge } from './bridge.js'
import { registerCanvasTools } from './tools-canvas.js'
import { registerAnalysisTools, registerLayoutTools } from './tools-layout.js'
import { registerWorkspaceTools } from './tools-workspace.js'

const bridgeConfig = resolveBridgeSecurityConfig()
const bridge = new BrowserBridge()
const mcp = new McpServer({ name: 'open-excalidraw', version: '0.2.0' })
registerCanvasTools(mcp, bridge)
registerLayoutTools(mcp, bridge)
registerWorkspaceTools(mcp, bridge)
registerAnalysisTools(mcp, bridge)

// Loopback bind + Origin allowlist (+ optional pairing token). See bridge-security.ts for the threat model.
if (!isLoopbackHost(bridgeConfig.host))
  console.error(`WARNING: the browser adapter bridge listens on ${bridgeConfig.host}; other devices can reach it.`)
const socketServer = new WebSocketServer({
  host: bridgeConfig.host,
  port: bridgeConfig.port,
  verifyClient: createBridgeClientVerifier(bridgeConfig, (message) => console.error(message)),
})
socketServer.on('connection', (socket) => bridge.connect(socket))

await mcp.connect(new StdioServerTransport())
console.error(
  `OpenExcalidraw MCP is ready; browser adapter WebSocket on ws://${bridgeConfig.host}:${bridgeConfig.port}`,
)
