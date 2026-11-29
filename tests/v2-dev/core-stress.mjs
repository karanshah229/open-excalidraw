// Stress test of the v2 scene core on REAL dev Firebase (open-excalidraw-dev-2).
//
//   node tests/v2-dev/core-stress.mjs --only=size,images,concurrency,versions,live,rapid
//   options: --sizes=1000,5000  --conc=2,5,10  --conc-secs=60  --rapid-secs=60  --out=<dir>
//
// Needs the shared Vite dev server (V2_DEV_BASE, default http://localhost:5173) against dev,
// gcloud ADC with access to dev, and Chrome. Only `coretest-` users and their boards are
// touched; cleanup is `node tests/v2-dev/dev-env.mjs cleanup` (run by the orchestrator).
// Each area writes core-<area>-<timestamp>.json into --out (default: OS temp dir).
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createTestUser, devAdmin, assertDevProject } from './dev-env.mjs'
import * as L from './core-lib.mjs'
import { addMixedElements, addImages, verifyImages, benchPack } from './core-scene-gen.mjs'
import { preflightArea, versionsArea, liveArea, rapidArea, rapidRealArea, restoreArea, sizeLocalArea, concurrencyArea } from './core-areas.mjs'

const { sleep } = L
const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, '').split('=')
    return [k, v ?? 'true']
  }),
)
const only = (args.only ?? 'preflight,size,size-local,images,concurrency,versions,live,rapid').split(',')
const outDir = args.out ?? join(tmpdir(), 'core-stress')
mkdirSync(outDir, { recursive: true })
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a)

assertDevProject()
devAdmin()

const errors = []
const results = {}
const browser = await L.launch()
const extraBrowsers = []

function save(area, data) {
  const file = join(outDir, `core-${area}-${stamp}.json`)
  writeFileSync(file, JSON.stringify(data, null, 2))
  log(`wrote ${file}`)
}

/** Signed-in page for a new test user. */
async function userPage(label, b = browser) {
  const user = await createTestUser(label)
  const page = await L.newSession(b, label, { errors })
  await L.signIn(page, user)
  return { user, page }
}

const withTimeout = (p, ms) => Promise.race([p, sleep(ms).then(() => 'timeout')])
// A save is a head commit or, with delta saves on, a delta document.
const commitsSince = async (page, t0) => (await L.events(page, t0)).filter((e) => e.k === 'commit' || e.k === 'delta')

async function waitCommit(page, t0, predicate = () => true, timeout = 600_000) {
  const deadline = Date.now() + timeout
  for (;;) {
    const found = (await commitsSince(page, t0)).find(predicate)
    if (found) return found
    if (Date.now() > deadline) throw new Error('no commit before timeout')
    await sleep(100)
  }
}

/** Live (non-deleted) count in the page. */
const liveCount = (page) =>
  page.evaluate(() => window.__excalidrawAPI.getSceneElements().filter((e) => !e.isDeleted).length)

async function coldOpen(user, boardId, expectedLive, label) {
  const page = await L.newSession(browser, label, { errors })
  try {
    await L.signIn(page, user)
    const t0 = Date.now()
    await page.goto(`${L.base}/boards/${boardId}`, { waitUntil: 'domcontentloaded', timeout: 600_000 })
    await L.waitForCanvas(page, 600_000)
    const canvasMs = Date.now() - t0
    await page.waitForFunction((n) => window.__excalidrawAPI.getSceneElements().length >= n, { timeout: 600_000, polling: 100 }, expectedLive)
    const elementsMs = Date.now() - t0
    const metrics = await L.perfMetrics(page)
    const lt = L.ltSummary(await L.longtasks(page))
    const c = await L.counters(page)
    return { page, canvasMs, elementsMs, metrics, lt, downloadBytes: c.getObjectBytes, downloads: c.getObject }
  } catch (error) {
    const state = await page
      .evaluate(() => ({ status: window.__boardCoreV2?.status, loading: window.__excalidrawAPI?.getAppState().isLoading, elements: window.__excalidrawAPI?.getSceneElementsIncludingDeleted().length, c: window.__coreStress.c, warnings: window.__coreStress.warnings.slice(-5) }))
      .catch((e) => String(e))
    await page.browserContext().close().catch(() => {})
    throw new Error(`cold open failed: ${error.message}; page state ${JSON.stringify(state).slice(0, 1200)}`)
  }
}

