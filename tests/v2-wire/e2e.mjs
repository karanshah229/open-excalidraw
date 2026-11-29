// v2 board core wired into the app: browser E2E over the behaviour-contract essentials.
//
// Needs the v2 stack running (see docs/rework/v2-integration.md):
//   bash tests/v2-wire/emulators.sh            # emulators 9900-9999, real rules + functions/lib
//   pnpm --filter @agentic-whiteboard/whiteboard exec vite --mode v2 --host 127.0.0.1 --port 5190 --strictPort
//   node tests/v2-wire/e2e.mjs [--only=create,flash,...]
//
// Against real dev Firebase instead (Vite dev server on localhost:5173, Admin SDK via ADC):
//   V2_TARGET=dev node tests/v2-wire/e2e.mjs [--only=...]   (or: node tests/v2-wire/run-e2e.mjs --dev)
//
// Every wait is a condition wait (no fixed sleeps for correctness). Results and screenshots go to
// .system_generated/v2-wire/e2e/.
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  base,
  settleFirestore,
  target,
  createBoard,
  drawRectangle,
  headerText,
  launch,
  liveIds,
  newPage,
  openBoard,
  openHistory,
  readHead,
  screenshot,
  shareAsLinkEditor,
  signIn,
  waitForAdminDoc,
  adminDoc,
  adminList,
  adminPutDeltas,
  openSlideNotes,
  writeSlideNote,
  addElements,
  stamps,
  waitForCollab,
  setOffline,
  signUpUser,
  sleep,
  status,
  waitForCanvas,
  waitForLiveCount,
  waitForSynced,
} from './e2e-helpers.mjs'
import { rectangle, seedLegacyBoard } from './legacy-fixture.mjs'

/**
 * Delta saves: the app saves deltas by default; the runner hands VITE_DELTA_SAVES to Vite, and 'false'
 * (the one-release escape hatch) makes the app under test write full saves only.
 */
const deltaSaves = process.env.VITE_DELTA_SAVES !== 'false'

/** The default sort order (UTF-16 code units), written out. */
const byCodeUnit = (a, b) => Number(a > b) - Number(a < b)

const out = fileURLToPath(new URL(`../../.system_generated/v2-wire/${target === 'dev' ? 'e2e-dev' : 'e2e'}/`, import.meta.url))
await mkdir(out, { recursive: true })
const only =
  process.argv
    .find((arg) => arg.startsWith('--only='))
    ?.slice(7)
    .split(',') ?? null

const results = []
/** The last step reached in the running scenario (printed on failure). */
let lastStep = ''
const step = (label) => {
  lastStep = label
  trace(label)
}
const pageErrors = []
const diagnostics = {}
async function scenario(id, name, fn) {
  if (only && !only.includes(id)) return
  const start = Date.now()
  lastStep = ''
  try {
    await fn()
    results.push({ id, name, ok: true, ms: Date.now() - start })
    console.log(`PASS ${id}: ${name} (${Date.now() - start} ms)`)
  } catch (error) {
    for (const [role, page] of Object.entries(diagnostics)) {
      try {
        const info = await page.evaluate(() => ({
          url: location.pathname,
          live: window.__excalidrawAPI?.getSceneElements().filter((e) => !e.isDeleted).length,
          status: window.__boardCoreV2?.status,
          mode: window.__boardCoreV2?.roomMode,
          peers: window.__boardCoreV2?.peers,
          viewMode: window.__excalidrawAPI?.getAppState().viewModeEnabled,
          tool: window.__excalidrawAPI?.getAppState().activeTool?.type,
          text: document.body.innerText.slice(0, 200),
        }))
        console.log('  diag', role, JSON.stringify(info))
        await screenshot(page, out, `fail-${id}-${role}`)
      } catch {
        /* best effort */
      }
    }
    results.push({ id, name, ok: false, ms: Date.now() - start, error: String(error?.stack ?? error) })
    console.log(`FAIL ${id}: ${name}: ${error?.message ?? error}${lastStep ? ` (last step: ${lastStep})` : ''}`)
  }
}
const trace = (label) => process.env.V2_E2E_TRACE && console.log(`  trace ${label}`)
/** Excalidraw undo/redo buttons (puppeteer Ctrl+Z does not reach Excalidraw headless on Windows). */
const clickHistoryButton = async (page, label) => {
  await page.bringToFront()
  await page.click(`button[aria-label="${label}"]`)
}
async function waitConverged(pages, timeout = 30000) {
  const deadline = Date.now() + timeout
  for (;;) {
    const all = await Promise.all(pages.map((page) => stamps(page)))
    if (all.every((value) => JSON.stringify(value) === JSON.stringify(all[0]))) return
    if (Date.now() > deadline) {
      const diff = all.map((value) => value.filter((stamp) => !all.every((other) => other.includes(stamp))))
      const ids = [...new Set(diff.flat().map((stamp) => stamp.split(':')[0]))]
      const copies = await Promise.all(
        pages.map((page) =>
          page.evaluate(
            (ids) => window.__excalidrawAPI.getSceneElementsIncludingDeleted().filter((e) => ids.includes(e.id)),
            ids,
          ),
        ),
      )
      const keys = new Set(copies.flat().flatMap((element) => Object.keys(element)))
      const differing = [...keys].filter(
        (key) => new Set(copies.map((list) => JSON.stringify(list[0]?.[key]))).size > 1,
      )
      console.log(
        '  divergent fields',
        JSON.stringify(differing.map((key) => [key, copies.map((list) => list[0]?.[key])])),
      )
      throw new Error(`pages did not converge: ${JSON.stringify(diff)}`)
    }
    await pages[0].waitForNetworkIdle({ idleTime: 200, timeout: 5000 }).catch(() => {})
  }
}
const track = (role, page) => (diagnostics[role] = page)
const untrack = (role) => delete diagnostics[role]
const ctrl = async (page, key, shift = false) => {
  await page.bringToFront()
  await page.keyboard.down('Control')
  if (shift) await page.keyboard.down('Shift')
  await page.keyboard.press(key)
  if (shift) await page.keyboard.up('Shift')
  await page.keyboard.up('Control')
}

const browser = await launch()
const ownerUser = await signUpUser('owner')
const owner = await newPage(browser, 'owner', pageErrors)
track('owner', owner)
await signIn(owner, ownerUser)
let boardId
let projectId

await scenario('create', 'create board + draw + reload persists; opening writes nothing (B02, B04)', async () => {
  ;({ boardId, projectId } = await createBoard(owner, 'V2 create'))
  await openBoard(owner, boardId)
  // A board created here opens before its head exists (fast create); the head follows. Read it
  // once the editor has it: the call publishes the board's Storage access before it answers.
  await waitForEditorHead(owner)
  const head0 = await readHead(owner, boardId)
  assert.ok(head0, 'the first head exists after open (the first-open call wrote it)')
  assert.equal(head0.ownerId, ownerUser.uid, 'first head bound to the real owner (B20)')
  assert.equal(head0.projectId, projectId)
  await drawRectangle(owner, 500, 400)
  await waitForLiveCount(owner, 1, 5000)
  assert.equal((await status(owner)).pending, true, 'the edit is pending: close warning armed (B67)')
  await waitForSynced(owner)
  const head1 = await readHead(owner, boardId)
  assert.equal(head1.live.length, 1)
  await owner.reload({ waitUntil: 'domcontentloaded' })
  await waitForCanvas(owner)
  await waitForLiveCount(owner, 1, 15000)
  const before = (await readHead(owner, boardId)).revision
  // Settle for Excalidraw's normalization onChange; nothing must be written or pending.
  await owner.waitForFunction(() => window.__boardCoreV2?.status?.kind === 'synced', { timeout: 10000 })
  await sleep(1200)
  assert.equal((await status(owner)).pending, false, 'opening a board schedules no save (B02)')
  assert.ok(!/\bSaving\b/.test(await headerText(owner)), 'no Saving status on open')
  assert.equal((await readHead(owner, boardId)).revision, before, 'no revision written on open')
  await screenshot(owner, out, '1-create')
})

/** The open editor's session has a head (read, or written by the first-open call). */
async function waitForEditorHead(page, timeout = 30_000) {
  await page.waitForFunction(() => window.__boardCoreV2?.status?.revision != null, { timeout })
}

/** The canvas is ready, or the page's first-open call is held (the usual open path waits for it). */
async function waitForCanvasOrHeldCall(page, hold, heldBefore, timeout = 60_000) {
  const deadline = Date.now() + timeout
  for (;;) {
    if (hold.count > heldBefore) return 'held'
    const ready = await page
      .evaluate(
        () =>
          Boolean(window.__excalidrawAPI) &&
          window.__excalidrawAPI.getAppState().isLoading === false &&
          window.__boardCoreV2?.status?.kind !== 'loading',
      )
      .catch(() => false)
    if (ready) return 'canvas'
    if (Date.now() > deadline) throw new Error('neither a canvas nor a held first-open call')
    await sleep(50)
  }
}

/** Holds `migrateBoardToV2` requests of held pages until `release()`, so a board's head cannot exist meanwhile. */
function callHold() {
  const waiting = []
  const hold = {
    on: false,
    get count() {
      return waiting.length
    },
    pass(request) {
      if (hold.on) waiting.push(request)
      else void request.continue().catch(() => {})
    },
    release() {
      hold.on = false
      for (const request of waiting.splice(0)) void request.continue().catch(() => {}) // a reloaded page's request is gone
    },
  }
  return hold
}

/**
 * A page in `context` whose `migrateBoardToV2` calls go through `hold`. On the emulators real
 * Firebase stays unreachable; on dev only that call is intercepted, everything else goes through.
 */
async function heldPage(context, role, hold) {
  const page = await context.newPage()
  await page.setViewport({ width: 1400, height: 900 })
  page.on('dialog', (dialog) => dialog.accept())
  page.on('pageerror', (error) => pageErrors.push({ role, error: [error.message, ...(error.stack ?? '').split('\n').slice(1, 4).map((line) => line.trim())].join(' | ') }))
  await page.setRequestInterception(true)
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (target !== 'dev' && /googleapis\.com|firebaseio\.com|cloudfunctions\.net/.test(url.hostname))
      return void request.abort()
    if (/migrateBoardToV2/.test(url.pathname)) hold.pass(request)
    else void request.continue().catch(() => {})
  })
  return page
}

