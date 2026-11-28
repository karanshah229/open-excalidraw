import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'

/**
 * Connection policy for the local browser-adapter WebSocket.
 *
 * Threat model: the bridge relays agent operations (including sharing changes)
 * to a signed-in browser tab and feeds the tab's scene back to the agent. It
 * must not be reachable by other devices on the network or by arbitrary web
 * pages the user happens to visit. Binding to loopback stops other devices;
 * the Origin allowlist stops drive-by pages, because browsers always send a
 * truthful Origin header on WebSocket handshakes. A malicious process already
 * running on this machine can forge any header and is out of scope; the
 * optional pairing token raises the bar for it but is not a boundary.
 */

export const DEFAULT_BRIDGE_HOST = '127.0.0.1'
export const DEFAULT_BRIDGE_PORT = 8787
/** Hosted builds that are allowed to drive a local bridge. */
export const HOSTED_ORIGINS = [
  'https://open-excalidraw-b2ab4.web.app',
  'https://open-excalidraw-b2ab4.firebaseapp.com',
] as const

export type BridgeSecurityConfig = {
  host: string
  port: number
  /** Exact origins (scheme://host[:port]) allowed in addition to loopback dev origins. */
  allowedOrigins: ReadonlySet<string>
  /** Accept handshakes without an Origin header (non-browser clients). Off by default. */
  allowMissingOrigin: boolean
  /** Optional pairing token; when set every client must present it as `?token=`. */
  token?: string
}

export type BridgeClientDecision = { ok: true } | { ok: false; status: 401 | 403; reason: string }

const truthy = (value: string | undefined) => value === '1' || value?.toLowerCase() === 'true'

function normalizeOrigin(value: string): string | undefined {
  try {
    const url = new URL(value.trim())
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    return url.origin
  } catch {
    return undefined
  }
}

export function resolveBridgeSecurityConfig(env: NodeJS.ProcessEnv = process.env): BridgeSecurityConfig {
  const port = Number(env.AGENTIC_WHITEBOARD_BRIDGE_PORT ?? DEFAULT_BRIDGE_PORT)
  if (!Number.isInteger(port) || port < 0 || port > 65_535)
    throw new Error(`Invalid AGENTIC_WHITEBOARD_BRIDGE_PORT: ${env.AGENTIC_WHITEBOARD_BRIDGE_PORT}`)
  const extra = (env.AGENTIC_WHITEBOARD_BRIDGE_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  const allowedOrigins = new Set<string>(HOSTED_ORIGINS)
  for (const entry of extra) {
    const origin = normalizeOrigin(entry)
    if (!origin) throw new Error(`Invalid origin in AGENTIC_WHITEBOARD_BRIDGE_ALLOWED_ORIGINS: ${entry}`)
    allowedOrigins.add(origin)
  }
  const token = env.AGENTIC_WHITEBOARD_BRIDGE_TOKEN?.trim()
  return {
    host: env.AGENTIC_WHITEBOARD_BRIDGE_HOST?.trim() || DEFAULT_BRIDGE_HOST,
    port,
    allowedOrigins,
    allowMissingOrigin: truthy(env.AGENTIC_WHITEBOARD_BRIDGE_ALLOW_NO_ORIGIN),
    ...(token ? { token } : {}),
  }
}

/** Dev servers on this machine: http(s)://localhost, 127.0.0.1, [::1] or *.localhost on any port. */
export function isLoopbackOrigin(origin: string): boolean {
  const normalized = normalizeOrigin(origin)
  if (!normalized) return false
  const { hostname } = new URL(normalized)
  return hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '127.0.0.1' || hostname === '[::1]'
}

export function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || host === '::1' || /^127(?:\.\d{1,3}){3}$/.test(host)
}

function tokenMatches(expected: string, presented: string | null): boolean {
  if (presented === null) return false
  const a = Buffer.from(expected),
    b = Buffer.from(presented)
  return a.length === b.length && timingSafeEqual(a, b)
}

export function checkBridgeClient(
  request: { origin?: string | null; url?: string | null },
  config: BridgeSecurityConfig,
): BridgeClientDecision {
  const origin = request.origin?.trim()
  if (!origin) {
    if (!config.allowMissingOrigin)
      return {
        ok: false,
        status: 403,
        reason: 'Missing Origin header (set AGENTIC_WHITEBOARD_BRIDGE_ALLOW_NO_ORIGIN=true for non-browser clients).',
      }
  } else {
    const normalized = normalizeOrigin(origin)
    if (!normalized || (!isLoopbackOrigin(normalized) && !config.allowedOrigins.has(normalized)))
      return { ok: false, status: 403, reason: `Origin not allowed: ${origin}` }
  }
  if (config.token) {
    const presented = new URL(request.url ?? '/', 'wss://bridge.invalid').searchParams.get('token')
    if (!tokenMatches(config.token, presented))
      return { ok: false, status: 401, reason: 'Missing or invalid pairing token.' }
  }
  return { ok: true }
}

/** `ws` verifyClient adapter; rejected handshakes get an HTTP error status and never become adapters. */
export function createBridgeClientVerifier(config: BridgeSecurityConfig, log: (message: string) => void = () => {}) {
  return (
    info: { origin: string; req: IncomingMessage },
    callback: (result: boolean, code?: number, message?: string) => void,
  ) => {
    const decision = checkBridgeClient({ origin: info.origin || info.req.headers.origin, url: info.req.url }, config)
    if (decision.ok) callback(true)
    else {
      log(`Rejected browser adapter connection: ${decision.reason}`)
      callback(false, decision.status, decision.status === 401 ? 'Unauthorized' : 'Forbidden')
    }
  }
}
