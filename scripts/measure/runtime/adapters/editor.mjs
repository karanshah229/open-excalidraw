// ADAPTER (app UI): every selector and UI assumption the scenarios rely on lives here.
// It drives the product surface (workspace home, create-board dialog, editor header,
// share dialog, history dialog), which the rework keeps. If a selector changes, fix it
// here and nowhere else.
//
// Scene reads/writes use the Excalidraw imperative API that the app exposes as
// `window.__excalidrawAPI` when `import.meta.env.DEV` is on (the measure build forces it).
// Drawing for edit scenarios uses real keyboard + mouse input.

const SEL = {
  syncStatus: '[data-testid="board-info-open"]', // data-sync-status="Synced" | "Saving" | ...
  boardNameInput: '#board-name-input',
  createBoardSubmit: '.modal-btn-create',
  shareButton: '.header-share-btn',
  generalAccess: '[aria-label="General access setting"]',
  generalRole: '[aria-label="General access role"]',
  menuItem: '[role="menuitem"]',
  shareDone: '.google-share-done-btn',
  historyOpen: '[data-testid="board-history-open"]',
  historyDialog: '[data-testid="board-history-dialog"]',
  historyEntry: '[data-version-id]',
  historyPreviewName: '[data-testid="history-preview-name"]',
  historyPreviewCanvas: '[data-testid="history-preview-canvas"] canvas',
  historyRestore: '[data-testid="history-restore"]',
  historyConfirm: '[data-testid="history-confirm-restore"]',
  historyConfirmDialog: '[data-testid="history-data-loss-confirmation"]',
  historyProgress: '[data-testid="history-restoration-progress"]',
}

/** Canvas area used for drawing: clear of the header, toolbar and side panels at 1440x900. */
export const DRAW_AREA = { x0: 320, y0: 260, x1: 1100, y1: 760 }

/**
 * Record every sync-status transition with a wall-clock timestamp, from document start,
 * surviving reloads. Read with statusLog(page).
 */
export async function installStatusRecorder(page) {
  await page.evaluateOnNewDocument((selector) => {
    window.__measureStatus = []
    const record = () => {
      const s = document.querySelector(selector)?.getAttribute('data-sync-status') ?? null
      const last = window.__measureStatus[window.__measureStatus.length - 1]
      if (!last || last.s !== s) window.__measureStatus.push({ t: Date.now(), s })
    }
    new MutationObserver(record).observe(document, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-sync-status'],
    })
  }, SEL.syncStatus)
}

export const statusLog = (page) => page.evaluate(() => window.__measureStatus ?? [])
export const currentStatus = (page) =>
  page.evaluate((s) => document.querySelector(s)?.getAttribute('data-sync-status') ?? null, SEL.syncStatus)

/** Click a button by its exact visible text. */
async function clickButtonText(page, text) {
  await page.waitForFunction(
    (t) => [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === t && !b.disabled),
    { timeout: 60_000 },
    text,
  )
  await page.evaluate(
    (t) => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === t && !b.disabled).click(),
    text,
  )
}

export async function openWorkspace(page, appUrl) {
  await page.goto(`${appUrl}/`, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(
    () => [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'New board'),
    { timeout: 90_000 },
  )
}

/** Workspace home -> "New board" -> name -> "Create board". Returns the new board id. */
export async function createBoardViaUi(page, name) {
  await clickButtonText(page, 'New board')
  await page.waitForSelector(SEL.boardNameInput)
  await page.type(SEL.boardNameInput, name)
  await page.click(SEL.createBoardSubmit)
  await page.waitForFunction(() => location.pathname.startsWith('/boards/'), { timeout: 60_000 })
  return new URL(page.url()).pathname.split('/').pop()
}

export const boardUrl = (appUrl, boardId) => `${appUrl}/boards/${boardId}`

/**
 * Canvas ready: the editor mounted Excalidraw and the scene holds at least `minElements`
 * live elements (pass the expected count when opening an existing board).
 */
export async function waitCanvasReady(page, { minElements = 0, timeout = 120_000 } = {}) {
  await page.waitForFunction(
    (min) => {
      const api = window.__excalidrawAPI
      if (!api || !document.querySelector('.excalidraw canvas')) return false
      return api.getSceneElements().length >= min
    },
    { timeout, polling: 50 },
    minElements,
  )
}

/** Sorted ids of live (non-deleted) scene elements, plus file ids. */
export const sceneSnapshot = (page) =>
  page.evaluate(() => {
    const api = window.__excalidrawAPI
    const elements = api.getSceneElements()
    return { ids: elements.map((e) => e.id).sort(), files: Object.keys(api.getFiles?.() ?? {}).sort() }
  })

/**
 * Draw one rectangle with the keyboard shortcut and a mouse drag.
 * Returns { id, upAt } where upAt is the wall-clock time of the final mouse-up.
 */
export async function drawRectangle(page, i = 0) {
  const w = DRAW_AREA.x1 - DRAW_AREA.x0 - 80
  const h = DRAW_AREA.y1 - DRAW_AREA.y0 - 60
  const x = DRAW_AREA.x0 + ((i * 97) % w)
  const y = DRAW_AREA.y0 + ((i * 53) % h)
  const before = await page.evaluate(() => new Set(window.__excalidrawAPI.getSceneElements().map((e) => e.id)).size)
  await page.keyboard.press('Escape')
  await page.keyboard.press('r')
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + 50, y + 35, { steps: 3 })
  const upAt = Date.now()
  await page.mouse.up()
  const id = await page.evaluate((n) => {
    const els = window.__excalidrawAPI.getSceneElements()
    return els.length > n ? els[els.length - 1].id : null
  }, before)
  await page.keyboard.press('Escape')
  return { id, upAt }
}