/** Live elements of this device's v2 record of the board (what a reload opens before the head exists). */
const deviceLiveCount = (page, id) =>
  page.evaluate(async (boardId) => {
    const firebase = await import('/src/lib/firebase.ts')
    const key = `${firebase.getFirebaseAuth().currentUser.uid}:${boardId}`
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open('open-excalidraw-board-core-v2', 1)
      open.onsuccess = () => resolve(open.result)
      open.onerror = () => reject(open.error)
    })
    try {
      const record = await new Promise((resolve, reject) => {
        const request = db.transaction('scenes').objectStore('scenes').get(key)
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      return record?.scene.elements.filter((element) => !element.isDeleted).length ?? 0
    } finally {
      db.close()
    }
  }, id)

async function waitForDeviceRecord(page, id, count, timeout = 10_000) {
  const deadline = Date.now() + timeout
  while ((await deviceLiveCount(page, id)) < count) {
    if (Date.now() > deadline) throw new Error(`device record of ${id} never held ${count} elements`)
    await sleep(50)
  }
}

/** Open-path marks of the current page (DEV builds): ms from the start of access to each milestone. */
const openTiming = (page) =>
  page.evaluate(() => {
    const at = (name) => performance.getEntriesByName(`open:${name}`).at(-1)?.startTime ?? null
    const start = at('access-start')
    const since = (name) => (start == null || at(name) == null ? null : Math.round(at(name) - start))
    const names = ['local-workspace', 'auth', 'access-done', 'prepared', 'opened', 'session-loaded', 'migrated']
    return {
      sessionLoadedMs: since('session-loaded'),
      migratedMs: since('migrated'),
      marks: Object.fromEntries(names.map((name) => [name, since(name)])),
    }
  })

await scenario(
  'fastcreate',
  'a board created here opens before its head exists: edits before the head survive a reload, a second tab converges, the head gets them',
  async () => {
    const hold = callHold()
    const context = await browser.createBrowserContext()
    const page = await heldPage(context, 'fast-a', hold)
    track('fast-a', page)
    try {
      await signIn(page, ownerUser)
      step('fastcreate: create -> canvas (call not held)')
      const quick = await createBoard(page, 'V2 fast create')
      const opened = Date.now()
      await openBoard(page, quick.boardId)
      const canvasWallMs = Date.now() - opened
      const sessions = await page.evaluate(() => window.__boardCoreV2?.sessions)
      const quickTiming = await openTiming(page)
      console.log(`  fastcreate: open -> canvas ${canvasWallMs} ms (page load included); marks ${JSON.stringify(quickTiming.marks)}`)
      await waitForEditorHead(page)
      // The call also wrote the share policy; the editor re-reads the access and keeps its session.
      await page.waitForFunction(() => window.__boardCoreV2?.roomMode && window.__boardCoreV2.roomMode !== 'off', {
        timeout: 15_000,
      })
      await sleep(1500)
      assert.equal(await page.evaluate(() => window.__boardCoreV2?.sessions), sessions, 'the session was not re-created')

      step('fastcreate: open with the creation call held')
      hold.on = true
      const { boardId: id } = await createBoard(page, 'V2 fast create held')
      await openBoard(page, id)
      assert.equal(await adminDoc(`sceneHeads/${id}`), null, 'the canvas is ready before the head exists')
      const held = await openTiming(page)
      assert.ok(held.sessionLoadedMs != null && held.migratedMs == null, `the canvas did not wait for the head (${JSON.stringify(held)})`)
      assert.equal(await page.evaluate(() => window.__excalidrawAPI.getAppState().viewModeEnabled), false, 'editable before the head exists')
      await drawRectangle(page, 500, 400)
      await waitForLiveCount(page, 1, 5000)
      assert.equal((await status(page)).pending, true, 'the edit waits for the head: close warning armed (B67)')
      await waitForDeviceRecord(page, id, 1)

      // Reload while the call is still held. Before the workspace sync stored the board's metadata
      // the reload opens this device's copy at once; after it, the usual path waits for the head.
      step('fastcreate: reload before the head exists')
      let heldBefore = hold.count
      await page.reload({ waitUntil: 'domcontentloaded' })
      const reloaded = await waitForCanvasOrHeldCall(page, hold, heldBefore)
      console.log(`  fastcreate: after the reload: ${reloaded === 'canvas' ? 'canvas before the head' : 'usual path, waiting for the head'}`)
      if (reloaded === 'canvas') await waitForLiveCount(page, 1, 15000)
      assert.equal(await adminDoc(`sceneHeads/${id}`), null, 'still no head after the reload')
      await settleFirestore(page)

      // A second tab of the same device (same context) opens the board while it is being created.
      step('fastcreate: a second tab opens the board while it is being created')
      const second = await heldPage(context, 'fast-b', hold)
      track('fast-b', second)
      heldBefore = hold.count
      await second.goto(`${base}/boards/${id}`, { waitUntil: 'domcontentloaded' })
      await waitForCanvasOrHeldCall(second, hold, heldBefore)

      step('fastcreate: release the call; the edit made before the head reaches it')
      hold.release()
      // Same window: only the front tab renders (Excalidraw finishes loading on an animation frame).
      await waitForCanvas(second)
      await waitForLiveCount(second, 1, 15000)
      await page.bringToFront()
      await waitForCanvas(page)
      await waitForLiveCount(page, 1, 15000)
      await waitForSynced(page, 40_000)
      assert.deepEqual((await readHead(page, id)).live.length, 1, 'the edit made before the head is in it')

      step('fastcreate: both tabs edit and converge')
      // Two tabs share one window: only the front one renders (and reports its edits), and keyboard
      // shortcuts do not reach it reliably, so the element is added through the API.
      await second.bringToFront()
      await addElements(second, [{ id: 'fast-second-tab', x: 900, y: 900 }])
      await waitForLiveCount(second, 2, 5000)
      await waitForSynced(second, 40_000)
      await waitConverged([page, second])
      assert.equal((await readHead(page, id)).live.length, 2)
      await page.bringToFront()
      await page.reload({ waitUntil: 'domcontentloaded' })
      await waitForCanvas(page)
      await waitForLiveCount(page, 2, 15000)
    } finally {
      hold.release()
    }
    untrack('fast-a')
    untrack('fast-b')
    await context.close()
  },
)

