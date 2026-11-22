// v2 board core wired into the app: browser E2E over the behaviour-contract essentials.
//
// Needs the v2 stack running (see docs/rework/v2-integration.md):
//   bash tests/v2-wire/emulators.sh            # emulators 9900-9999, real rules + functions/lib
//   pnpm --filter @agentic-whiteboard/whiteboard exec vite --mode v2 --host 127.0.0.1 --port 5190 --strictPort
//   node tests/v2-wire/e2e.mjs [--only=create,flash,...]
//
// Every wait is a condition wait (no fixed sleeps for correctness). Results and screenshots go to
// .system_generated/v2-wire/e2e/.
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  base,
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

const out = fileURLToPath(new URL('../../.system_generated/v2-wire/e2e/', import.meta.url))
await mkdir(out, { recursive: true })
const only =
  process.argv
    .find((arg) => arg.startsWith('--only='))
    ?.slice(7)
    .split(',') ?? null

const results = []
const pageErrors = []
const diagnostics = {}
async function scenario(id, name, fn) {
  if (only && !only.includes(id)) return
  const start = Date.now()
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
    console.log(`FAIL ${id}: ${name}: ${error?.message ?? error}`)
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
  const head0 = await readHead(owner, boardId)
  assert.ok(head0, 'the first head exists on open (lazy migration wrote it)')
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
    const avatars = await owner.evaluate(() => window.__lazyCollab?.activeCollaborators?.length ?? 0)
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
                    versionNonce: Math.floor(Math.random() * 2 ** 31),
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
    await owner.waitForFunction(() => navigator.onLine === false, { timeout: 10000 })
    const offlineIds = await addElements(owner, [{ x: 50, y: 700, width: 70, height: 50, backgroundColor: '#ffc9c9' }])
    const onlineIds = await addElements(editor, [{ x: 250, y: 720, width: 70, height: 50, backgroundColor: '#b2f2bb' }])
    await waitForSynced(editor)
    assert.equal((await status(owner)).pending, true, 'offline edit is pending locally (close warning armed)')
    await setOffline(owner, false)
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
  const expected = JSON.stringify([...new Set([...versionLive, 'concurrent-guest'])].sort())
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

await guest?.browserContext().close()
untrack('guest')

// ---- readers -------------------------------------------------------------------------------
await scenario('thumb', 'workspace thumbnail renders a v2 board', async () => {
  await owner.goto(base, { waitUntil: 'domcontentloaded' })
  await owner.waitForSelector(`.board-card[data-board-id="${boardId}"] .board-preview-svg svg`, { timeout: 30000 })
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

// ---- migration -----------------------------------------------------------------------------
const v1Base = process.env.V2_V1_BASE ?? 'http://127.0.0.1:5191'
const v1Up = await fetch(v1Base)
  .then((response) => response.ok)
  .catch(() => false)
await scenario(
  'legacy',
  'a board created by the v1 core migrates on first v2 open and round-trips; v1 then gets the reload notice',
  async () => {
    if (!v1Up) throw new Error(`v1 app not running at ${v1Base} (start: VITE_BOARD_CORE=v1 vite --mode v2 --port 5191)`)
    const legacyUser = await signUpUser('legacy')
    const v1 = await newPage(browser, 'v1', pageErrors)
    track('v1', v1)
    await signIn(v1, legacyUser, v1Base)
    const legacyBoard = (await createBoard(v1, 'Legacy board')).boardId
    await openBoard(v1, legacyBoard, v1Base)
    await drawRectangle(v1, 400, 300)
    await drawRectangle(v1, 650, 450)
    await waitForLiveCount(v1, 2)
    // v1 saves through the chunked legacy store (boardScenes head) via the workspace sync.
    await v1.waitForFunction(() => window.__pendingScene?.() === null, { timeout: 30000 })
    // Owned v1 boards report unsaved changes until the cloud (legacy) sync acknowledged them.
    await v1.waitForFunction(() => window.__hasUnsavedChanges?.() === false, { timeout: 60000 })
    await waitForAdminDoc(`boardScenes/${legacyBoard}`, (doc) => Boolean(doc?.fields?.headRevisionId), 40000)
    const v1Ids = (await liveIds(v1)).sort()
    assert.equal(await readHead(owner, legacyBoard).catch(() => null), null, 'no v2 head before the first v2 open')

    const v2 = await newPage(browser, 'v2-legacy', pageErrors)
    track('v2-legacy', v2)
    await signIn(v2, legacyUser)
    await openBoard(v2, legacyBoard)
    await waitForLiveCount(v2, 2)
    assert.deepEqual(await liveIds(v2), v1Ids, 'migrated scene equals the v1 scene')
    const migrated = await readHead(v2, legacyBoard)
    assert.equal(migrated.reason, 'migrate')
    assert.equal(migrated.ownerId, legacyUser.uid, 'migrated head bound to the real owner')
    await drawRectangle(v2, 900, 250)
    await waitForLiveCount(v2, 3)
    await waitForSynced(v2)
    await v2.reload({ waitUntil: 'domcontentloaded' })
    await waitForCanvas(v2)
    await waitForLiveCount(v2, 3)
    const after = await readHead(v2, legacyBoard)
    assert.equal(after.live.length, 3)
    assert.ok(after.revision > migrated.revision)

    // The v1 tab can no longer write the legacy store (rollout gate): it shows the reload notice.
    await drawRectangle(v1, 300, 600)
    const noticed = await v1
      .waitForSelector('[data-testid="board-upgraded"]', { timeout: 30000 })
      .then(() => true)
      .catch(() => false)
    if (!noticed) {
      await v1.reload({ waitUntil: 'domcontentloaded' })
      await v1.waitForSelector('[data-testid="board-upgraded"]', { timeout: 30000 })
    }
    await screenshot(v1, out, '6-v1-upgraded')
    await v1.browserContext().close()
    await v2.browserContext().close()
    untrack('v1')
    untrack('v2-legacy')
  },
)

await browser.close()
const relevantErrors = pageErrors.filter(
  (e) =>
    !/ResizeObserver|ws:\/\/127\.0\.0\.1:9999/.test(e.error) &&
    // The v1 tab of the legacy scenario is expected to fail its legacy writes after migration.
    !(e.role === 'v1' && /bootstrap reservation changed|upgraded/i.test(e.error)),
)
await writeFile(resolve(out, 'results.json'), JSON.stringify({ base, results, pageErrors: relevantErrors }, null, 2))
console.log(
  `\n${results.filter((r) => r.ok).length}/${results.length} scenarios passed; page errors: ${relevantErrors.length}`,
)
for (const e of relevantErrors) console.log(`  page error (${e.role}): ${e.error}`)
process.exit(results.every((r) => r.ok) ? 0 : 1)
