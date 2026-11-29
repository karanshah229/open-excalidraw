// Phase 1 editor-split browser smoke test (emulators + Vite dev server must already run).
//
//   SMOKE_BASE=http://127.0.0.1:9780 SMOKE_AUTH_PORT=9710 SMOKE_BRIDGE_PORT=9799 node tests/editor/browser-smoke.mjs
//
// Matches apps/whiteboard/.env.phase1 + phase1.firebase.json. Steps: sign in, create a board,
// draw, reload (scene persists), share as link editor, open as a second (guest) context and
// check live edits propagate both ways, open the history dialog, import a .excalidraw file,
// and drive the MCP bridge (an operation, plus a throwing one that must reply and not stall).
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import { createRequire } from 'node:module'
import { chromePath } from '../helpers/platform.mjs'
// ws is a dependency of the MCP package, not of the workspace root.
const { WebSocketServer } = createRequire(new URL('../../packages/mcp/package.json', import.meta.url))('ws')

const base = process.env.SMOKE_BASE ?? 'http://127.0.0.1:9780'
const authPort = process.env.SMOKE_AUTH_PORT ?? '9710'
const bridgePort = Number(process.env.SMOKE_BRIDGE_PORT ?? 9799)
const chrome = chromePath()
const out = fileURLToPath(new URL('../../.system_generated/phase1/smoke/', import.meta.url))
await mkdir(out, { recursive: true })

const results = []
const diagnosticPages = {}
const pageErrors = []
async function step(name, fn) {
  const start = Date.now()
  try {
    await fn()
    results.push({ name, ok: true, ms: Date.now() - start })
    console.log(`PASS ${name}`)
  } catch (error) {
    for (const [role, pg] of Object.entries(diagnosticPages)) {
      try {
        const info = await pg.evaluate(() => ({ url: location.pathname, count: window.__excalidrawAPI?.getSceneElements().filter((e) => !e.isDeleted).length, core: window.__boardCoreV2 && { roomMode: window.__boardCoreV2.roomMode, peers: window.__boardCoreV2.peers, status: window.__boardCoreV2.status }, text: document.body.innerText.slice(0, 300) }))
        console.log('  diag', role, JSON.stringify(info))
        await pg.screenshot({ path: resolve(out, `fail-${role}-${results.length}.png`) })
      } catch {
        /* diagnostics are best effort */
      }
    }
    results.push({ name, ok: false, ms: Date.now() - start, error: String(error?.message ?? error) })
    console.log(`FAIL ${name}: ${error?.message ?? error}`)
  }
}

// --- fake MCP bridge -------------------------------------------------------
const bridgeMessages = []
let bridgeSocket = null
const wss = new WebSocketServer({ host: '127.0.0.1', port: bridgePort })
wss.on('connection', (socket) => {
  bridgeSocket = socket
  socket.on('message', (raw) => {
    try {
      bridgeMessages.push(JSON.parse(String(raw)))
    } catch {
      /* ignore */
    }
  })
})
const sendOperation = (operation) => bridgeSocket.send(JSON.stringify({ type: 'operation', operation }))
async function waitForBridge(predicate, timeout = 15000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    // Predicates may use the index (messages received after a point), so pass it on.
    const found = bridgeMessages.find((message, index) => predicate(message, index))
    if (found) return found
    await new Promise((r) => setTimeout(r, 100))
  }
  const seen = bridgeMessages.filter((m) => m.operationId || m.type !== 'scene').concat(bridgeMessages.slice(-3)).map((m) => `${m.type}${m.operationId ? `:${m.operationId}` : ''}${m.scene ? `(${m.scene.elements.length})` : ''}`)
  throw new Error(`bridge message not received (${bridgeMessages.length} received; last: ${seen.join(', ') || 'none'})`)
}