await scenario('flash', 'delete all + reload shows an empty canvas from the first frame (B01)', async () => {
  await drawRectangle(owner, 300, 600)
  await waitForLiveCount(owner, 2)
  await waitForSynced(owner)
  await owner.mouse.click(700, 500)
  await ctrl(owner, 'a')
  await owner.keyboard.press('Delete')
  await waitForLiveCount(owner, 0)
  await waitForSynced(owner)
  assert.deepEqual((await readHead(owner, boardId)).live, [], 'the empty scene is the committed head')
  // Record the element count of every rendered frame from the first one on.
  await owner.evaluateOnNewDocument(() => {
    window.__frames = []
    const tick = () => {
      if (window.__excalidrawAPI)
        window.__frames.push(window.__excalidrawAPI.getSceneElements().filter((e) => !e.isDeleted).length)
      if (window.__frames.length < 400) requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
  await owner.reload({ waitUntil: 'domcontentloaded' })
  await waitForCanvas(owner)
  await owner.waitForFunction(() => window.__frames?.length > 30, { timeout: 15000 })
  const frames = await owner.evaluate(() => window.__frames)
  assert.ok(
    frames.every((count) => count === 0),
    `every rendered frame is empty (saw ${Math.max(...frames)})`,
  )
  assert.equal((await status(owner)).pending, false, 'no close prompt')
  assert.ok(!/Local save failed/.test(await headerText(owner)))
})

// ---- collaboration -------------------------------------------------------------------------
let editor
let guest
await scenario(
  'live',
  'owner, signed-in editor and anonymous link guest edit live both ways and converge',
  async () => {
    await shareAsLinkEditor(owner, boardId, 'editor')
    // Sharing while open re-resolves access; the live room starts without a reload (B51).
    await owner.waitForFunction(() => ['solo', 'collab'].includes(window.__boardCoreV2?.roomMode), { timeout: 20000 })
    const editorUser = await signUpUser('editor')
    editor = await newPage(browser, 'editor', pageErrors)
    track('editor', editor)
    await signIn(editor, editorUser)
    await openBoard(editor, boardId)
    guest = await newPage(browser, 'guest', pageErrors)
    track('guest', guest)
    await openBoard(guest, boardId) // anonymous: no sign-in at all
    assert.equal(
      await guest.evaluate(() => window.__excalidrawAPI.getAppState().viewModeEnabled),
      false,
      'link guest can edit',
    )
    await waitForCollab(owner, 2)
    await waitForCollab(editor, 2)
    await waitForCollab(guest, 2)
    const base = (await liveIds(owner)).length
    await drawRectangle(owner, 400, 300)
    trace('live 1')
    await waitForLiveCount(editor, base + 1)
    trace('live 2')
    await waitForLiveCount(guest, base + 1)
    trace('live 3')
    await drawRectangle(guest, 700, 500)
    trace('live 4')
    await waitForLiveCount(owner, base + 2)
    trace('live 5')
    await waitForLiveCount(editor, base + 2)
    trace('live 6')
    await drawRectangle(editor, 900, 250)
    trace('live 7')
    await waitForLiveCount(owner, base + 3)
    trace('live 8')
    await waitForLiveCount(guest, base + 3)
    trace('live 9')
    const avatars = await owner.evaluate(() => window.__boardCoreV2?.peers ?? 0)
    assert.equal(avatars, 2, 'two collaborators listed for the owner, never itself (B33)')
    await screenshot(guest, out, '2-guest-live')
  },
)

await scenario(
  'guest20',
  'after 20 owner edits the guest live element set equals the owner set (old-core bug)',
  async () => {
    for (let i = 0; i < 20; i++) {
      if (i % 2 === 0) await drawRectangle(owner, 150 + (i % 10) * 90, 150 + Math.floor(i / 10) * 120, 60, 40)
      else
        await owner.evaluate((index) => {
          // Move the last element: an update rather than a create.
          const api = window.__excalidrawAPI
          const elements = api.getSceneElementsIncludingDeleted()
          const live = elements.filter((e) => !e.isDeleted)
          const target = live[live.length - 1]
          window.__setUserInteracted()
          api.updateScene({
            elements: elements.map((e) =>
              e.id === target.id
                ? {
                    ...e,
                    x: e.x + 5 + index,
                    version: e.version + 1,
                    versionNonce: crypto.getRandomValues(new Uint32Array(1))[0] % 2 ** 31,
                  }
                : e,
            ),
            captureUpdate: 'IMMEDIATELY',
          })
        }, i)
    }
    const ownerLive = (await stamps(owner)).filter((s) => s.endsWith(':l'))
    await guest.waitForFunction(
      (expected) => {
        const live = window.__excalidrawAPI
          .getSceneElementsIncludingDeleted()
          .filter((e) => !e.isDeleted)
          .map((e) => `${e.id}:${e.version}:l`)
          .sort()
        return JSON.stringify(live) === expected
      },
      { timeout: 20000 },
      JSON.stringify(ownerLive),
    )
    await waitForSynced(owner)
    const head = await readHead(owner, boardId)
    assert.deepEqual(head.live, await liveIds(guest), 'guest live view equals the persisted head without a reload')
    assert.deepEqual(await liveIds(editor), await liveIds(owner))
  },
)

await scenario(
  'gesture',
  'slow draw and drag gestures (longer than the save debounce) reach peers and the head in their final form',
  async () => {
    // Regression: Excalidraw mutates the drawn element in place. A save that ran mid-gesture
    // kept that object as the persisted base, so the final frame looked already saved and was
    // never saved or broadcast: peers kept the half-drawn shape. Fast gestures hide it.
    const slowDrag = async (page, from, to) => {
      await page.bringToFront()
      await page.mouse.move(from[0], from[1])
      await page.mouse.down()
      for (let step = 1; step <= 12; step++) {
        const t = step / 12
        await page.mouse.move(from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t)
        await sleep(120) // ~1.4 s in total: several save debounces elapse mid-gesture
      }
      await page.mouse.up()
    }
    const before = new Set(await liveIds(owner))
    await owner.bringToFront()
    await owner.mouse.click(700, 60)
    await owner.keyboard.press('Escape')
    await owner.keyboard.press('o')
    await slowDrag(owner, [300, 600], [520, 760])
    await owner.keyboard.press('Escape')
    const drawnId = (await liveIds(owner)).find((id) => !before.has(id))
    assert.ok(drawnId, 'ellipse drawn')
    // Drag-move it slowly too (selection tool; grab its outline at the left edge).
    await owner.keyboard.press('v')
    const grab = await owner.evaluate((id) => {
      const e = window.__excalidrawAPI.getSceneElements().find((x) => x.id === id)
      const { scrollX, scrollY, zoom } = window.__excalidrawAPI.getAppState()
      return [(e.x + scrollX) * zoom.value, (e.y + e.height / 2 + scrollY) * zoom.value]
    }, drawnId)
    await slowDrag(owner, grab, [grab[0] + 150, grab[1] - 60])
    await owner.keyboard.press('Escape')
    await waitConverged([owner, editor, guest])
    await waitForSynced(owner)
    const shape = (page) =>
      page.evaluate((id) => {
        const e = window.__excalidrawAPI.getSceneElements().find((x) => x.id === id)
        return e && [e.version, Math.round(e.x), Math.round(e.y), Math.round(e.width), Math.round(e.height)]
      }, drawnId)
    const ownerShape = await shape(owner)
    assert.deepEqual(await shape(guest), ownerShape, 'guest has the final shape and position')
    assert.deepEqual(await shape(editor), ownerShape, 'editor has the final shape and position')
    const headShape = await owner.evaluate(async ({ id, board }) => {
      const { boardCoreServices } = await import('/src/features/scenes/scene-reader-v2.ts')
      const { readHeadScene } = await import('/src/features/board-core/scene-reader-core.ts')
      const result = await readHeadScene(boardCoreServices().cloud, board)
      const e = result.scene.elements.find((x) => x.id === id)
      return e && [e.version, Math.round(e.x), Math.round(e.y), Math.round(e.width), Math.round(e.height)]
    }, { id: drawnId, board: boardId })
    assert.deepEqual(headShape, ownerShape, 'the persisted head has the final shape and position')
  },
)

await scenario('undo-remote', 'remote edits never enter local undo; undo of a deletion syncs (B36, B41)', async () => {
  await drawRectangle(owner, 1100, 650, 50, 40)
  trace('undo-remote 1')
  const ownerLast = await owner.evaluate(() => window.__excalidrawAPI.getSceneElements().at(-1).id)
  const countBefore = (await liveIds(owner)).length
  await waitForLiveCount(guest, countBefore)
  trace('undo-remote 2')
  await drawRectangle(guest, 1150, 120, 50, 40)
  await waitForLiveCount(owner, countBefore + 1)
  trace('undo-remote 3')
  const guestElement = await guest.evaluate(() => window.__excalidrawAPI.getSceneElements().at(-1).id)
  await owner.mouse.click(1300, 820)
  trace('undo-remote 4')
  // Excalidraw may first undo selection-only steps; undo until the owner's last element goes.
  for (let attempt = 0; attempt < 4 && (await liveIds(owner)).includes(ownerLast); attempt++) {
    const before = JSON.stringify(
      await owner.evaluate(() => [
        window.__excalidrawAPI.getAppState().selectedElementIds,
        window.__excalidrawAPI.getSceneElementsIncludingDeleted().map((e) => e.version),
      ]),
    )
    await clickHistoryButton(owner, 'Undo')
    await owner
      .waitForFunction(
        (sig) =>
          JSON.stringify([
            window.__excalidrawAPI.getAppState().selectedElementIds,
            window.__excalidrawAPI.getSceneElementsIncludingDeleted().map((e) => e.version),
          ]) !== sig,
        { timeout: 3000 },
        before,
      )
      .catch(() => {})
  }
  await waitForLiveCount(owner, countBefore)
  trace('undo-remote 5')
  const afterUndo = await liveIds(owner)
  assert.ok(afterUndo.includes(guestElement), "the collaborator's element is not undone by the owner (B41)")
  assert.ok(!afterUndo.includes(ownerLast), "the owner's own last edit was undone")
  await waitForLiveCount(guest, countBefore)
  trace('undo-remote 6')
  assert.ok(!(await liveIds(guest)).includes(ownerLast), 'the undo (a deletion) reached the guest')
  await clickHistoryButton(owner, 'Redo') // redo = resurrect
  await waitForLiveCount(owner, countBefore + 1)
  trace('undo-remote 7')
  await waitForLiveCount(guest, countBefore + 1)
  assert.ok((await liveIds(guest)).includes(ownerLast), 'redo (resurrection) reached the guest')
  await waitForSynced(owner)
  trace('undo-remote 8')
})

await scenario(
  'offline',
  'offline edit (CDP network offline) then reconnect merges and persists (B09, B60)',
  async () => {
    await waitForSynced(owner)
    await setOffline(owner, true)
    let offlineIds, onlineIds
    try {
      await owner.waitForFunction(() => navigator.onLine === false, { timeout: 10000 })
      offlineIds = await addElements(owner, [{ x: 50, y: 700, width: 70, height: 50, backgroundColor: '#ffc9c9' }])
      onlineIds = await addElements(editor, [{ x: 250, y: 720, width: 70, height: 50, backgroundColor: '#b2f2bb' }])
      await waitForSynced(editor)
      assert.equal((await status(owner)).pending, true, 'offline edit is pending locally (close warning armed)')
    } finally {
      // Always reconnect: a failure here must not leave the shared owner page offline for every
      // later scenario (seen on dev 2026-11-28: 15 cascading failures).
      await setOffline(owner, false)
    }
    await waitForSynced(owner, 40000)
    const head = await readHead(owner, boardId)
    assert.ok(head.live.includes(offlineIds[0]) && head.live.includes(onlineIds[0]), 'both edits are in the head')
    await editor.waitForFunction(
      (id) => window.__excalidrawAPI.getSceneElements().some((e) => e.id === id),
      { timeout: 20000 },
      offlineIds[0],
    )
    await owner.waitForFunction(
      (id) => window.__excalidrawAPI.getSceneElements().some((e) => e.id === id),
      { timeout: 20000 },
      onlineIds[0],
    )
  },
)

await scenario('history', 'history list/preview/restore while a collaborator edits concurrently', async () => {
  await waitForSynced(owner)
  trace('history 1')
  // Delta saves: edits move no head, so versions come from compactions. An old (empty) delta makes
  // the trigger compact now instead of after 64 deltas or 5 minutes.
  if (deltaSaves) {
    const versions = await owner.evaluate(
      async () => (await window.__boardCoreV2.session.history.list({ limit: 50 })).items.length,
    )
    if (!versions)
      await adminPutDeltas(boardId, [{ id: `srv-history-${Date.now()}`, elements: [], createdAtMs: Date.now() - 6 * 60_000 }])
  }
  // Versions are written by the checkpoint trigger, which can lag (functions emulator stalls of
  // ~45 s were seen; real Firebase ~1-2 s): wait for the first one instead of reading once.
  await owner
    .waitForFunction(
      async () => (await window.__boardCoreV2.session.history.list({ limit: 50 })).items.length > 0,
      { timeout: 90_000, polling: 1000 },
    )
    .catch(() => {})
  const target = await owner.evaluate(async () => {
    const page = await window.__boardCoreV2.session.history.list({ limit: 50 })
    return page.items.at(-1) ?? null
  })
  assert.ok(target, 'at least one cloud version exists')
  await openHistory(owner)
  trace('history 2')
  await owner.waitForSelector(`[data-version-id="${target.id}"]`, { timeout: 20000 })
  const headBefore = await readHead(owner, boardId)
  await owner.click(`[data-version-id="${target.id}"]`)
  trace('history 3')
  await owner.waitForSelector('[data-testid="history-preview-canvas"]', { timeout: 20000 })
  assert.equal((await readHead(owner, boardId)).revision, headBefore.revision, 'preview writes nothing (B26)')
  const versionScene = await owner.evaluate((id) => window.__boardCoreV2.session.history.load(id), target.id)
  const versionLive = versionScene.elements.filter((e) => !e.isDeleted).map((e) => e.id)
  // Restore is an LWW edit computed from what the restorer has seen; start from a converged board
  // so the expected result is deterministic.
  await waitConverged([owner, editor, guest])
  // A collaborator edits concurrently: the edit is made before the restore lands but has not
  // reached the owner (guest offline), so the restore cannot know it; it must survive the merge.
  await setOffline(guest, true)
  await guest.waitForFunction(() => navigator.onLine === false, { timeout: 10000 })
  await guest.evaluate(async () => {
    const api = window.__excalidrawAPI
    window.__setUserInteracted()
    const { prepareInitialElements } = await import('/src/features/editor/initial-elements.ts')
    const [element] = prepareInitialElements([
      { id: 'concurrent-guest', type: 'ellipse', x: 600, y: 80, width: 60, height: 60 },
    ])
    api.updateScene({ elements: [...api.getSceneElementsIncludingDeleted(), element], captureUpdate: 'IMMEDIATELY' })
  })
  const elStamps = () =>
    JSON.stringify(
      window.__excalidrawAPI
        .getSceneElementsIncludingDeleted()
        .filter((e) => e.id.startsWith('el-'))
        .map((e) => `${e.id}:${e.version}:${e.isDeleted ? 'D' : 'L'}`),
    )
  trace(
    `before restore owner ${await owner.evaluate(elStamps)} editor ${await editor.evaluate(elStamps)} guest ${await guest.evaluate(elStamps)}`,
  )
  await owner.click('[data-testid="history-restore"]')
  trace('history 4')
  await owner.waitForSelector('[data-testid="board-history-dialog"]', { hidden: true, timeout: 30000 })
  trace('history 5')
  await waitForSynced(owner, 30000)
  await setOffline(guest, false)
  await waitForSynced(guest, 40000)
  trace('history 6')
  const expected = JSON.stringify([...new Set([...versionLive, 'concurrent-guest'])].sort(byCodeUnit))
  const liveOf = () =>
    JSON.stringify(
      window.__excalidrawAPI
        .getSceneElements()
        .filter((e) => !e.isDeleted)
        .map((e) => e.id)
        .sort(),
    )
  trace(
    `after owner ${await owner.evaluate(elStamps)} editor ${await editor.evaluate(elStamps)} guest ${await guest.evaluate(elStamps)}`,
  )
  trace(
    `history expected ${expected} owner ${await owner.evaluate(liveOf)} guest ${await guest.evaluate(liveOf)} version ${JSON.stringify(target)}`,
  )
  await owner.waitForFunction(`(${liveOf})() === ${JSON.stringify(expected)}`, { timeout: 20000 })
  trace('history 7')
  await guest.waitForFunction(`(${liveOf})() === ${JSON.stringify(expected)}`, { timeout: 20000 })
  const head = await readHead(owner, boardId)
  assert.equal(JSON.stringify(head.live), expected, 'restored version + the concurrent edit are persisted')
  assert.ok(head.revision > headBefore.revision)
  // Ctrl+Z cannot undo a restore (undo was cleared).
  await owner.mouse.click(1300, 820)
  trace('history 8')
  await clickHistoryButton(owner, 'Undo')
  await sleep(500)
  trace('history 9')
  assert.equal(JSON.stringify(await liveIds(owner)), expected, 'undo stack was cleared by the restore')
})

await scenario('image', 'image upload persists, shows after reload and in a history preview (B30, B50)', async () => {
  const fileId = await owner.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 32
    canvas.height = 32
    const context = canvas.getContext('2d')
    context.fillStyle = '#e8590c'
    context.fillRect(0, 0, 32, 32)
    const dataURL = canvas.toDataURL('image/png')
    const id = `img${Date.now()}`
    window.__excalidrawAPI.addFiles([{ id, mimeType: 'image/png', dataURL, created: Date.now() }])
    return id
  })
  const [imageId] = await addElements(owner, [{ type: 'image', fileId, x: 1000, y: 400, width: 64, height: 64 }])
  await waitForSynced(owner)
  const head = await readHead(owner, boardId)
  assert.ok(head.files.includes(fileId) && head.hydrated >= 1, 'image bytes are in Storage and referenced by the head')
  await owner.reload({ waitUntil: 'domcontentloaded' })
  await waitForCanvas(owner)
  await owner.waitForFunction(
    (id) => Boolean(window.__excalidrawAPI.getFiles()[id]?.dataURL?.startsWith('data:image/png')),
    { timeout: 20000 },
    fileId,
  )
  // A named checkpoint lists the current content (with the image) as a version.
  await owner.evaluate(() => window.__boardCoreV2.session.history.checkpoint('With image'))
  await owner.waitForFunction(
    async () =>
      (await window.__boardCoreV2.session.history.list({ limit: 50 })).items.some((v) => v.label === 'With image'),
    { timeout: 20000, polling: 500 },
  )
  const named = await owner.evaluate(async () =>
    (await window.__boardCoreV2.session.history.list({ limit: 50 })).items.find((v) => v.label === 'With image'),
  )
  const preview = await owner.evaluate((id) => window.__boardCoreV2.session.history.load(id), named.id)
  assert.ok(preview.elements.some((e) => e.id === imageId))
  assert.ok(preview.files[fileId]?.dataURL?.startsWith('data:image/png'), 'history preview hydrates the image')
  await openHistory(owner)
  await owner.waitForSelector(`[data-version-id="${named.id}"]`, { timeout: 20000 })
  await owner.click(`[data-version-id="${named.id}"]`)
  await owner.waitForSelector('[data-testid="history-preview-canvas"] canvas', { timeout: 20000 })
  await screenshot(owner, out, '3-history-image')
  await owner.keyboard.press('Escape')
})

await scenario('rename', 'a non-owner editor renames the shared board like in v1 (metadata + share policy)', async () => {
  if (!editor.url().includes(`/boards/${boardId}`)) await openBoard(editor, boardId)
  await editor.bringToFront()
  const name = `Renamed by editor ${Date.now() % 100000}`
  step("rename: edit name")
  await editor.click('button.breadcrumb-edit-btn')
  await editor.waitForSelector('input.breadcrumb-name-input')
  // The input is focused on the next tick; keys typed before that would reach the canvas.
  await editor.waitForFunction(() => document.activeElement?.classList.contains('breadcrumb-name-input'))
  await editor.evaluate(() => document.querySelector('input.breadcrumb-name-input').select())
  await editor.keyboard.type(name)
  await editor.keyboard.press('Enter')
  await waitForAdminDoc(`boardShares/${boardId}`, (doc) => doc?.fields?.boardName?.stringValue === name, 20000)
  await waitForAdminDoc(
    `users/${ownerUser.uid}/projects/${projectId}/boards/${boardId}`,
    (doc) => doc?.fields?.name?.stringValue === name,
    20000,
  )
  // A refused rename reverts the header; this one stays, also after a reload.
  await sleep(800)
  assert.equal(await editor.$eval('.breadcrumb-current', (node) => node.textContent), name)
  step("rename: reload")
  await editor.reload({ waitUntil: 'domcontentloaded' })
  await waitForCanvas(editor)
  await editor.waitForFunction(
    (expected) => document.querySelector('.breadcrumb-current')?.textContent === expected,
    { timeout: 20000 },
    name,
  )
})

await guest?.browserContext().close()
untrack('guest')

// ---- readers -------------------------------------------------------------------------------
await scenario('thumb', 'workspace thumbnail renders a v2 board', async () => {
  await owner.goto(base, { waitUntil: 'domcontentloaded' })
  await owner.waitForSelector(`.board-card[data-board-id="${boardId}"] .board-preview-canvas[data-thumbnail]`, { timeout: 30000 })
  await screenshot(owner, out, '4-thumbnail')
})

await scenario('export', 'bulk export reads the v2 head', async () => {
  const exported = await owner.evaluate(async () => {
    const { exportBoards } = await import('/src/features/workspace/export-boards.ts')
    const result = await exportBoards({ formats: ['excalidraw'] })
    const names = result.fileNames ?? Object.keys(result.files ?? {})
    return { names, count: names.length }
  })
  assert.ok(exported.count >= 1, `export produced files (${exported.names.slice(0, 3).join(', ')})`)
})

await scenario('present', 'Present-role page renders slides of a v2 board and updates live', async () => {
  if (!owner.url().includes(`/boards/${boardId}`)) await openBoard(owner, boardId)
  const [slideId] = await addElements(owner, [
    { type: 'frame', slide: true, x: -600, y: -400, width: 400, height: 300 },
  ])
  await addElements(owner, [{ x: -560, y: -360, width: 120, height: 80, backgroundColor: '#a5d8ff', frameId: slideId }])
  await waitForSynced(owner)
  await shareAsLinkEditor(owner, boardId, 'presentation')
  const audience = await newPage(browser, 'audience', pageErrors)
  track('audience', audience)
  await audience.goto(`${base}/boards/${boardId}`, { waitUntil: 'domcontentloaded' })
  await audience.waitForSelector('.shared-slideshow-start:not([disabled])', { timeout: 40000 })
  await audience.click('.shared-slideshow-start')
  await audience.waitForSelector('img[alt="Slide 1"]', { timeout: 20000 })
  const before = await audience.$eval('img[alt="Slide 1"]', (img) => img.src)
  await addElements(owner, [{ x: -400, y: -250, width: 100, height: 80, backgroundColor: '#ffec99', frameId: slideId }])
  await waitForSynced(owner)
  await audience.waitForFunction(
    (src) => document.querySelector('img[alt="Slide 1"]')?.src !== src,
    { timeout: 30000 },
    before,
  )
  await screenshot(audience, out, '5-presentation')
  await audience.browserContext().close()
  untrack('audience')
})

await scenario('copy', 'Make a copy writes the first head of a new board', async () => {
  const copied = await owner.evaluate(async (id) => {
    const { workspaceApi } = await import('/src/features/workspace/workspace-api.ts')
    const { sceneReader } = await import('/src/features/scenes/scene-reader.ts')
    const source = await sceneReader.load(id)
    const firebase = await import('/src/lib/firebase.ts')
    // Idempotent; also covers a Vite HMR module copy that the app never activated.
    await workspaceApi.activateCloudWorkspace(firebase.getFirebaseAuth().currentUser.uid)
    const { projects } = await workspaceApi.listWorkspace()
    const project = projects.find((entry) => entry.role === 'owner') ?? projects[0]
    const board = await workspaceApi.createBoard(project.id, 'Copy of V2')
    await workspaceApi.ensureBoardInCloud(board.id)
    await sceneReader.seedNewBoard(board.id, source.scene, { ownerId: project.ownerId, projectId: project.id })
    return board.id
  }, boardId)
  const head = await readHead(owner, copied)
  assert.ok(head && head.live.length > 0, 'copy has a head with content')
  await openBoard(owner, copied)
  await waitForLiveCount(owner, head.live.length)
})

await scenario('spectator', 'beyond the live editor cap a session only watches (banner), and edits once a slot frees', async () => {
  // The cap is 10 (v1); DEV/emulator builds read a lower cap from localStorage so 3 tabs suffice.
  const CAP_KEY = 'board-core:max-live-editors'
  const setCap = (page) => page.evaluate((key) => localStorage.setItem(key, '2'), CAP_KEY)
  const pages = []
  try {
    await owner.goto(base, { waitUntil: 'domcontentloaded' })
    await owner.waitForFunction(
      async () => Boolean((await import('/src/lib/firebase.ts')).getFirebaseAuth()?.currentUser),
      { timeout: 20000 },
    )
    await setCap(owner)
    const { boardId: capBoard } = await createBoard(owner, 'Spectator board')
    await openBoard(owner, capBoard)
    await shareAsLinkEditor(owner, capBoard, 'editor')
    await owner.waitForFunction(() => window.__boardCoreV2?.roomMode === 'solo', { timeout: 20000 })
    step("spectator: second joins")
    const second = await newPage(browser, 'cap-second', pageErrors)
    pages.push(second)
    track('cap-second', second)
    await signIn(second, await signUpUser('cap-second'))
    await setCap(second)
    await openBoard(second, capBoard)
    await waitForCollab(owner, 1)
    await waitForCollab(second, 1)
    step("spectator: third joins")
    const third = await newPage(browser, 'cap-third', pageErrors)
    pages.push(third)
    track('cap-third', third)
    // Anonymous link editor, joins last. Set the cap on the board page itself and reload: leaving
    // the workspace page right after its first Firestore start can strand the next page's client.
    await third.goto(`${base}/boards/${capBoard}`, { waitUntil: 'domcontentloaded' })
    await setCap(third)
    await third.reload({ waitUntil: 'domcontentloaded' })
    await waitForCanvas(third)
    await third.waitForFunction(() => window.__boardCoreV2?.spectator === true, { timeout: 30000 })
    await third.waitForSelector('.spectator-mode-banner', { timeout: 10000 })
    assert.equal(await third.evaluate(() => window.__excalidrawAPI.getAppState().viewModeEnabled), true)
    assert.equal(await owner.evaluate(() => window.__boardCoreV2.spectator), false)
    assert.equal(await second.evaluate(() => window.__boardCoreV2.spectator), false)
    // Spectators publish no presence: the owner lists only the second session.
    await sleep(1500)
    assert.equal(await owner.evaluate(() => window.__boardCoreV2.peers), 1, 'the spectator has no avatar')
    // It still watches live edits.
    await drawRectangle(owner, 400, 300)
    await waitForLiveCount(third, 1)
    step("spectator: slot frees")
    // A slot frees up: the spectator becomes an editor.
    await second.browserContext().close()
    untrack('cap-second')
    await third.waitForFunction(() => window.__boardCoreV2?.spectator === false, { timeout: 30000 })
    await third.waitForFunction(() => !document.querySelector('.spectator-mode-banner'), { timeout: 10000 })
    await third.waitForFunction(() => window.__excalidrawAPI.getAppState().viewModeEnabled === false, { timeout: 10000 })
    await drawRectangle(third, 700, 500)
    await waitForLiveCount(owner, 2, 30000)
    await waitForSynced(owner)
    // The author persists its own edit; the owner's "synced" covers only the owner's edits. The
    // save loop paces saves (cloud-scene-store.ts), so wait for the author too.
    await waitForSynced(third, 30000)
    assert.equal((await readHead(owner, capBoard)).live.length, 2)
  } catch (error) {
    for (const page of pages)
      console.log(
        '  diag cap',
        JSON.stringify(
          await page
            .evaluate(() => ({
              url: location.pathname,
              api: Boolean(window.__excalidrawAPI),
              loading: window.__excalidrawAPI?.getAppState().isLoading,
              status: window.__boardCoreV2?.status,
              spectator: window.__boardCoreV2?.spectator,
              mode: window.__boardCoreV2?.roomMode,
              text: document.body.innerText.slice(0, 200),
            }))
            .catch((e) => String(e)),
        ),
      )
    throw error
  } finally {
    await owner.evaluate((key) => localStorage.removeItem(key), CAP_KEY).catch(() => {})
    for (const page of pages) await page.browserContext().close().catch(() => {})
    untrack('cap-second')
    untrack('cap-third')
  }
})

// ---- migration -----------------------------------------------------------------------------
/**
 * A board in the user's workspace (metadata synced to the cloud) whose content exists only in the
 * legacy store: the shape a board created by the v1 core has before its first v2 open.
 */
async function legacyBoard(label, elements, { legacyHead = false } = {}) {
  const user = await signUpUser(label)
  const page = await newPage(browser, `seed-${label}`, pageErrors)
  try {
    await signIn(page, user)
    const created = await createBoard(page, `${label} board`)
    await waitForAdminDoc(`users/${user.uid}/projects/${created.projectId}/boards/${created.boardId}`, Boolean, 30000)
    await seedLegacyBoard({ ownerId: user.uid, ...created, elements, legacyHead })
    assert.equal(await adminDoc(`sceneHeads/${created.boardId}`), null, 'no v2 head before the first open')
    return { user, page, ...created }
  } catch (error) {
    await page.browserContext().close()
    throw error
  }
}

await scenario('legacy', 'a legacy board migrates on first open (owner and viewer) and round-trips', async () => {
  const seeded = [rectangle('legacy-a', 100, 100), rectangle('legacy-b', 400, 250, { index: 'a1' })]
  const { user, page: v2, boardId: legacyId } = await legacyBoard('legacy', seeded)
  track('legacy-owner', v2)
  try {
    step('legacy: owner opens (migrate)')
    await openBoard(v2, legacyId)
    await waitForLiveCount(v2, 2)
    assert.deepEqual(await liveIds(v2), ['legacy-a', 'legacy-b'], 'migrated scene equals the legacy scene')
    const migrated = await readHead(v2, legacyId)
    assert.equal(migrated.reason, 'migrate')
    assert.equal(migrated.ownerId, user.uid, 'migrated head bound to the real owner')
    await drawRectangle(v2, 900, 250)
    await waitForLiveCount(v2, 3)
    await waitForSynced(v2)
    await v2.reload({ waitUntil: 'domcontentloaded' })
    await waitForCanvas(v2)
    await waitForLiveCount(v2, 3)
    const after = await readHead(v2, legacyId)
    assert.equal(after.live.length, 3)
    // Delta saves: the edit is a delta on the migrated base (readHead folds it in).
    if (deltaSaves) assert.equal(after.revision, migrated.revision)
    else assert.ok(after.revision > migrated.revision)
  } finally {
    await v2.browserContext().close()
    untrack('legacy-owner')
  }

  // A viewer who opens a never-migrated board first migrates it (read access is enough).
  const shared = await legacyBoard('legacy-shared', [rectangle('legacy-viewed', 200, 200)])
  const viewer = await newPage(browser, 'legacy-viewer', pageErrors)
  track('legacy-viewer', viewer)
  try {
    step('legacy: share as viewer')
    await shareAsLinkEditor(shared.page, shared.boardId, 'viewer')
    await signIn(viewer, await signUpUser('legacy-viewer'))
    step('legacy: viewer opens (migrate)')
    await openBoard(viewer, shared.boardId)
    await waitForLiveCount(viewer, 1)
    assert.deepEqual(await liveIds(viewer), ['legacy-viewed'])
    assert.equal((await readHead(viewer, shared.boardId)).reason, 'migrate', 'the viewer migrated the board')
    assert.ok(/View only/i.test(await headerText(viewer)), 'the viewer stays read-only')
  } finally {
    await shared.page.browserContext().close()
    await viewer.browserContext().close()
    untrack('legacy-viewer')
  }
})

await scenario(
  'exportlegacy',
  'bulk export migrates a never-opened legacy board and exports a never-opened empty board as an empty scene',
  async () => {
    const seeded = [rectangle('export-a', 100, 100), rectangle('export-b', 400, 250, { index: 'a1' })]
    const { page, boardId: legacyId, projectId } = await legacyBoard('export-legacy', seeded)
    track('export-legacy', page)
    try {
      step('exportlegacy: second board, never opened')
      const emptyId = await page.evaluate(async (projectId) => {
        const { workspaceApi } = await import('/src/features/workspace/workspace-api.ts')
        return (await workspaceApi.createBoard(projectId, 'never opened')).id
      }, projectId)
      step('exportlegacy: export')
      const result = await page.evaluate(async (projectId) => {
        const { exportBoards } = await import('/src/features/workspace/export-boards.ts')
        const exported = await exportBoards({ projectId, formats: ['excalidraw'] })
        const live = (bytes) =>
          JSON.parse(new TextDecoder().decode(bytes))
            .elements.filter((element) => !element.isDeleted)
            .map((element) => element.id)
            .sort()
        return {
          failures: exported.failures,
          files: Object.entries(exported.files).map(([path, bytes]) => [path, live(bytes)]),
        }
      }, projectId)
      const liveOf = (id) => result.files.find(([path]) => path.includes(id))?.[1]
      assert.deepEqual(result.failures, [], 'no board fails ("Board has no readable scene")')
      assert.deepEqual(liveOf(legacyId), ['export-a', 'export-b'], 'the legacy content is exported')
      assert.deepEqual(liveOf(emptyId), [], 'a board without content exports an empty scene')
      assert.equal((await readHead(page, legacyId))?.reason, 'migrate', 'the export migrated the legacy board')
    } finally {
      await page.browserContext().close()
      untrack('export-legacy')
    }
  },
)

const noteValue = (page) => page.$eval('#slide-notes-input', (node) => node.value)

await scenario(
  'notes',
  'speaker notes on a migrated board save, survive reload, reach a collaborator; history previews show version notes',
  async () => {
    const seeded = await legacyBoard('notes', [rectangle('notes-rect', 400, 300)], { legacyHead: true })
    await seeded.page.browserContext().close()
    const { user, boardId: notesBoard } = seeded
    const page = await newPage(browser, 'notes-owner', pageErrors)
    track('notes-owner', page)
    const collab = await newPage(browser, 'notes-editor', pageErrors)
    track('notes-editor', collab)
    try {
      step("notes: open (migrate)")
      await signIn(page, user)
      await openBoard(page, notesBoard)
      assert.equal((await readHead(page, notesBoard)).reason, 'migrate', 'board migrated on first open')
      assert.ok(await adminDoc(`boardScenes/${notesBoard}`), 'the board keeps its legacy head')
      const [slideId] = await addElements(page, [{ type: 'frame', slide: true, x: -600, y: -400, width: 400, height: 300 }])
      await waitForSynced(page)
      step("notes: write first note")
      await openSlideNotes(page)
      await writeSlideNote(page, 'First talking point')
      const stored = await adminDoc(`slideNotes/${notesBoard}/notes/${slideId}`)
      assert.equal(stored?.fields?.text?.stringValue, 'First talking point', 'the note reached the cloud')
      assert.equal(stored?.fields?.v2?.booleanValue, true)

      step("notes: reload")
      await page.reload({ waitUntil: 'domcontentloaded' })
      await waitForCanvas(page)
      await openSlideNotes(page)
      await page.waitForFunction(
        () => document.querySelector('#slide-notes-input')?.value === 'First talking point',
        { timeout: 20000 },
      )

      step("notes: collaborator")
      await shareAsLinkEditor(page, notesBoard, 'editor')
      await signIn(collab, await signUpUser('notes-editor'))
      await openBoard(collab, notesBoard)
      await openSlideNotes(collab)
      await collab.waitForFunction(
        () => document.querySelector('#slide-notes-input')?.value === 'First talking point',
        { timeout: 20000 },
      )

      // History: a named version keeps the notes of its time; the note changes afterwards.
      step("notes: named version")
      await page.evaluate(() => window.__boardCoreV2.session.history.checkpoint('With notes'))
      await page.waitForFunction(
        async () =>
          (await window.__boardCoreV2.session.history.list({ limit: 50 })).items.some((v) => v.label === 'With notes'),
        { timeout: 30000, polling: 500 },
      )
      const named = await page.evaluate(async () =>
        (await window.__boardCoreV2.session.history.list({ limit: 50 })).items.find((v) => v.label === 'With notes'),
      )
      await openSlideNotes(page)
      step("notes: change note")
      await writeSlideNote(page, 'Changed later')
      await collab.reload({ waitUntil: 'domcontentloaded' })
      await waitForCanvas(collab)
      await openSlideNotes(collab)
      await collab.waitForFunction(() => document.querySelector('#slide-notes-input')?.value === 'Changed later', {
        timeout: 20000,
      })
      assert.equal(await noteValue(page), 'Changed later')

      step("notes: history previews")
      await page.keyboard.press('Escape')
      await openHistory(page)
      await page.waitForSelector(`[data-version-id="${named.id}"]`, { timeout: 20000 })
      await page.click(`[data-version-id="${named.id}"]`)
      await page.waitForFunction(
        () => /First talking point/.test(document.querySelector('[data-testid="history-preview-notes"]')?.textContent ?? ''),
        { timeout: 20000 },
      )
      await screenshot(page, out, '7-history-notes')
      await page.click('[data-version-id="current"]')
      await page.waitForFunction(
        () => /Changed later/.test(document.querySelector('[data-testid="history-preview-notes"]')?.textContent ?? ''),
        { timeout: 20000 },
      )
      step("notes: restore")
      // Restoring the version restores its notes too (v1 parity), for everyone.
      await page.click(`[data-version-id="${named.id}"]`)
      await page.waitForFunction(() => !document.querySelector('[data-testid="history-restore"]')?.disabled, {
        timeout: 20000,
      })
      await page.click('[data-testid="history-restore"]')
      await page.waitForSelector('[data-testid="board-history-dialog"]', { hidden: true, timeout: 30000 })
      await waitForAdminDoc(
        `slideNotes/${notesBoard}/notes/${slideId}`,
        (doc) => doc?.fields?.text?.stringValue === 'First talking point',
        30000,
      )
      await openSlideNotes(page)
      await page.waitForFunction(
        () => document.querySelector('#slide-notes-input')?.value === 'First talking point',
        { timeout: 20000 },
      )
      await collab.reload({ waitUntil: 'domcontentloaded' })
      await waitForCanvas(collab)
      await openSlideNotes(collab)
      await collab.waitForFunction(
        () => document.querySelector('#slide-notes-input')?.value === 'First talking point',
        { timeout: 20000 },
      )
    } finally {
      await page.browserContext().close()
      await collab.browserContext().close()
      untrack('notes-owner')
      untrack('notes-editor')
    }
  },
)

await scenario('v1draft', 'unsynced v1 local drafts (owned and shared) are imported once on the first open', async () => {
  const seeded = await legacyBoard('draft', [rectangle('draft-rect', 400, 300)])
  await seeded.page.browserContext().close()
  const { user, boardId: draftBoard, projectId: draftProject } = seeded
  const page = await newPage(browser, 'draft-owner', pageErrors)
  track('draft-owner', page)
  const other = await newPage(browser, 'draft-editor', pageErrors)
  track('draft-editor', other)
  // There is no v1 client any more: v1's IndexedDB stores (same origin in production) are written
  // here directly, in the shape v1 left them.
  const element = async (page, id, x) =>
    page.evaluate(
      async ({ id, x }) => {
        const { prepareInitialElements } = await import('/src/features/editor/initial-elements.ts')
        return prepareInitialElements([{ id, type: 'rectangle', x, y: 100, width: 80, height: 60, version: 1, versionNonce: 7 }])[0]
      },
      { id, x },
    )
  try {
    await signIn(page, user)
    step("draft: seed owned v1 draft")
    const ownedDraft = await element(page, 'v1-offline-owned', 900)
    await page.evaluate(
      async ({ boardId, projectId, draft }) => {
        const { workspaceApi } = await import('/src/features/workspace/workspace-api.ts')
        const firebase = await import('/src/lib/firebase.ts')
        await workspaceApi.activateCloudWorkspace(firebase.getFirebaseAuth().currentUser.uid)
        const source = await (await fetch('/src/features/editor/persistence/v2/legacy-draft.ts')).text()
        const storageUrl = source.match(/from\s*"([^"]*storage[^"]*)"/)[1]
        const { boardHistoryStore } = await import(storageUrl)
        const now = new Date().toISOString()
        // v1's local history of a synced board, then an edit made offline that never synced.
        await boardHistoryStore.initialize({
          id: boardId,
          projectId,
          name: 'draft board',
          active: true,
          createdAt: now,
          updatedAt: now,
          syncStatus: 'synced',
          cloudRevisionId: 'v1-synced-revision',
          revision: 1,
          baseRevision: 1,
          syncAttempts: 0,
          nextSyncAt: null,
          lastSyncError: null,
          formatVersion: 1,
          scene: { elements: [], appState: {}, files: {} },
        })
        const committed = await boardHistoryStore.getCommittedContent(boardId)
        await boardHistoryStore.save(
          { ...committed.document, scene: { elements: [draft], appState: {}, files: {} } },
          { changedFields: { scene: true } },
        )
      },
      { boardId: draftBoard, projectId: draftProject, draft: ownedDraft },
    )
    step("draft: owner opens")
    await openBoard(page, draftBoard)
    await waitForLiveCount(page, 2, 30000)
    await waitForSynced(page)
    assert.ok((await readHead(page, draftBoard)).live.includes('v1-offline-owned'), 'owned v1 draft saved through v2')

    step("draft: shared draft")
    // Shared board: a collaborator's unsynced v1 draft (v1's `agentic-whiteboard:shared-drafts`).
    await shareAsLinkEditor(page, draftBoard, 'editor')
    const otherUser = await signUpUser('draft-editor')
    await signIn(other, otherUser)
    const sharedDraft = await element(other, 'v1-offline-shared', 1100)
    await other.evaluate(
      async ({ boardId, uid, draft }) => {
        const db = await new Promise((resolve, reject) => {
          const open = indexedDB.open('agentic-whiteboard:shared-drafts', 1)
          open.onupgradeneeded = () => open.result.createObjectStore('drafts', { keyPath: 'key' })
          open.onsuccess = () => resolve(open.result)
          open.onerror = () => reject(open.error)
        })
        await new Promise((resolve, reject) => {
          const transaction = db.transaction('drafts', 'readwrite')
          transaction.objectStore('drafts').put({
            key: `${uid}:${boardId}`,
            revision: crypto.randomUUID(),
            scene: { elements: [draft], appState: {}, files: {} },
          })
          transaction.oncomplete = () => resolve()
          transaction.onerror = () => reject(transaction.error)
        })
        db.close()
      },
      { boardId: draftBoard, uid: otherUser.uid, draft: sharedDraft },
    )
    await openBoard(other, draftBoard)
    await waitForLiveCount(other, 3, 30000)
    await waitForSynced(other)
    await waitForLiveCount(page, 3, 30000)
    assert.ok((await readHead(other, draftBoard)).live.includes('v1-offline-shared'), 'shared v1 draft saved through v2')

    step("draft: imported once")
    // Imported once: a later deletion is not undone by the (still stored) v1 drafts on reload.
    await page.evaluate(() => {
      const api = window.__excalidrawAPI
      window.__setUserInteracted()
      api.updateScene({
        elements: api
          .getSceneElementsIncludingDeleted()
          .map((e) => (e.id === 'v1-offline-owned' ? { ...e, isDeleted: true, version: e.version + 1 } : e)),
        captureUpdate: 'IMMEDIATELY',
      })
    })
    await waitForLiveCount(page, 2)
    await waitForSynced(page)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await waitForCanvas(page)
    await waitForSynced(page)
    await sleep(1000)
    assert.ok(!(await liveIds(page)).includes('v1-offline-owned'), 'the v1 draft is not imported a second time')
  } finally {
    await page.browserContext().close()
    await other.browserContext().close()
    untrack('draft-owner')
    untrack('draft-editor')
  }
})

await scenario('projectboard', 'createProjectBoard writes no legacy head; the board opens and round-trips edits', async () => {
  const user = await signUpUser('project-board')
  const page = await newPage(browser, 'project-owner', pageErrors)
  track('project-owner', page)
  try {
    await signIn(page, user)
    step("project: create via callable")
    const created = await page.evaluate(async () => {
      const { workspaceApi } = await import('/src/features/workspace/workspace-api.ts')
      const { projectService } = await import('/src/features/sharing/project-service.ts')
      const firebase = await import('/src/lib/firebase.ts')
      await workspaceApi.activateCloudWorkspace(firebase.getFirebaseAuth().currentUser.uid)
      const project = await workspaceApi.createProject('Shared project')
      await workspaceApi.flushCloud()
      await projectService.manage(project.id, 'share', {
        policy: { generalAccess: 'restricted', generalRole: 'viewer', invitedEmails: [], collaborators: {} },
        expectedRevision: 0,
      })
      const board = await projectService.createBoard(project.id, 'Project board')
      return { boardId: board.id, projectId: project.id }
    })
    assert.equal(await adminDoc(`boardScenes/${created.boardId}`), null, 'no legacy boardScenes document')
    assert.ok(await adminDoc(`boardShares/${created.boardId}`), 'the board is published to the project')
    step("project: open + draw")
    await openBoard(page, created.boardId)
    const first = await readHead(page, created.boardId)
    assert.ok(first, 'the first open writes the first head')
    assert.equal(first.ownerId, user.uid)
    assert.equal(first.projectId, created.projectId)
    await drawRectangle(page, 400, 300)
    await waitForLiveCount(page, 1)
    await waitForSynced(page)
    step("project: reload")
    await page.reload({ waitUntil: 'domcontentloaded' })
    await waitForCanvas(page)
    await waitForLiveCount(page, 1, 30000)
    assert.equal((await readHead(page, created.boardId)).live.length, 1)
    assert.equal(await adminDoc(`boardScenes/${created.boardId}`), null, 'still no legacy boardScenes document')
  } finally {
    await page.browserContext().close()
    untrack('project-owner')
  }
})

// ---- editor and workspace UI (track G, 2026-11-28) -------------------------------------------
await scenario('capbanner', 'the spectator banner shows the real live editor cap, not a fixed 10/10', async () => {
  const CAP_KEY = 'board-core:max-live-editors'
  const pages = []
  try {
    const first = await newPage(browser, 'capbanner-owner', pageErrors)
    pages.push(first)
    track('capbanner-owner', first)
    await signIn(first, await signUpUser('capbanner-owner'))
    await first.evaluate((key) => localStorage.setItem(key, '1'), CAP_KEY)
    const { boardId: capBoard } = await createBoard(first, 'Cap banner board')
    await openBoard(first, capBoard)
    await shareAsLinkEditor(first, capBoard, 'editor')
    await first.waitForFunction(() => window.__boardCoreV2?.roomMode === 'solo', { timeout: 20000 })
    step('capbanner: second joins beyond a cap of 1')
    const second = await newPage(browser, 'capbanner-second', pageErrors)
    pages.push(second)
    track('capbanner-second', second)
    await second.goto(`${base}/boards/${capBoard}`, { waitUntil: 'domcontentloaded' })
    await second.evaluate((key) => localStorage.setItem(key, '1'), CAP_KEY)
    await second.reload({ waitUntil: 'domcontentloaded' })
    await waitForCanvas(second)
    await second.waitForFunction(() => window.__boardCoreV2?.spectator === true, { timeout: 30000 })
    await second.waitForSelector('.spectator-mode-banner', { timeout: 10000 })
    const text = await second.$eval('.spectator-mode-banner', (node) => node.textContent)
    assert.match(text, /editor capacity: 1\/1/, `banner text: ${text}`)
    await screenshot(second, out, 'g-capbanner')
  } finally {
    for (const page of pages) await page.browserContext().close()
    untrack('capbanner-owner')
    untrack('capbanner-second')
  }
})

await scenario('slidelabels', 'workspace thumbnails and history previews label slides "Slide N", not "Frame"', async () => {
  const page = await newPage(browser, 'slidelabels', pageErrors)
  track('slidelabels', page)
  try {
    await signIn(page, await signUpUser('slidelabels'))
    const { boardId: slideBoard } = await createBoard(page, 'Slide labels board')
    await openBoard(page, slideBoard)
    const [firstSlide] = await addElements(page, [{ type: 'frame', slide: true, x: 0, y: 0, width: 400, height: 300 }])
    await addElements(page, [
      { type: 'frame', slide: true, x: 500, y: 0, width: 400, height: 300 },
      { x: 40, y: 40, width: 120, height: 80, backgroundColor: '#a5d8ff', frameId: firstSlide },
    ])
    await waitForSynced(page)
    step('slidelabels: history preview')
    await page
      .waitForFunction(
        async () => (await window.__boardCoreV2.session.history.list({ limit: 50 })).items.length > 0,
        { timeout: 90_000, polling: 1000 },
      )
      .catch(() => {})
    await openHistory(page)
    await page.waitForSelector('[data-version-id]', { timeout: 20000 })
    await page.click('[data-version-id]')
    await page.waitForSelector('[data-testid="history-preview-canvas"] .excalidraw', { timeout: 20000 })
    // Frame titles are DOM labels over the preview canvas.
    await page.waitForFunction(
      () => {
        const preview = document.querySelector('[data-testid="history-preview-canvas"]')
        const labels = [...(preview?.querySelectorAll('[id*="-frame-name-"]') ?? [])].map((n) =>
          n.textContent.trim(),
        )
        return labels.includes('Slide 1') && labels.includes('Slide 2') && !labels.includes('Frame')
      },
      { timeout: 20000 },
    )
    await screenshot(page, out, 'g-history-slide-labels')
    await page.keyboard.press('Escape')
    step('slidelabels: workspace thumbnail')
    await page.goto(base, { waitUntil: 'domcontentloaded' })
    const thumb = `.board-card[data-board-id="${slideBoard}"] .board-preview-canvas[data-thumbnail]`
    await page.waitForSelector(thumb, { timeout: 30000 })
    const labels = await page.$eval(thumb, (node) => (node.dataset.frameLabels ?? '').split('\n'))
    assert.ok(labels.includes('Slide 1') && labels.includes('Slide 2'), `thumbnail labels: ${labels.join(', ')}`)
    assert.ok(!labels.includes('Frame'), `thumbnail labels: ${labels.join(', ')}`)
    await page.$eval(`.board-card[data-board-id="${slideBoard}"]`, (node) => node.scrollIntoView({ block: 'center' }))
    await screenshot(page, out, 'g-thumbnail-slide-labels')
  } finally {
    await page.browserContext().close()
    untrack('slidelabels')
  }
})

await scenario('slidespanel', 'the Slides panel stays open while slides are drawn on the canvas', async () => {
  const page = await newPage(browser, 'slidespanel', pageErrors)
  track('slidespanel', page)
  const slideCount = () =>
    page.evaluate(async () => {
      const { getSlides } = await import('/src/features/slides/slide-model.ts')
      return getSlides(window.__excalidrawAPI.getSceneElements()).length
    })
  const panelOpen = () => page.evaluate(() => Boolean(document.querySelector('#slides-panel')))
  const drag = async (x, y) => {
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + 220, y + 150, { steps: 8 })
    await page.mouse.up()
  }
  try {
    await signIn(page, await signUpUser('slidespanel'))
    const { boardId: panelBoard } = await createBoard(page, 'Slides panel board')
    await openBoard(page, panelBoard)
    await page.bringToFront()
    await page.click('.board-panel-button.slides-toggle')
    await page.waitForSelector('#slides-panel .slides-create', { timeout: 10000 })
    step('slidespanel: Create slide, then draw it')
    await page.click('#slides-panel .slides-create')
    await drag(250, 250)
    await page.waitForFunction(
      async () => {
        const { getSlides } = await import('/src/features/slides/slide-model.ts')
        return getSlides(window.__excalidrawAPI.getSceneElements()).length === 1
      },
      { timeout: 10000 },
    )
    await sleep(300)
    assert.equal(await panelOpen(), true, 'the panel is open after drawing the first slide')
    await page.waitForSelector('#slides-panel .slide-card', { timeout: 10000 })
    await screenshot(page, out, 'g-slides-panel-after-first')
    step('slidespanel: pick the Slide tool from the toolbar, then draw')
    // With a frame selected, the Slide tool converts it instead of starting a new one.
    await page.evaluate(() => window.__excalidrawAPI.updateScene({ appState: { selectedElementIds: {} } }))
    await page.click('.App-toolbar__extra-tools-trigger')
    await page.waitForSelector('[data-testid="toolbar-slide"]', { timeout: 5000 })
    await page.click('[data-testid="toolbar-slide"]')
    await page.waitForFunction(() => window.__excalidrawAPI.getAppState().activeTool.type === 'frame', {
      timeout: 5000,
    })
    assert.equal(await panelOpen(), true, 'picking the Slide tool keeps the panel open')
    await drag(250, 500)
    await page.waitForFunction(
      async () => {
        const { getSlides } = await import('/src/features/slides/slide-model.ts')
        return getSlides(window.__excalidrawAPI.getSceneElements()).length === 2
      },
      { timeout: 10000 },
    )
    await sleep(300)
    assert.equal(await panelOpen(), true, 'the panel is open after drawing the second slide')
    assert.equal(await page.$$eval('#slides-panel .slide-card', (cards) => cards.length), 2)
    assert.equal(await slideCount(), 2)
    await screenshot(page, out, 'g-slides-panel-open')
  } finally {
    await page.browserContext().close()
    untrack('slidespanel')
  }
})