// ---------------------------------------------------------------- size
async function sizeArea() {
  const sizes = (args.sizes ?? '1000,5000,10000,20000,50000').split(',').map(Number)
  const out = []
  const { user, page: owner } = await userPage('size-owner')
  for (const n of sizes) {
    const row = { elements: n }
    out.push(row)
    try {
      log(`size ${n}: create board`)
      const { boardId } = await L.createBoard(owner, `Size ${n}`)
      row.boardId = boardId
      row.deltaSaves = await L.pageDeltaSaves(owner)
      await L.openBoard(owner, boardId)
      await L.waitForSynced(owner)
      const before = await L.counters(owner)
      const heap0 = await L.perfMetrics(owner)
      const pt0 = await L.pageNow(owner)
      const t0 = Date.now()
      await addMixedElements(owner, n, `s${n}`)
      row.addMs = Date.now() - t0
      const commit = await waitCommit(owner, t0, (e) => e.n >= n)
      await L.waitForSynced(owner, 600_000)
      const ev = await L.events(owner, t0)
      const put = ev.find((e) => e.k === 'putScene')
      row.save = {
        editToCommitMs: Math.round(commit.t1 - t0),
        editToUploadStartMs: put ? Math.round(put.t0 - t0) : null,
        uploadMs: put ? Math.round(put.t1 - put.t0) : null,
        casMs: Math.round(commit.t1 - commit.t0),
        uploads: ev.filter((e) => e.k === 'putScene').length,
        conflicts: ev.filter((e) => e.k === 'conflict').length,
        counters: L.diffCounters(await L.counters(owner), before),
        timeline: ev.map((e) => `${Math.round(e.t0 - t0)}..${Math.round((e.t1 ?? e.t0) - t0)} ${e.k}${e.rev ? ' rev' + e.rev : ''}${e.path ? ' ' + e.path.split('/').pop().slice(0, 10) : ''}${e.base !== undefined ? ' base' + e.base + '/cur' + e.cur : ''}${e.msg ? ' ' + e.msg : ''}`),
        sessionRecreations: await owner.evaluate(() => window.__boardCoreV2.sessions),
      }
      const lt = L.ltSummary(await L.longtasks(owner, pt0))
      row.mainThread = { ...lt, heapBeforeMB: heap0.heapMB, heapAfterMB: (await L.perfMetrics(owner)).heapMB }
      // Storage + head doc
      const headScene = await L.adminHeadScene(boardId)
      row.storage = {
        gzMB: L.mb(headScene.gzBytes),
        jsonMB: L.mb(headScene.jsonBytes),
        headDocBytes: headScene.head._docBytes,
        headElementCount: headScene.head.elementCount,
        revision: headScene.head.revision,
      }
      row.storage.pendingDeltas = (await L.adminDeltas(boardId)).length
      row.storage.savedAs = commit.k
      const ownerEls = await L.pageElements(owner)
      row.headVsEditor = L.compareElements(ownerEls, (await L.adminScene(boardId)).object.elements)
      row.pack = await benchPack(owner)
      // A single small edit on the big board: edit → commit, main-thread cost.
      const pt1 = await L.pageNow(owner)
      const t1 = Date.now()
      await owner.evaluate((id) => {
        const api = window.__excalidrawAPI
        const els = api.getSceneElementsIncludingDeleted().map((e) =>
          e.id === id ? { ...e, x: e.x + 30, version: e.version + 1, versionNonce: crypto.getRandomValues(new Uint32Array(1))[0] % 2 ** 31, updated: Date.now() } : e,
        )
        api.updateScene({ elements: els, captureUpdate: 'IMMEDIATELY' })
      }, `s${n}-0`)
      const c1 = await waitCommit(owner, t1)
      await L.waitForSynced(owner, 300_000)
      row.singleEdit = {
        savedAs: c1.k,
        bytes: c1.bytes,
        editToCommitMs: Math.round(c1.t1 - t1),
        ...L.ltSummary(await L.longtasks(owner, pt1)),
      }
      // Draw one freedraw stroke on the big board: frame stalls while the core saves locally.
      await owner.bringToFront()
      await owner.evaluate(() => window.__excalidrawAPI.setActiveTool({ type: 'freedraw' }))
      const pt2 = await L.pageNow(owner)
      const t2 = Date.now()
      await owner.mouse.move(300, 300)
      await owner.mouse.down()
      for (let s = 0; s < 40; s++) await owner.mouse.move(300 + s * 8, 300 + Math.sin(s / 3) * 40)
      await owner.mouse.up()
      row.stroke = { strokeMs: Date.now() - t2, ...L.ltSummary(await L.longtasks(owner, pt2)) }
      await owner.evaluate(() => window.__excalidrawAPI.setActiveTool({ type: 'selection' }))
      await L.waitForSynced(owner, 300_000)
      const finalEls = await L.pageElements(owner)
      const finalHead = await L.adminScene(boardId)
      row.finalHeadVsEditor = L.compareElements(finalEls, finalHead.object.elements)
      // Cold open in a fresh context.
      log(`size ${n}: cold open`)
      const live = finalEls.filter((e) => !e.isDeleted).length
      const open = await coldOpen(user, boardId, live, `size-open-${n}`)
      const openedEls = await L.pageElements(open.page)
      row.coldOpen = {
        canvasMs: open.canvasMs,
        elementsMs: open.elementsMs,
        heapMB: open.metrics.heapMB,
        downloadMB: L.mb(open.downloadBytes),
        longtasks: open.lt,
      }
      row.reopenVsEditor = L.compareElements(finalEls, openedEls)
      await open.page.browserContext().close()
      row.storageObjects = (await L.adminObjects(boardId)).length
      {
        const head = await L.adminHead(boardId)
        const referenced = new Set([head.objectPath, ...(await L.adminVersions(boardId)).map((v) => v.objectPath)])
        row.orphanObjects = (await L.adminObjects(boardId)).filter((o) => !referenced.has(o.name)).map((o) => `${o.name.split('/').pop().slice(0, 12)} ${o.created}`)
        row.allEvents = (await L.events(owner, t0)).map((e) => `${Math.round(e.t0 - t0)}..${Math.round((e.t1 ?? e.t0) - t0)} ${e.k}${e.rev ? ' rev' + e.rev : ''}${e.path ? ' ' + e.path.split('/').pop().slice(0, 10) : ''}${e.msg ? ' ' + e.msg : ''}`)
      }
      log(`size ${n}:`, JSON.stringify({ save: row.save.editToCommitMs, gzMB: row.storage.gzMB, open: row.coldOpen.elementsMs, ok: row.reopenVsEditor.identical && row.headVsEditor.identical }))
    } catch (error) {
      row.error = String(error?.stack ?? error).slice(0, 800)
      log(`size ${n} FAILED`, row.error)
      row.failState = await withTimeout(owner
        .evaluate(() => ({ status: window.__boardCoreV2?.status, warnings: window.__coreStress?.warnings.slice(-5), events: window.__coreStress?.events.slice(-5) }))
        .catch((e) => String(e)), 20_000)
      // Fresh page for the next size (the old one may be wedged).
      await L.signIn(owner, user).catch(() => {})
    }
  }
  await owner.browserContext().close()
  return out
}