/**
 * Append `count` generated shapes (rectangles, ellipses, text, arrows) through the
 * Excalidraw API. Elements carry explicit fractional indices after existing ones.
 */
export async function addGeneratedElements(page, count, seedPrefix = 'gen') {
  return page.evaluate(
    (n, prefix) => {
      const api = window.__excalidrawAPI
      const types = ['rectangle', 'ellipse', 'diamond', 'text', 'arrow']
      const digits = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
      const key = (i) => {
        let s = ''
        for (let k = 0; k < 3; k++) {
          s = digits[i % 62] + s
          i = Math.floor(i / 62)
        }
        return 'c' + s // 'c' + 3 base-62 digits: valid, ordered fractional-index keys after 'a…'
      }
      const offset = api.getSceneElements().length
      const now = Date.now()
      const made = []
      for (let i = 0; i < n; i++) {
        const type = types[i % types.length]
        const col = i % 50
        const row = Math.floor(i / 50)
        const base = {
          id: `${prefix}-${now.toString(36)}-${i}`,
          type,
          x: col * 140,
          y: row * 110 + 1000,
          width: 110,
          height: 70,
          angle: 0,
          strokeColor: '#1e1e1e',
          backgroundColor: i % 3 ? 'transparent' : '#a5d8ff',
          fillStyle: 'solid',
          strokeWidth: 2,
          strokeStyle: 'solid',
          roughness: 1,
          opacity: 100,
          groupIds: [],
          frameId: null,
          index: key(offset + i),
          roundness: type === 'rectangle' ? { type: 3 } : null,
          seed: (i * 7919) % 2147483647,
          version: 1,
          versionNonce: (i * 104729) % 2147483647,
          isDeleted: false,
          boundElements: null,
          updated: now,
          link: null,
          locked: false,
        }
        if (type === 'text')
          Object.assign(base, {
            text: `Item ${i}`,
            originalText: `Item ${i}`,
            fontSize: 20,
            fontFamily: 5,
            textAlign: 'left',
            verticalAlign: 'top',
            containerId: null,
            autoResize: true,
            lineHeight: 1.25,
            height: 25,
          })
        if (type === 'arrow')
          Object.assign(base, {
            points: [
              [0, 0],
              [110, 40],
            ],
            lastCommittedPoint: null,
            startBinding: null,
            endBinding: null,
            startArrowhead: null,
            endArrowhead: 'arrow',
            elbowed: false,
            height: 40,
          })
        made.push(base)
      }
      api.updateScene({ elements: [...api.getSceneElements(), ...made] })
      return made.length
    },
    count,
    seedPrefix,
  )
}

/**
 * Add `count` distinct PNG images (random noise, ~`size`px square) as image elements.
 * File ids are SHA-1 of the data URL, like Excalidraw's own ids for pasted files.
 */
export async function addGeneratedImages(page, count, size = 256) {
  return page.evaluate(
    async (n, px) => {
      const api = window.__excalidrawAPI
      const files = []
      const elements = []
      const now = Date.now()
      for (let i = 0; i < n; i++) {
        const canvas = document.createElement('canvas')
        canvas.width = canvas.height = px
        const ctx = canvas.getContext('2d')
        const img = ctx.createImageData(px, px)
        for (let p = 0; p < img.data.length; p += 4) {
          img.data[p] = Math.random() * 255
          img.data[p + 1] = (i * 50) % 255
          img.data[p + 2] = Math.random() * 255
          img.data[p + 3] = 255
        }
        ctx.putImageData(img, 0, 0)
        const dataURL = canvas.toDataURL('image/png')
        const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(dataURL))
        const id = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
        files.push({ id, dataURL, mimeType: 'image/png', created: now })
        elements.push({
          id: `img-${now.toString(36)}-${i}`,
          type: 'image',
          fileId: id,
          status: 'pending',
          scale: [1, 1],
          crop: null,
          x: i * (px + 40),
          y: -px - 100,
          width: px,
          height: px,
          angle: 0,
          strokeColor: 'transparent',
          backgroundColor: 'transparent',
          fillStyle: 'solid',
          strokeWidth: 1,
          strokeStyle: 'solid',
          roughness: 0,
          opacity: 100,
          groupIds: [],
          frameId: null,
          index: null,
          roundness: null,
          seed: i + 1,
          version: 1,
          versionNonce: i + 11,
          isDeleted: false,
          boundElements: null,
          updated: now,
          link: null,
          locked: false,
        })
      }
      api.addFiles(files)
      // Indices are filled by Excalidraw when null; images go to the end of the stack.
      api.updateScene({ elements: [...api.getSceneElements(), ...elements] })
      return files.reduce((t, f) => t + f.dataURL.length, 0)
    },
    count,
    size,
  )
}