// Delta saves phase 2: readers apply deltas. Deltas are written server-side (no client writes them
// yet); the compaction is the real trigger in the functions emulator.
if (target !== 'dev')
  await scenario('deltas', 'server-written deltas show live and on reload; the real compaction trigger keeps them', async () => {
    const { boardId: id } = await createBoard(owner, 'V2 deltas')
    await openBoard(owner, id)
    await waitForEditorHead(owner)
    const [first] = await addElements(owner, [{ x: 0, y: 0 }])
    await waitForSynced(owner)
    const template = await owner.evaluate(
      (elementId) => window.__excalidrawAPI.getSceneElements().find((element) => element.id === elementId),
      first,
    )
    const element = (suffix, x) => ({
      ...template,
      id: `delta-${suffix}`,
      x,
      version: 2,
      versionNonce: 1000 + x,
      index: `${template.index}${suffix === 'a' ? 'V' : 'W'}`,
      updated: Date.now(),
    })
    const shows = (ids) =>
      owner.waitForFunction(
        (expected) => {
          const live = new Set(window.__excalidrawAPI.getSceneElements().map((e) => e.id))
          return expected.every((elementId) => live.has(elementId))
        },
        { timeout: 30_000 },
        ids,
      )
    step('deltas: a young delta stays pending and reaches the open page')
    await adminPutDeltas(id, [{ id: 'srv-1', elements: [element('a', 300)], createdAtMs: Date.now() }])
    await shows(['delta-a'])
    step('deltas: a reload applies it on open')
    await openBoard(owner, id)
    await shows([first, 'delta-a'])
    await waitForSynced(owner)
    const before = await adminDoc(`sceneHeads/${id}`)
    // With delta saves on, the page's own first edit is pending as a delta too.
    const pending = (await adminList(`sceneHeads/${id}/deltas`)).length
    step('deltas: a 6-minute-old delta makes the trigger compact all pending deltas')
    await adminPutDeltas(id, [{ id: 'srv-2', elements: [element('b', 600)], createdAtMs: Date.now() - 6 * 60_000 }])
    await shows(['delta-b'])
    const compacted = await waitForAdminDoc(
      `sceneHeads/${id}`,
      (doc) => doc?.fields?.reason?.stringValue === 'compact',
      90_000,
    )
    assert.equal(compacted.fields.foldedCount.integerValue, String(pending + 1))
    assert.equal(Number(compacted.fields.revision.integerValue), Number(before.fields.revision.integerValue) + 1)
    const deadline = Date.now() + 30_000
    while ((await adminList(`sceneHeads/${id}/deltas`)).length) {
      assert.ok(Date.now() < deadline, 'the folded deltas were deleted')
      await sleep(250)
    }
    await owner.waitForFunction(
      (revision) => window.__boardCoreV2?.status?.revision === revision,
      { timeout: 30_000 },
      Number(compacted.fields.revision.integerValue),
    )
    await waitForSynced(owner)
    assert.deepEqual(await liveIds(owner), [first, 'delta-a', 'delta-b'].sort(byCodeUnit))
    const unchanged = await adminDoc(`sceneHeads/${id}`)
    assert.equal(unchanged.fields.reason.stringValue, 'compact', 'the page wrote nothing: its content did not change')
    step('deltas: a reload after the compaction shows the same board')
    await openBoard(owner, id)
    await shows([first, 'delta-a', 'delta-b'])
    step('deltas: an edit after a compaction is accepted (a full write resets the fold fields)')
    await addElements(owner, [{ x: 900, y: 0 }])
    await waitForSynced(owner)
    const edited = await adminDoc(`sceneHeads/${id}`)
    if (deltaSaves) {
      // Flag on: the edit is a delta on the compacted base; the head stays as compaction wrote it.
      assert.equal(edited.fields.reason.stringValue, 'compact')
      assert.equal((await adminList(`sceneHeads/${id}/deltas`)).length, 1)
    } else {
      assert.equal(edited.fields.reason.stringValue, 'edit')
      assert.equal(edited.fields.formatVersion.integerValue, '3', 'a full write with delta writes off is head format 3')
      assert.equal(edited.fields.foldedCount.integerValue, '0')
      assert.ok('nullValue' in edited.fields.foldedThrough)
    }
    await screenshot(owner, out, 'h-deltas')
  })