// ---------------------------------------------------------------- images
async function imagesArea() {
  const count = Number(args.images ?? 20)
  const { user, page: owner } = await userPage('img-owner')
  const { boardId } = await L.createBoard(owner, 'Images')
  await L.openBoard(owner, boardId)
  await L.waitForSynced(owner)
  const before = await L.counters(owner)
  const pt0 = await L.pageNow(owner)
  const t0 = Date.now()
  const files = await addImages(owner, count, 316)
  const addMs = Date.now() - t0
  const commit = await waitCommit(owner, t0, (e) => e.n >= count)
  await L.waitForSynced(owner, 300_000)
  const ev = await L.events(owner, t0)
  const fileUploads = ev.filter((e) => e.k === 'putFile')
  const res = {
    boardId,
    deltaSaves: await L.pageDeltaSaves(owner),
    images: count,
    avgImageKB: L.kb(files.reduce((t, f) => t + f.bytes, 0) / count),
    addMs,
    editToCommitMs: Math.round(commit.t1 - t0),
    fileUploadSpanMs: fileUploads.length ? Math.round(Math.max(...fileUploads.map((e) => e.t1)) - Math.min(...fileUploads.map((e) => e.t0))) : null,
    counters: L.diffCounters(await L.counters(owner), before),
    mainThread: L.ltSummary(await L.longtasks(owner, pt0)),
  }
  const headScene = await L.adminScene(boardId)
  res.head = { gzKB: L.kb(headScene.gzBytes), fileIds: headScene.object.fileIds.length, docBytes: headScene.head._docBytes, pendingDeltas: headScene.pendingDeltas }
  const stored = await L.adminObjects(boardId, 'files')
  res.storedFiles = stored.length
  res.storedFilesMB = L.mb(stored.reduce((t, f) => t + f.size, 0))
  const ids = files.map((f) => f.id)
  res.allStored = ids.every((id) => stored.some((s) => s.name.endsWith(`/${id}`)))
  // Second save must not re-upload images.
  const t1 = Date.now()
  const c1 = await L.counters(owner)
  await owner.evaluate(() => {
    const api = window.__excalidrawAPI
    api.updateScene({
      elements: api.getSceneElementsIncludingDeleted().map((e) => (e.id === 'img-0' ? { ...e, x: e.x + 5, version: e.version + 1, versionNonce: 99 } : e)),
      captureUpdate: 'IMMEDIATELY',
    })
  })
  await waitCommit(owner, t1)
  await L.waitForSynced(owner)
  res.secondSaveFileUploads = (await L.counters(owner)).putFile - c1.putFile
  // Cold open: every image's bytes load and hash to their id.
  const ownerEls = await L.pageElements(owner)
  const open = await coldOpen(user, boardId, count, 'img-open')
  const deadline = Date.now() + 120_000
  let check
  for (;;) {
    check = await verifyImages(open.page, ids)
    if (check.hashOk === ids.length || Date.now() > deadline) break
    await sleep(250)
  }
  res.coldOpen = { canvasMs: open.canvasMs, imagesMs: Date.now() - deadline + 120_000 + open.elementsMs, downloadMB: L.mb((await L.counters(open.page)).getObjectBytes), heapMB: (await L.perfMetrics(open.page)).heapMB }
  res.imageCheck = check
  res.reopenVsEditor = L.compareElements(ownerEls, await L.pageElements(open.page))
  await open.page.browserContext().close()
  await owner.browserContext().close()
  return res
}