// --- helpers ---------------------------------------------------------------
const email = `owner-${Date.now()}@example.test`
const password = 'phase1-smoke-pass'
const signUp = await fetch(
  `http://127.0.0.1:${authPort}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=emulator-only`,
  {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  },
)
assert.equal(signUp.status, 200, 'auth emulator sign-up')

const browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox'] })
async function newPage(role) {
  const context = await browser.createBrowserContext()
  const page = await context.newPage()
  await page.setViewport({ width: 1400, height: 900 })
  page.on('dialog', (dialog) => dialog.accept())
  page.on('pageerror', (error) => pageErrors.push({ role, error: error.message }))
  await page.setRequestInterception(true)
  page.on('request', (request) => {
    // Never let test traffic reach real Firebase endpoints.
    if (/googleapis\.com|firebaseio\.com|cloudfunctions\.net/.test(new URL(request.url()).hostname)) void request.abort()
    else void request.continue()
  })
  return page
}
async function signIn(page) {
  await page.goto(base, { waitUntil: 'domcontentloaded' })
  await page.evaluate(
    async ({ email, password }) => {
      const firebase = await import('/src/lib/firebase.ts')
      const source = await (await fetch('/src/lib/firebase.ts')).text()
      const authUrl = source.match(/"(\/node_modules\/\.vite\/deps\/firebase_auth\.js\?v=\w+)"/)[1]
      const { signInWithEmailAndPassword } = await import(authUrl)
      await signInWithEmailAndPassword(firebase.getFirebaseAuth(), email, password)
    },
    { email, password },
  )
}
async function waitForCanvas(page) {
  await page.waitForFunction(() => Boolean(window.__excalidrawAPI) && document.querySelector('.excalidraw'), {
    timeout: 60000,
  })
  await new Promise((r) => setTimeout(r, 500))
}
async function drawRectangle(page, x, y) {
  await page.mouse.click(700, 120) // focus canvas area without drawing
  await page.keyboard.press('Escape')
  await page.keyboard.press('r')
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + 120, y + 80, { steps: 8 })
  await page.mouse.up()
  await page.keyboard.press('Escape')
}
async function waitForSaved(page, timeout = 20000) {
  await page.waitForFunction(() => window.__pendingScene?.() === null, { timeout })
  await page.waitForFunction(() => !/\bSaving\b/.test(document.querySelector('.header-status-group')?.textContent ?? ''), {
    timeout,
  })
}

let boardId
const owner = await newPage('owner')
diagnosticPages.owner = owner

await step('owner signs in and creates a board', async () => {
  await signIn(owner)
  boardId = await owner.evaluate(async () => {
    const { workspaceApi } = await import('/src/features/workspace/workspace-api.ts')
    const project = await workspaceApi.createProject('Phase 1 smoke')
    const board = await workspaceApi.createBoard(project.id, 'Smoke board')
    return board.id
  })
  assert.ok(boardId)
  await owner.goto(`${base}/boards/${boardId}`, { waitUntil: 'domcontentloaded' })
  await waitForCanvas(owner)
})

await step('draw a rectangle and autosave', async () => {
  await drawRectangle(owner, 500, 400)
  await owner.waitForFunction(() => window.__excalidrawAPI.getSceneElements().length === 1, { timeout: 5000 })
  await waitForSaved(owner)
  await owner.screenshot({ path: resolve(out, '1-drawn.png') })
})

await step('reload keeps the scene', async () => {
  await owner.reload({ waitUntil: 'domcontentloaded' })
  await waitForCanvas(owner)
  await owner.waitForFunction(() => window.__excalidrawAPI.getSceneElements().filter((e) => !e.isDeleted).length === 1, {
    timeout: 15000,
  })
  // Opening a board writes nothing (B02): no pending scene and no Saving state after the first onChange.
  await new Promise((r) => setTimeout(r, 1000))
  assert.equal(await owner.evaluate(() => window.__pendingScene()), null, 'opening a board schedules no save (B02)')
  assert.ok(!/\bSaving\b/.test(await owner.$eval('.header-status-group', (n) => n.textContent)), 'no Saving status on open')
})