// Delta saves: writers save deltas unless the build sets VITE_DELTA_SAVES=false (the runner passes
// the variable to Vite). The compaction and the version are the real triggers.
if (deltaSaves && target !== 'dev')
  await scenario(
    'deltawrite',
    'delta saves: two tabs edit concurrently as delta documents and converge; a fresh browser loads the same scene; the real trigger compacts and history shows a version; a big paste is a full write',
    async () => {
      const pages = []
      try {
        const { boardId: id } = await createBoard(owner, 'V2 delta writes')
        await openBoard(owner, id)
        await waitForEditorHead(owner)
        const [first] = await addElements(owner, [{ x: 0, y: 0 }])
        await waitForSynced(owner)
        // The first head of a board created here is the server's migration head; edits are deltas.
        const revisionOf = async () => Number((await adminDoc(`sceneHeads/${id}`)).fields.revision.integerValue)
        const createdRevision = await revisionOf()

        step('deltawrite: a link editor joins')
        await shareAsLinkEditor(owner, id, 'editor')
        const editorPage = await newPage(browser, 'delta-editor', pageErrors)
        pages.push(editorPage)
        track('delta-editor', editorPage)
        await signIn(editorPage, await signUpUser('delta-editor'))
        await openBoard(editorPage, id)
        await waitForSynced(editorPage)

        step('deltawrite: both edit at the same time')
        for (let i = 0; i < 4; i++) {
          await Promise.all([
            addElements(owner, [{ x: 200 + i * 150, y: 0 }]),
            addElements(editorPage, [{ x: 200 + i * 150, y: 300 }]),
          ])
          await sleep(250)
        }
        await waitForSynced(owner, 40_000)
        await waitForSynced(editorPage, 40_000)
        await waitConverged([owner, editorPage])
        assert.equal((await liveIds(owner)).length, 9)
        assert.equal(await revisionOf(), createdRevision, 'edits wrote no head')
        const deltas = await adminList(`sceneHeads/${id}/deltas`)
        const writers = new Set(deltas.map((delta) => delta.fields.createdBy.stringValue))
        assert.ok(deltas.length >= 2, `delta documents: ${deltas.length}`)
        assert.equal(writers.size, 2, 'each tab saved its own edits')
        const live = await liveIds(owner)

        step('deltawrite: a fresh browser loads the same scene (base + deltas)')
        const fresh = await newPage(browser, 'delta-fresh', pageErrors)
        pages.push(fresh)
        track('delta-fresh', fresh)
        await signIn(fresh, ownerUser)
        await openBoard(fresh, id)
        await waitForLiveCount(fresh, live.length, 30_000)
        assert.deepEqual(await liveIds(fresh), live)
        await fresh.browserContext().close()
        untrack('delta-fresh')

        step('deltawrite: a 6-minute-old delta makes the trigger compact all pending deltas')
        const template = await owner.evaluate(
          (elementId) => window.__excalidrawAPI.getSceneElements().find((element) => element.id === elementId),
          first,
        )
        const old = { ...template, id: 'delta-old', x: -400, version: 2, versionNonce: 4242, updated: Date.now() }
        await adminPutDeltas(id, [{ id: 'srv-old-1', elements: [old], createdAtMs: Date.now() - 6 * 60_000 }])
        const compacted = await waitForAdminDoc(
          `sceneHeads/${id}`,
          (doc) => doc?.fields?.reason?.stringValue === 'compact',
          90_000,
        )
        assert.equal(Number(compacted.fields.foldedCount.integerValue), deltas.length + 1)
        await owner.waitForFunction(
          (revision) => window.__boardCoreV2?.status?.revision === revision,
          { timeout: 30_000 },
          Number(compacted.fields.revision.integerValue),
        )
        await waitForSynced(owner)
        assert.deepEqual(await liveIds(owner), [...live, 'delta-old'].sort(byCodeUnit))
        step('deltawrite: history lists the version the checkpoint trigger kept')
        await owner.waitForFunction(
          async () => (await window.__boardCoreV2.session.history.list({ limit: 50 })).items.length > 0,
          { timeout: 90_000, polling: 1000 },
        )
        await openHistory(owner)
        await owner.waitForSelector('[data-version-id]', { timeout: 20_000 })
        await owner.keyboard.press('Escape')

        step('deltawrite: a big paste (gzip body over 256 KiB) is a full write')
        const before = await revisionOf()
        await owner.evaluate(async () => {
          const { prepareInitialElements } = await import('/src/features/editor/initial-elements.ts')
          const noise = () => {
            const bytes = crypto.getRandomValues(new Uint8Array(12_000))
            return btoa(String.fromCharCode(...bytes))
          }
          const api = window.__excalidrawAPI
          const pasted = prepareInitialElements(
            Array.from({ length: 40 }, (_, i) => ({
              id: `paste-${i}`,
              type: 'rectangle',
              x: i * 20,
              y: 900,
              width: 10,
              height: 10,
              customData: { blob: noise() },
            })),
          )
          window.__setUserInteracted()
          api.updateScene({ elements: [...api.getSceneElementsIncludingDeleted(), ...pasted], captureUpdate: 'IMMEDIATELY' })
        })
        await waitForSynced(owner, 60_000)
        const pastedHead = await waitForAdminDoc(
          `sceneHeads/${id}`,
          (doc) => Number(doc?.fields?.revision?.integerValue) > before,
          30_000,
        )
        assert.equal(pastedHead.fields.reason.stringValue, 'edit')
        assert.equal(pastedHead.fields.formatVersion.integerValue, '3')
        assert.ok(
          !(await adminList(`sceneHeads/${id}/deltas`)).some((delta) => Number(delta.fields.elementCount.integerValue) >= 40),
          'no delta carries the paste',
        )
        await waitForLiveCount(editorPage, live.length + 1 + 40, 40_000)
        await screenshot(owner, out, 'h-delta-writes')
      } finally {
        for (const page of pages) await page.browserContext().close().catch(() => {})
        untrack('delta-editor')
        untrack('delta-fresh')
      }
    },
  )