// ---------------------------------------------------------------- runner
const ctx = { args, browser, errors, extraBrowsers, log, userPage, state: {} }
const areas = {
  preflight: preflightArea,
  size: sizeArea,
  'size-local': sizeLocalArea,
  images: imagesArea,
  concurrency: concurrencyArea,
  versions: versionsArea,
  live: liveArea,
  rapid: rapidArea,
  'rapid-real': rapidRealArea,
  restore: restoreArea,
}
const needsStorage = new Set(['size', 'images', 'concurrency', 'rapid-real', 'restore'])
if (only.some((a) => needsStorage.has(a)) && !only.includes('preflight')) only.unshift('preflight')
for (const area of only) {
  if (!areas[area]) {
    log(`unknown area ${area}`)
    continue
  }
  if (needsStorage.has(area) && ctx.state.storageBlocked) {
    log(`skip ${area}: client Storage access is blocked on dev (see preflight)`)
    save(area, { area, result: { skipped: 'client Storage access blocked by rules (preflight)' } })
    continue
  }
  log(`=== ${area}`)
  const t0 = Date.now()
  let result
  try {
    result = await areas[area](ctx)
  } catch (error) {
    result = { error: String(error?.stack ?? error).slice(0, 1500) }
    log(`${area} FAILED`, result.error)
  }
  save(area, { area, durationS: Math.round((Date.now() - t0) / 1000), result, pageErrors: errors.splice(0) })
}

await browser.close().catch(() => {})
for (const b of extraBrowsers) await b.close().catch(() => {})
log('done')
process.exit(0)
