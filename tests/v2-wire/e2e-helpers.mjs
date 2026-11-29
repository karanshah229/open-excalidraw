// Browser helpers for the v2 wiring E2E (puppeteer-core, emulators, Vite in `--mode v2`).
//
// V2_TARGET=dev runs the same scenarios against the real dev project (open-excalidraw-dev-2)
// through the Vite dev server on localhost:5173: users, sign-in and admin reads then come from
// tests/v2-dev/e2e-dev-adapter.mjs (Admin SDK), and real Firebase traffic is allowed.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { resolve } from 'node:path'
import puppeteer from 'puppeteer-core'
import { chromePath } from '../helpers/platform.mjs'

export const target = process.env.V2_TARGET === 'dev' ? 'dev' : 'emulator'
const dev = target === 'dev' ? await import('../v2-dev/e2e-dev-adapter.mjs') : null
export const base = dev ? dev.base : (process.env.V2_BASE ?? 'http://127.0.0.1:5190')
export const authPort = process.env.V2_AUTH_PORT ?? '9910'
export const firestorePort = process.env.V2_FIRESTORE_PORT ?? '9920'
export const projectId = process.env.V2_PROJECT ?? 'demo-image-persistence'
const chrome = chromePath()

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function signUpUser(prefix) {
  if (dev) return dev.signUpUser(prefix)
  const email = `${prefix}-${Date.now()}-${randomBytes(2).toString('hex')}@example.test`
  const password = 'v2-wire-pass-123'
  const response = await fetch(
    `http://127.0.0.1:${authPort}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=emulator-only`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    },
  )
  assert.equal(response.status, 200, 'auth emulator sign-up')
  const body = await response.json()
  return { email, password, uid: body.localId }
}

export async function launch() {
  return puppeteer.launch({
    executablePath: chrome,
    headless: true,
    protocolTimeout: 180_000,
    args: ['--no-sandbox', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'],
  })
}

export async function newPage(browser, role, pageErrors) {
  const context = await browser.createBrowserContext()
  const page = await context.newPage()
  await page.setViewport({ width: 1400, height: 900 })
  page.on('dialog', (dialog) => dialog.accept())
  page.on('pageerror', (error) => pageErrors.push({ role, error: [error.message, ...(error.stack ?? '').split('\n').slice(1, 4).map((line) => line.trim())].join(' | ') }))
  page.on('console', (message) => {
    if (process.env.V2_E2E_CONSOLE && /board-core|error/i.test(message.text()))
      console.log(`  [${role}] ${message.text()}`)
  })
  if (dev) return page // dev target: the page talks to real dev Firebase
  await page.setRequestInterception(true)
  page.on('request', (request) => {
    // Never let test traffic reach real Firebase endpoints.
    if (/googleapis\.com|firebaseio\.com|cloudfunctions\.net/.test(new URL(request.url()).hostname))
      void request.abort()
    else void request.continue()
  })
  return page
}

export async function signIn(page, user, url = base) {
  if (dev) {
    await dev.signIn(page, user, url)
    await settleFirestore(page)
    return
  }
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  await page.evaluate(async ({ email, password }) => {
    const firebase = await import('/src/lib/firebase.ts')
    const source = await (await fetch('/src/lib/firebase.ts')).text()
    const authUrl = source.match(/"(\/node_modules\/\.vite[^/]*\/deps\/firebase_auth\.js\?v=\w+)"/)[1]
    const { signInWithEmailAndPassword } = await import(authUrl)
    await signInWithEmailAndPassword(firebase.getFirebaseAuth(), email, password)
  }, user)
  await page.waitForFunction(async () => {
    const firebase = await import('/src/lib/firebase.ts')
    return Boolean(firebase.getFirebaseAuth()?.currentUser)
  })
  await settleFirestore(page)
}

/**
 * Navigating away while Firestore's persistent (multi-tab IndexedDB) cache is still
 * initializing can leave the next page's Firestore client without any connection (seen on
 * both cores; an environment effect of fast scripted navigation). Wait for one completed
 * server read before navigating.
 */
export async function settleFirestore(page) {
  await page.evaluate(async () => {
    const firebase = await import('/src/lib/firebase.ts')
    const source = await (await fetch('/src/lib/firebase.ts')).text()
    const url = source.match(/"(\/node_modules\/\.vite[^/]*\/deps\/firebase_firestore\.js\?v=\w+)"/)[1]
    const { doc, getDocFromServer } = await import(url)
    await getDocFromServer(doc(firebase.getFirestoreDb(), 'sceneHeads', 'warmup')).catch(() => {})
  })
}

export async function createBoard(page, name = 'V2 board') {
  return page.evaluate(async (boardName) => {
    const { workspaceApi } = await import('/src/features/workspace/workspace-api.ts')
    const firebase = await import('/src/lib/firebase.ts')
    // The app activates the cloud workspace asynchronously after sign-in; make sure it is active
    // (idempotent) so the project is created under the signed-in identity.
    await workspaceApi.activateCloudWorkspace(firebase.getFirebaseAuth().currentUser.uid)
    const project = await workspaceApi.createProject('V2 wiring')
    const board = await workspaceApi.createBoard(project.id, boardName)
    return { boardId: board.id, projectId: project.id }
  }, name)
}

export async function openBoard(page, boardId, url = base) {
  await page.goto(`${url}/boards/${boardId}`, { waitUntil: 'domcontentloaded' })
  await waitForCanvas(page)
}

export async function waitForCanvas(page, timeout = 60_000) {
  await page.waitForFunction(
    () =>
      Boolean(window.__excalidrawAPI) &&
      document.querySelector('.excalidraw') &&
      window.__excalidrawAPI.getAppState().isLoading === false &&
      window.__boardCoreV2?.status?.kind !== 'loading',
    { timeout },
  )
}

/** Live (non-deleted) element ids, sorted. */
export const liveIds = (page) =>
  page.evaluate(() =>
    window.__excalidrawAPI
      .getSceneElements()
      .filter((e) => !e.isDeleted)
      .map((e) => e.id)
      .sort(),
  )

export async function waitForLiveCount(page, count, timeout = 20_000) {
  await page.waitForFunction(
    (expected) => window.__excalidrawAPI?.getSceneElements().filter((e) => !e.isDeleted).length === expected,
    { timeout },
    count,
  )
}

export async function drawRectangle(page, x, y, w = 120, h = 80) {
  await page.bringToFront() // keyboard shortcuts need the focused page
  await page.mouse.click(700, 60)
  await page.keyboard.press('Escape')
  await page.keyboard.press('r')
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + w, y + h, { steps: 6 })
  await page.mouse.up()
  await page.keyboard.press('Escape')
}