// Direct-board listing needs a verified email (listSharedProjects); emulator sign-ups have none.
if (target === 'dev')
  await scenario('directshare', 'a board shared directly (not its project) appears under "Shared with me"', async () => {
    const pages = []
    try {
      const sharer = await newPage(browser, 'direct-owner', pageErrors)
      pages.push(sharer)
      track('direct-owner', sharer)
      await signIn(sharer, await signUpUser('direct-owner'))
      const invitee = await signUpUser('direct-invitee')
      const { boardId: directBoard } = await createBoard(sharer, 'Directly shared board')
      await openBoard(sharer, directBoard)
      await addElements(sharer, [{ x: 0, y: 0, width: 200, height: 120, backgroundColor: '#ffec99' }])
      await waitForSynced(sharer)
      await sharer.evaluate(
        async ({ id, email }) => {
          const { sharingService } = await import('/src/features/sharing/sharing-service.ts')
          const config = await sharingService.getShareConfig(id)
          await sharingService.saveShareConfig({
            ...config,
            invitedEmails: [email],
            collaborators: { [email]: { email, role: 'editor', addedAt: new Date().toISOString() } },
          })
        },
        { id: directBoard, email: invitee.email },
      )
      step('directshare: invitee workspace')
      const viewer = await newPage(browser, 'direct-invitee', pageErrors)
      pages.push(viewer)
      track('direct-invitee', viewer)
      await signIn(viewer, invitee)
      await viewer.goto(base, { waitUntil: 'domcontentloaded' })
      const card = `.board-card[data-board-id="${directBoard}"]`
      await viewer.waitForSelector(card, { timeout: 40000 })
      const groups = await viewer.$$eval('.board-group', (sections) =>
        sections.map((section) => ({
          title: section.querySelector('.group-header-title strong')?.textContent,
          boards: [...section.querySelectorAll('.board-card')].map((node) => node.getAttribute('data-board-id')),
          menu: Boolean(section.querySelector('.group-header > :not(.group-header-toggle)')),
        })),
      )
      const shared = groups.find((group) => group.title === 'Shared with me')
      assert.ok(shared?.boards.includes(directBoard), `groups: ${JSON.stringify(groups)}`)
      assert.equal(shared.menu, false, 'the "Shared with me" group has no project actions')
      await viewer.waitForSelector(`${card} .board-preview-canvas[data-thumbnail]`, { timeout: 30000 })
      await screenshot(viewer, out, 'g-shared-with-me')
      step('directshare: invitee opens it')
      await viewer.click(card)
      await waitForCanvas(viewer)
      await waitForLiveCount(viewer, 1, 30000)
    } finally {
      for (const page of pages) await page.browserContext().close()
      untrack('direct-owner')
      untrack('direct-invitee')
    }
  })

await browser.close()
const relevantErrors = pageErrors.filter((e) => !/ResizeObserver|ws:\/\/127\.0\.0\.1:9999/.test(e.error))
await writeFile(resolve(out, 'results.json'), JSON.stringify({ base, target, results, pageErrors: relevantErrors }, null, 2))
console.log(
  `\n${results.filter((r) => r.ok).length}/${results.length} scenarios passed; page errors: ${relevantErrors.length}`,
)
for (const e of relevantErrors) console.log(`  page error (${e.role}): ${e.error}`)
process.exit(results.every((r) => r.ok) ? 0 : 1)