/** Share dialog: General access -> "Anyone with the link" with the Editor role. */
export async function shareAnyoneCanEdit(page) {
  await page.waitForSelector(SEL.shareButton, { timeout: 60_000 })
  await page.click(SEL.shareButton)
  await page.waitForSelector(SEL.generalAccess, { timeout: 30_000 })
  // Each change is persisted immediately; controls are disabled while a save is in flight.
  const idle = () =>
    page.waitForFunction(
      (s) => document.querySelector(s) && !document.querySelector(s).disabled,
      { timeout: 90_000 },
      SEL.shareDone,
    )
  const pick = async (trigger, label) => {
    await idle()
    await page.click(trigger)
    await page.waitForFunction(
      (s, l) =>
        [...document.querySelectorAll(s)].some((m) => m.textContent.trim() === l && !m.hasAttribute('data-disabled')),
      { timeout: 30_000 },
      SEL.menuItem,
      label,
    )
    await page.evaluate(
      (s, l) => [...document.querySelectorAll(s)].find((m) => m.textContent.trim() === l).click(),
      SEL.menuItem,
      label,
    )
  }
  await pick(SEL.generalAccess, 'Anyone with the link')
  await page.waitForSelector(SEL.generalRole, { timeout: 30_000 })
  if ((await page.$eval(SEL.generalRole, (b) => b.textContent.trim())) !== 'Editor')
    await pick(SEL.generalRole, 'Editor')
  await page.waitForFunction(
    (s) => document.querySelector(s)?.textContent.trim() === 'Editor',
    { timeout: 30_000 },
    SEL.generalRole,
  )
  await idle()
  await page.click(SEL.shareDone)
  await page.waitForFunction((s) => !document.querySelector(s), { timeout: 90_000 }, SEL.shareDone)
}

/** History dialog steps, each returning when the UI shows its result. */
export const history = {
  async open(page) {
    await page.waitForSelector(`${SEL.historyOpen}:not(:disabled)`, { timeout: 60_000 })
    await page.click(SEL.historyOpen)
    await page.waitForSelector(SEL.historyDialog)
    await page.waitForSelector(SEL.historyEntry, { timeout: 120_000 })
    return page.$$eval(SEL.historyEntry, (rows) => rows.map((r) => r.getAttribute('data-version-id')))
  },
  /** Newest version is auto-selected on open; wait until its preview has rendered. */
  async previewNewest(page) {
    await page.waitForSelector(SEL.historyPreviewName, { timeout: 120_000 })
    await page.waitForSelector(SEL.historyPreviewCanvas, { timeout: 120_000 })
  },
  async select(page, versionId) {
    await page.click(`[data-version-id="${versionId}"]`)
    await page.waitForFunction(
      (s, v) => document.querySelector(`[data-version-id="${v}"]`)?.getAttribute('aria-pressed') === 'true',
      { timeout: 60_000 },
      SEL.historyEntry,
      versionId,
    )
    await page.waitForSelector(SEL.historyPreviewCanvas, { timeout: 120_000 })
  },
  /** Restore the selected version; resolves when the dialog has closed and progress is gone. */
  async restore(page) {
    await page.waitForSelector(`${SEL.historyRestore}:not(:disabled)`, { timeout: 60_000 })
    await page.click(SEL.historyRestore)
    await page.waitForFunction(
      (c, d) => !!document.querySelector(c) || !document.querySelector(d),
      { timeout: 120_000 },
      SEL.historyConfirmDialog,
      SEL.historyDialog,
    )
    if (await page.$(SEL.historyConfirmDialog)) await page.click(SEL.historyConfirm)
    await page.waitForFunction(
      (p, d) => !document.querySelector(p) && !document.querySelector(d),
      { timeout: 180_000, polling: 50 },
      SEL.historyProgress,
      SEL.historyDialog,
    )
  },
}