await step('MCP bridge: scene published, add_elements applied, throwing op replies and does not stall', async () => {
  await waitForBridge((m) => m.type === 'scene' && m.boardId === boardId)
  sendOperation({ id: 'op-add', type: 'add_elements', elements: [{ type: 'rectangle', x: 900, y: 500, width: 60, height: 40 }] })
  const applied = await waitForBridge((m) => m.type === 'scene' && m.operationId === 'op-add')
  assert.ok(applied.scene.elements.length >= 2)
  // A frame skeleton without children throws inside convertToExcalidrawElements (risk M2).
  sendOperation({ id: 'op-throw', type: 'add_elements', elements: [{ type: 'frame', x: 0, y: 0, children: null }] })
  const failed = await waitForBridge((m) => m.type === 'operation_result' && m.operationId === 'op-throw')
  assert.equal(failed.ok, false, 'throwing operation gets an error reply')
  sendOperation({ id: 'op-unknown', type: 'not_an_operation' })
  const unknown = await waitForBridge((m) => m.type === 'operation_result' && m.operationId === 'op-unknown')
  assert.equal(unknown.ok, false)
  // Scene publishing still works after the failure: a local edit is echoed to the bridge.
  const before = bridgeMessages.length
  await drawRectangle(owner, 300, 600)
  await waitForBridge((m, index) => index >= before && m.type === 'scene' && !m.operationId && m.scene.elements.length >= 3)
  await waitForSaved(owner)
})

await step('share as link editor', async () => {
  await owner.evaluate(async (id) => {
    const { sharingService } = await import('/src/features/sharing/sharing-service.ts')
    const config = await sharingService.getShareConfig(id)
    await sharingService.saveShareConfig({ ...config, generalAccess: 'anyone_with_link', generalRole: 'editor' })
  }, boardId)
  await owner.reload({ waitUntil: 'domcontentloaded' })
  await waitForCanvas(owner)
})

const guest = await newPage('guest')
diagnosticPages.guest = guest
await step('guest opens the shared board as an editor', async () => {
  await guest.goto(`${base}/boards/${boardId}`, { waitUntil: 'domcontentloaded' })
  await waitForCanvas(guest)
  await guest.waitForFunction(() => window.__excalidrawAPI.getSceneElements().filter((e) => !e.isDeleted).length === 3, {
    timeout: 20000,
  })
  assert.equal(await guest.evaluate(() => window.__excalidrawAPI.getAppState().viewModeEnabled), false, 'guest can edit')
})

await step('live edit propagates owner -> guest and guest -> owner', async () => {
  await owner.waitForFunction(() => window.__boardCoreV2?.roomMode === 'collab', { timeout: 20000 })
  await guest.waitForFunction(() => window.__boardCoreV2?.roomMode === 'collab', { timeout: 20000 })
  await new Promise((r) => setTimeout(r, 1500))
  await owner.waitForFunction(() => !document.querySelector('.collab-transition-banner'), { timeout: 5000 })
  await guest.waitForFunction(() => !document.querySelector('.collab-transition-banner'), { timeout: 5000 })
  await drawRectangle(owner, 650, 250)
  await guest.waitForFunction(() => window.__excalidrawAPI.getSceneElements().filter((e) => !e.isDeleted).length === 4, {
    timeout: 20000,
  })
  await drawRectangle(guest, 1000, 650)
  await owner.waitForFunction(() => window.__excalidrawAPI.getSceneElements().filter((e) => !e.isDeleted).length === 5, {
    timeout: 20000,
  })
  await guest.screenshot({ path: resolve(out, '2-guest.png') })
})