export async function waitForSynced(page, timeout = 25_000) {
  await page.waitForFunction(
    () => {
      const status = window.__boardCoreV2?.status
      return status && !status.pending && (status.kind === 'synced' || status.kind === 'local-only')
    },
    { timeout },
  )
}

export async function status(page) {
  return page.evaluate(() => window.__boardCoreV2?.status)
}

export async function headerText(page) {
  return page.$eval('.header-status-group', (node) => node.textContent ?? '').catch(() => '')
}

export async function shareAsLinkEditor(page, boardId, role = 'editor') {
  await page.evaluate(
    async ({ id, role }) => {
      const { sharingService } = await import('/src/features/sharing/sharing-service.ts')
      const config = await sharingService.getShareConfig(id)
      await sharingService.saveShareConfig({ ...config, generalAccess: 'anyone_with_link', generalRole: role })
    },
    { id: boardId, role },
  )
}

/** Reads the committed v2 head + object directly through the app's board-core modules. */
export async function readHead(page, boardId) {
  return page.evaluate(async (id) => {
    const { boardCoreServices } = await import('/src/features/scenes/scene-reader-v2.ts')
    const { readHeadScene } = await import('/src/features/board-core/scene-reader-core.ts')
    const firebase = await import('/src/lib/firebase.ts')
    const source = await (await fetch('/src/lib/firebase.ts')).text()
    const url = source.match(/"(\/node_modules\/\.vite[^/]*\/deps\/firebase_firestore\.js\?v=\w+)"/)[1]
    const { doc, runTransaction } = await import(url)
    // Test oracle: a transaction read is strongly consistent. getDocFromServer is answered from the
    // page's own head listener when one is active, which lags a fresh commit on real Firebase.
    const db = firebase.getFirestoreDb()
    const head = await runTransaction(db, async (tx) => (await tx.get(doc(db, 'sceneHeads', id))).data() ?? null)
    if (!head) return null
    const services = boardCoreServices()
    const result = await readHeadScene(services.cloud, id, { head })
    if (!result) return null
    return {
      revision: result.head.revision,
      reason: result.head.reason,
      ownerId: result.head.ownerId,
      projectId: result.head.projectId,
      live: result.scene.elements
        .filter((e) => !e.isDeleted)
        .map((e) => e.id)
        .sort(),
      all: result.scene.elements.length,
      files: Object.keys(result.scene.files),
      hydrated: Object.values(result.scene.files).filter((f) => f.dataURL).length,
    }
  }, boardId)
}