await step('remote edits never enter local undo (B41)', async () => {
  // The owner's own last edit was the rectangle at (650,250); the guest's rectangle must survive an owner undo.
  const ids = await owner.evaluate(() => window.__excalidrawAPI.getSceneElements().map((e) => e.id))
  await owner.mouse.click(1300, 120)
  await owner.keyboard.down('Control')
  await owner.keyboard.press('z')
  await owner.keyboard.up('Control')
  await new Promise((r) => setTimeout(r, 800))
  const remaining = await owner.evaluate(() => window.__excalidrawAPI.getSceneElements().filter((e) => !e.isDeleted).map((e) => e.id))
  assert.ok(remaining.includes(ids[ids.length - 1]), 'the collaborator element is not undone by the owner')
})

await guest.browserContext().close()
delete diagnosticPages.guest

await step('history dialog opens', async () => {
  await owner.reload({ waitUntil: 'domcontentloaded' })
  await waitForCanvas(owner)
  const opened = await owner.evaluate(() => {
    const button = document.querySelector('[data-testid="board-history-open"]')
    if (!button || button.disabled) return false
    button.click()
    return true
  })
  if (!opened) {
    // The Slides sidebar may be closed; open it, then use its History button.
    await owner.evaluate(() => document.querySelector('.sidebar-trigger')?.click())
    await owner.waitForSelector('[data-testid="board-history-open"]:not([disabled])', { timeout: 20000 })
    await owner.click('[data-testid="board-history-open"]')
  }
  await owner.waitForFunction(() => [...document.querySelectorAll('[role="dialog"]')].some((d) => /history/i.test(d.textContent)), {
    timeout: 20000,
  })
  await owner.screenshot({ path: resolve(out, '3-history.png') })
  await owner.keyboard.press('Escape')
  await new Promise((r) => setTimeout(r, 500))
})

await step('import a .excalidraw file replaces the scene as one edit', async () => {
  const file = resolve(out, 'import.excalidraw')
  await writeFile(
    file,
    JSON.stringify({
      type: 'excalidraw',
      version: 2,
      source: 'phase1-smoke',
      elements: [
        {
          id: 'imported-rect',
          type: 'rectangle',
          x: 100,
          y: 100,
          width: 200,
          height: 100,
          angle: 0,
          strokeColor: '#1e1e1e',
          backgroundColor: 'transparent',
          fillStyle: 'solid',
          strokeWidth: 2,
          strokeStyle: 'solid',
          roughness: 1,
          opacity: 100,
          groupIds: [],
          frameId: null,
          roundness: null,
          seed: 1,
          version: 1,
          versionNonce: 1,
          isDeleted: false,
          boundElements: null,
          updated: 1,
          link: null,
          locked: false,
        },
      ],
      appState: { viewBackgroundColor: '#ffffff' },
      files: {},
    }),
  )
  const input = await owner.$('input[aria-label="Import board file"]')
  await input.uploadFile(file)
  await owner.waitForFunction(
    () => {
      const live = window.__excalidrawAPI.getSceneElements().filter((e) => !e.isDeleted)
      return live.length === 1 && live[0].id === 'imported-rect'
    },
    { timeout: 15000 },
  )
  await waitForSaved(owner)
  await owner.reload({ waitUntil: 'domcontentloaded' })
  await waitForCanvas(owner)
  await owner.waitForFunction(
    () => {
      const live = window.__excalidrawAPI.getSceneElements().filter((e) => !e.isDeleted)
      return live.length === 1 && live[0].id === 'imported-rect'
    },
    { timeout: 15000 },
  )
  await owner.screenshot({ path: resolve(out, '4-imported.png') })
})

await browser.close()
wss.close()
const relevantErrors = pageErrors.filter((e) => !/ResizeObserver/.test(e.error))
await writeFile(resolve(out, 'results.json'), JSON.stringify({ results, pageErrors: relevantErrors }, null, 2))
console.log(`\n${results.filter((r) => r.ok).length}/${results.length} steps passed; page errors: ${relevantErrors.length}`)
for (const e of relevantErrors) console.log(`  page error (${e.role}): ${e.error}`)
process.exit(results.every((r) => r.ok) ? 0 : 1)