export async function screenshot(page, out, name) {
  await page.screenshot({ path: resolve(out, `${name}.png`) }).catch(() => {})
}

export async function openHistory(page) {
  const opened = await page.evaluate(() => {
    const button = document.querySelector('[data-testid="board-history-open"]')
    if (!button || button.disabled) return false
    button.click()
    return true
  })
  if (!opened) {
    await page.evaluate(() => document.querySelector('.sidebar-trigger')?.click())
    await page.waitForSelector('[data-testid="board-history-open"]:not([disabled])', { timeout: 20_000 })
    await page.click('[data-testid="board-history-open"]')
  }
  await page.waitForSelector('[data-testid="board-history-dialog"]', { timeout: 20_000 })
}

/** Adds elements as a user edit (restoreElements fills defaults); returns their ids. */
export async function addElements(page, specs) {
  return page.evaluate(async (specs) => {
    const { prepareInitialElements } = await import('/src/features/editor/initial-elements.ts')
    const { newSlideData } = await import('/src/features/slides/slide-model.ts')
    const api = window.__excalidrawAPI
    const current = api.getSceneElementsIncludingDeleted()
    const prepared = prepareInitialElements(
      specs.map((spec) => ({
        id: spec.id ?? `el-${crypto.getRandomValues(new Uint32Array(1))[0].toString(36).padStart(7, '0')}`,
        type: spec.type ?? 'rectangle',
        x: spec.x ?? 0,
        y: spec.y ?? 0,
        width: spec.width ?? 100,
        height: spec.height ?? 60,
        strokeColor: '#1e1e1e',
        backgroundColor: spec.backgroundColor ?? 'transparent',
        fillStyle: 'solid',
        ...(spec.slide ? { customData: newSlideData(current), name: null } : {}),
        ...(spec.fileId ? { fileId: spec.fileId, status: 'saved', scale: [1, 1] } : {}),
        ...(spec.frameId ? { frameId: spec.frameId } : {}),
        version: 1,
        versionNonce: crypto.getRandomValues(new Uint32Array(1))[0] % 2 ** 31,
      })),
    )
    window.__setUserInteracted()
    api.updateScene({ elements: [...current, ...prepared], captureUpdate: 'IMMEDIATELY' })
    return prepared.map((element) => element.id)
  }, specs)
}

/** Stamps (id:version) of all elements, for convergence checks. */
export const stamps = (page) =>
  page.evaluate(() =>
    window.__excalidrawAPI
      .getSceneElementsIncludingDeleted()
      .map((e) => `${e.id}:${e.version}:${e.isDeleted ? 'd' : 'l'}`)
      .sort(),
  )

export async function waitForCollab(page, peers = 1, timeout = 30_000) {
  await page.waitForFunction(
    (expected) =>
      window.__boardCoreV2?.roomMode === 'collab' &&
      window.__boardCoreV2.peers >= expected &&
      !document.querySelector('.collab-transition-banner'),
    { timeout },
    peers,
  )
}

const cdpSessions = new WeakMap()
/** Network emulation lives as long as its CDP session, so one session per page is kept open. */
export async function setOffline(page, offline) {
  let session = cdpSessions.get(page)
  if (!session) {
    session = await page.createCDPSession()
    await session.send('Network.enable')
    cdpSessions.set(page, session)
  }
  await session.send('Network.emulateNetworkConditions', {
    offline,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  })
}

/** Reads a Firestore document through the emulator REST API with admin rights (test oracle only). */
export async function adminDoc(path) {
  if (dev) return dev.adminDoc(path)
  const response = await fetch(
    `http://127.0.0.1:${firestorePort}/v1/projects/${projectId}/databases/(default)/documents/${path}`,
    { headers: { Authorization: 'Bearer owner' } },
  )
  return response.status === 200 ? response.json() : null
}

/** Lists a collection through the emulator REST API with admin rights (test oracle only). */
export async function adminList(path) {
  const response = await fetch(
    `http://127.0.0.1:${firestorePort}/v1/projects/${projectId}/databases/(default)/documents/${path}?pageSize=300`,
    { headers: { Authorization: 'Bearer owner' } },
  )
  return response.status === 200 ? ((await response.json()).documents ?? []) : []
}

/**
 * Writes delta documents as the Admin SDK does (tests/v2-backend/helpers.mjs `putDelta`), through the
 * emulator REST API. Emulator only. `deltas`: [{ id, elements, appState?, createdAtMs }].
 */
export async function adminPutDeltas(boardId, deltas) {
  if (dev) return dev.adminPutDeltas(boardId, deltas)
  const format = await import(new URL('../../functions/lib/v2/format.js', import.meta.url).href)
  const name = (id) => `projects/${projectId}/databases/(default)/documents/${format.sceneDeltaPath(boardId, id)}`
  const writes = deltas.map(({ id, elements, appState, createdAtMs }) => {
    const bytes = format.encodeDeltaBody({ elements, ...(appState ? { appState } : {}), files: {}, fileIds: [] })
    const integer = (value) => ({ integerValue: String(value) })
    return {
      update: {
        name: name(id),
        fields: {
          formatVersion: integer(1),
          baseRevision: integer(1),
          body: { bytesValue: Buffer.from(bytes).toString('base64') },
          sizeBytes: integer(bytes.byteLength),
          elementCount: integer(elements.length),
          createdAt: { timestampValue: new Date(createdAtMs).toISOString() },
          createdBy: { stringValue: 'u_delta' },
        },
      },
    }
  })
  const response = await fetch(
    `http://127.0.0.1:${firestorePort}/v1/projects/${projectId}/databases/(default)/documents:commit`,
    { method: 'POST', headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' }, body: JSON.stringify({ writes }) },
  )
  assert.equal(response.status, 200, `delta commit: ${await response.text()}`)
}

export async function waitForAdminDoc(path, predicate = Boolean, timeout = 20_000) {
  const deadline = Date.now() + timeout
  for (;;) {
    const doc = await adminDoc(path)
    if (predicate(doc)) return doc
    if (Date.now() > deadline) throw new Error(`document ${path} did not reach the expected state`)
    await sleep(250)
  }
}

/** Opens the slides panel, selects the first slide and shows its speaker notes editor. */
export async function openSlideNotes(page) {
  await page.bringToFront()
  const panelVisible = await page.$eval('.slides-panel', (panel) => panel.getClientRects().length > 0).catch(() => false)
  if (!panelVisible) await page.click('.slides-toggle')
  await page.waitForFunction(() => document.querySelector('.slides-panel')?.getClientRects().length > 0, { timeout: 20_000 })
  await page.waitForSelector('.slide-card', { timeout: 20_000 })
  await page.waitForFunction(
    () => {
      if (document.querySelector('.slide-properties')) return true
      document.querySelector('.slide-card')?.click()
      return false
    },
    { timeout: 20_000, polling: 300 },
  )
  await page.waitForFunction(
    () => {
      if (document.querySelector('#slide-notes-input')) return true
      const button = [...(document.querySelector('.slide-properties')?.querySelectorAll('button') ?? [])].find(
        (candidate) => candidate.textContent.trim() === 'Notes',
      )
      button?.click()
      return false
    },
    { timeout: 20_000, polling: 300 },
  )
  await page.waitForSelector('#slide-notes-input:not([disabled])', { timeout: 30_000 })
}

export const noteStatus = (page) =>
  page.$eval('.slide-notes p[role="status"]', (node) => node.textContent ?? '').catch(() => '')

/** Replaces the speaker note text and waits until the cloud confirmed it. */
export async function writeSlideNote(page, text) {
  await page.click('#slide-notes-input', { clickCount: 3 })
  await page.keyboard.down('Control')
  await page.keyboard.press('a')
  await page.keyboard.up('Control')
  await page.keyboard.press('Backspace')
  await page.type('#slide-notes-input', text)
  await page.waitForFunction(
    (expected) =>
      document.querySelector('#slide-notes-input')?.value === expected &&
      document.querySelector('.slide-notes p[role="status"]')?.textContent === 'All notes saved',
    { timeout: 30_000 },
    text,
  )
}
