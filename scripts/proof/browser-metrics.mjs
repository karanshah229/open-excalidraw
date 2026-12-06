#!/usr/bin/env node
// Web Vitals, runtime and Lighthouse metrics for one board core, measured the same way for
// every ref so old and new can be compared side by side.
//
//   A. "vitals": the measure harness environment (emulators or real dev, `vite preview` of the
//      minified production build with the test hook on, headless Chrome 1440x900). Each repeat
//      is a brand-new browser context (cold cache, no local data). The web-vitals library
//      (attribution build) is injected before any page script runs, next to PerformanceObserver
//      recorders for long tasks and Event Timing entries. Per page:
//        load    TTFB, FCP, LCP, CLS, time to ready, long tasks and Total Blocking Time between
//                FCP and the end of the load (ready + main thread quiet), JS heap (before and
//                after a forced GC), DOM nodes, app bytes downloaded
//        interact real mouse/keyboard input through CDP; INP (web-vitals) over all of them plus
//                the worst interaction latency per interaction kind:
//                board:     draw (3 rectangles), select (click a shape, Ctrl+A), type (text tool),
//                           share dialog, history dialog
//                workspace: search typing, "New board" dialog + typing the name
//   B. "lighthouse": Lighthouse (performance category) on the workspace page and the board page,
//      desktop and mobile presets, each run in a fresh Chrome profile (signed-in user seeded,
//      HTTP cache cleared).
//
// Usage:
//   node scripts/proof/browser-metrics.mjs --label old --ref aa5fa0b [--repeats 5] [--lh-repeats 5]
//   node scripts/proof/browser-metrics.mjs --label new                 (working tree)
//   node scripts/proof/browser-metrics.mjs --label new-dev --target dev --skip-lighthouse
// Options: --skip-vitals, --skip-lighthouse, --skip-build, --board-elements <n>, --lh-presets desktop,mobile,
//          --lh-throttling simulate|devtools
// Output: docs/rework/metrics/proof-vitals-<label>-<date>.json (full Lighthouse reports go to
// .system_generated/proof/lhr/<label>/, git-ignored).
import fs from 'node:fs/promises'
import { gzipSync } from 'node:zlib'
import { resolve } from 'node:path'
import puppeteer from 'puppeteer-core'
import { CHROME_PATH } from '../measure/lib/paths.mjs'
import { sleep } from '../measure/lib/proc.mjs'
import { summarize, median } from '../measure/lib/stats.mjs'
import {
  parseArgs,
  acquireLock,
  selectSource,
  startLoadSampler,
  cpuBusyOver,
  describeMachine,
  today,
  writeProofJson,
  PROOF_WORK,
} from './lib/common.mjs'
import { loadLighthouse, loadDesktopConfig, webVitalsSource, toolVersion } from './lib/tools.mjs'

const args = parseArgs(process.argv.slice(2), {
  label: '',
  ref: '',
  target: 'emulators',
  repeats: 5,
  lhRepeats: 5,
  lhPresets: 'desktop,mobile',
  // Lighthouse throttling: 'simulate' (Lighthouse's default, a model) or 'devtools' (applied to the
  // real page). The model cannot see past a long-lived Firestore channel (traces run to the 45 s cap).
  lhThrottling: 'simulate',
  skipVitals: false,
  skipLighthouse: false,
  skipBuild: false,
  boardElements: 300,
})
if (!args.label) throw new Error('--label is required')
if (!['emulators', 'dev'].includes(args.target)) throw new Error('--target must be emulators or dev')
if (!['simulate', 'devtools'].includes(args.lhThrottling)) throw new Error('--lh-throttling must be simulate or devtools')
const log = (...m) => console.log(...m)

// ---------------------------------------------------------------------------------------------
// In-page recorders (installed before any app script).

function recorderBootstrap() {
  if (window.top !== window || window.__proof) return
  const p = (window.__proof = { vitals: {}, longTasks: [], events: [], marks: [] })
  const rec = (m) => {
    const a = m.attribution || {}
    p.vitals[m.name] = {
      value: m.value,
      rating: m.rating,
      ...(m.name === 'INP' && {
        target: a.interactionTarget,
        type: a.interactionType,
        inputDelay: a.inputDelay,
        processing: a.processingDuration,
        presentation: a.presentationDelay,
      }),
      ...(m.name === 'LCP' && {
        element: a.target,
        resourceLoadDelay: a.resourceLoadDelay,
        renderDelay: a.elementRenderDelay,
      }),
      ...(m.name === 'CLS' && { largestShiftTarget: a.largestShiftTarget }),
    }
  }
  const all = { reportAllChanges: true }
  const wv = webVitals
  wv.onTTFB(rec, all)
  wv.onFCP(rec, all)
  wv.onLCP(rec, all)
  wv.onCLS(rec, all)
  wv.onINP(rec, { reportAllChanges: true, durationThreshold: 16 })
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) p.longTasks.push({ s: e.startTime, d: e.duration })
    }).observe({ type: 'longtask', buffered: true })
  } catch {
    /* unsupported */
  }
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries())
        p.events.push({
          name: e.name,
          s: e.startTime,
          d: e.duration,
          id: e.interactionId || 0,
          delay: e.processingStart - e.startTime,
          proc: e.processingEnd - e.processingStart,
        })
    }).observe({ type: 'event', buffered: true, durationThreshold: 16 })
  } catch {
    /* unsupported */
  }
}

async function installRecorders(page) {
  await page.evaluateOnNewDocument(`${webVitalsSource()}\n;(${recorderBootstrap.toString()})();`)
}

const mark = (page, name) => page.evaluate((n) => window.__proof?.marks.push({ name: n, t: performance.now() }), name)
const readProof = (page) => page.evaluate(() => JSON.parse(JSON.stringify(window.__proof ?? null)))

/** Wait until the main thread had no long task for `quietMs` (max `maxMs`). */
async function waitMainThreadQuiet(page, { quietMs = 1000, maxMs = 10_000 } = {}) {
  const until = Date.now() + maxMs
  while (Date.now() < until) {
    const idleFor = await page.evaluate(() => {
      const last = window.__proof?.longTasks.at(-1)
      return last ? performance.now() - (last.s + last.d) : performance.now()
    })
    if (idleFor >= quietMs) return true
    await sleep(Math.max(100, quietMs - idleFor))
  }
  return false
}

/**
 * CDP Performance counters (ScriptDuration, TaskDuration, layouts) count from the moment the
 * domain is enabled, so enable it before navigation and keep the session for the page's life.
 */
async function startPerfCounters(page) {
  const cdp = await page.createCDPSession()
  await cdp.send('Performance.enable', { timeDomain: 'timeTicks' })
  return cdp
}

async function heapMetrics(page, cdp) {
  const own = !cdp
  if (own) cdp = await startPerfCounters(page)
  try {
    const read = async () =>
      Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]))
    const before = await read()
    await cdp.send('HeapProfiler.collectGarbage')
    const after = await read()
    return {
      jsHeapUsedMb: Number((before.JSHeapUsedSize / 2 ** 20).toFixed(1)),
      jsHeapUsedAfterGcMb: Number((after.JSHeapUsedSize / 2 ** 20).toFixed(1)),
      jsHeapTotalMb: Number((after.JSHeapTotalSize / 2 ** 20).toFixed(1)),
      domNodes: after.Nodes,
      jsEventListeners: after.JSEventListeners,
      scriptDurationS: Number(after.ScriptDuration.toFixed(3)),
      taskDurationS: Number(after.TaskDuration.toFixed(3)),
      layoutCount: after.LayoutCount,
      recalcStyleCount: after.RecalcStyleCount,
    }
  } finally {
    if (own) await cdp.detach().catch(() => {})
  }
}

const tbt = (tasks) => tasks.reduce((t, x) => t + Math.max(0, x.d - 50), 0)

/** Load metrics from the recorder state at the end of the load window. */
function loadMetrics(proof, loadEnd) {
  const fcp = proof.vitals.FCP?.value ?? 0
  const loadTasks = proof.longTasks.filter((x) => x.s < loadEnd)
  return {
    ttfbMs: proof.vitals.TTFB?.value ?? null,
    fcpMs: proof.vitals.FCP?.value ?? null,
    lcpMs: proof.vitals.LCP?.value ?? null,
    lcpElement: proof.vitals.LCP?.element ?? null,
    clsLoad: proof.vitals.CLS?.value ?? 0,
    longTasksLoad: loadTasks.length,
    longTaskMsLoad: Math.round(loadTasks.reduce((t, x) => t + x.d, 0)),
    longestTaskMsLoad: Math.round(Math.max(0, ...loadTasks.map((x) => x.d))),
    // Lighthouse-style TBT: blocking time of long tasks after FCP, here until the load ended.
    tbtLoadMs: Math.round(tbt(loadTasks.filter((x) => x.s >= fcp))),
  }
}

/** Interaction latencies (Event Timing, grouped by interactionId) per marked phase. */
function interactionMetrics(proof, phases) {
  const groups = new Map()
  for (const e of proof.events) {
    if (!e.id) continue
    const g = groups.get(e.id) ?? { s: e.s, d: 0, names: new Set() }
    g.s = Math.min(g.s, e.s)
    g.d = Math.max(g.d, e.d)
    g.names.add(e.name)
    groups.set(e.id, g)
  }
  const marks = proof.marks
  const phaseOf = (t) => {
    let current = null
    for (const m of marks) if (m.t <= t) current = m.name
    return current
  }
  const byPhase = {}
  for (const g of groups.values()) {
    const ph = phaseOf(g.s)
    if (!ph || !phases.includes(ph)) continue
    ;(byPhase[ph] ??= []).push(g.d)
  }
  const start = marks.find((m) => m.name === phases[0])?.t ?? Infinity
  const tasks = proof.longTasks.filter((x) => x.s >= start)
  return {
    inpMs: proof.vitals.INP?.value ?? null,
    inpTarget: proof.vitals.INP?.target ?? null,
    inpType: proof.vitals.INP?.type ?? null,
    interactions: [...groups.values()].filter((g) => g.s >= start).length,
    clsFinal: proof.vitals.CLS?.value ?? 0,
    perKind: Object.fromEntries(
      phases.map((ph) => [
        ph,
        { count: byPhase[ph]?.length ?? 0, worstMs: byPhase[ph] ? Math.max(...byPhase[ph]) : null },
      ]),
    ),
    longTasksInteract: tasks.length,
    tbtInteractMs: Math.round(tbt(tasks)),
  }
}

// ---------------------------------------------------------------------------------------------
// Interactions (real input; element.click() would not produce Event Timing entries).

async function clickByText(page, text, selector = 'button') {
  const handles = await page.$$(selector)
  for (const h of handles) {
    const t = await h.evaluate((el) => el.textContent.trim())
    if (t === text) return h.click()
  }
  throw new Error(`no ${selector} with text "${text}"`)
}

async function closeDialog(page, selector, closeSelector) {
  await page.keyboard.press('Escape')
  try {
    await page.waitForFunction((s) => !document.querySelector(s), { timeout: 5000 }, selector)
  } catch {
    if (closeSelector && (await page.$(closeSelector))) await page.click(closeSelector)
    await page.waitForFunction((s) => !document.querySelector(s), { timeout: 15_000 }, selector)
  }
}

async function boardInteractions(page, editor) {
  const timings = {}
  const t = async (name, fn) => {
    await mark(page, name)
    const t0 = Date.now()
    await fn()
    timings[name] = Date.now() - t0
    await sleep(600)
  }
  const drawn = []
  await t('draw', async () => {
    for (let i = 0; i < 3; i++) {
      const r = await editor.drawRectangle(page, 7 + i * 3)
      drawn.push(r)
      await sleep(250)
    }
  })
  await t('select', async () => {
    // Click the top edge of the last drawn rectangle (stroke hit), then select all.
    const box = await page.evaluate((id) => {
      const e = window.__excalidrawAPI.getSceneElements().find((x) => x.id === id)
      const s = window.__excalidrawAPI.getAppState()
      if (!e) return null
      const z = s.zoom.value
      const left = (e.x + s.scrollX) * z + s.offsetLeft
      const top = (e.y + s.scrollY) * z + s.offsetTop
      return { x: left + (e.width * z) / 2, y: top }
    }, drawn.at(-1)?.id)
    await page.keyboard.press('Escape')
    if (box) await page.mouse.click(box.x, box.y)
    await sleep(300)
    await page.keyboard.down('Control')
    await page.keyboard.press('a')
    await page.keyboard.up('Control')
    await sleep(300)
    await page.keyboard.press('Escape')
  })
  await t('type', async () => {
    await page.keyboard.press('t')
    await page.mouse.click(editor.DRAW_AREA.x0 + 40, editor.DRAW_AREA.y1 - 40)
    await sleep(200)
    await page.keyboard.type('Proof text 123', { delay: 40 })
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
  })
  await t('shareDialog', async () => {
    await page.click('.header-share-btn')
    await page.waitForSelector('[aria-label="General access setting"]', { timeout: 30_000 })
    await sleep(300)
    await closeDialog(page, '[aria-label="General access setting"]', '.google-share-done-btn')
  })
  await t('historyDialog', async () => {
    await page.waitForSelector('[data-testid="board-history-open"]:not(:disabled)', { timeout: 60_000 })
    await page.click('[data-testid="board-history-open"]')
    await page.waitForSelector('[data-testid="board-history-dialog"]', { timeout: 30_000 })
    await sleep(500)
    await closeDialog(page, '[data-testid="board-history-dialog"]', '[aria-label="Close board history"]')
  })
  await mark(page, 'end')
  return timings
}
const BOARD_PHASES = ['draw', 'select', 'type', 'shareDialog', 'historyDialog']

async function workspaceInteractions(page) {
  const timings = {}
  const t = async (name, fn) => {
    await mark(page, name)
    const t0 = Date.now()
    await fn()
    timings[name] = Date.now() - t0
    await sleep(600)
  }
  await t('search', async () => {
    // The filters (with the search box) render once the project list has loaded; on real
    // Firebase that can come after the "New board" button.
    const box = await page.waitForSelector('input[placeholder="Search boards"]', { timeout: 30_000 }).catch(() => null)
    if (!box) {
      timings.searchSkipped = true
      return
    }
    await box.click()
    await page.keyboard.type('proof', { delay: 60 })
    await sleep(300)
    for (let i = 0; i < 5; i++) await page.keyboard.press('Backspace')
  })
  await t('newBoardDialog', async () => {
    await clickByText(page, 'New board')
    await page.waitForSelector('#board-name-input', { timeout: 30_000 })
    await page.click('#board-name-input')
    await page.keyboard.type('Proof board', { delay: 40 })
    await closeDialog(page, '#board-name-input')
  })
  await mark(page, 'end')
  return timings
}
const WORKSPACE_PHASES = ['search', 'newBoardDialog']

// ---------------------------------------------------------------------------------------------

async function measurePage(env, owner, kind, url, expectedElements, harness) {
  const session = await harness.openSession(env, { user: owner, label: `vitals-${kind}` })
  try {
    await installRecorders(session.page)
    await session.page.bringToFront()
    const perf = await startPerfCounters(session.page)
    const netMark = session.net.mark()
    const t0 = Date.now()
    await session.page.goto(url, { waitUntil: 'domcontentloaded' })
    if (kind === 'board') await harness.editor.waitCanvasReady(session.page, { minElements: expectedElements })
    else
      await session.page.waitForFunction(
        () => [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'New board'),
        { timeout: 90_000, polling: 50 },
      )
    const readyMs = Date.now() - t0
    const quiet = await waitMainThreadQuiet(session.page)
    const loadEnd = await session.page.evaluate(() => performance.now())
    const loadProof = await readProof(session.page)
    const load = { readyMs, mainThreadQuiet: quiet, ...loadMetrics(loadProof, loadEnd) }
    const net = session.net.summary(netMark)
    load.appKbDown = Math.round((net.byCategory.app?.bytesDown ?? 0) / 1024)
    load.appRequests = net.byCategory.app?.requests ?? 0
    load.backendKbDown = Math.round(net.backend.bytesDown / 1024)
    load.backendRequests = net.backend.requests
    const heapLoad = await heapMetrics(session.page, perf)
    const timings =
      kind === 'board'
        ? await boardInteractions(session.page, harness.editor)
        : await workspaceInteractions(session.page)
    await sleep(1000)
    const proof = await readProof(session.page)
    const interact = interactionMetrics(proof, kind === 'board' ? BOARD_PHASES : WORKSPACE_PHASES)
    const heapAfter = await heapMetrics(session.page, perf)
    return {
      load,
      heapLoad,
      interact,
      heapAfterInteract: heapAfter,
      actionWallMs: timings,
      errors: session.errors.slice(0, 5),
    }
  } finally {
    await session.close()
  }
}

// ---------------------------------------------------------------------------------------------
// Lighthouse

const LH_AUDITS = [
  'first-contentful-paint',
  'largest-contentful-paint',
  'total-blocking-time',
  'cumulative-layout-shift',
  'speed-index',
  'interactive',
  'max-potential-fid',
  'server-response-time',
  'bootup-time',
  'mainthread-work-breakdown',
  'total-byte-weight',
  'dom-size',
  'unused-javascript',
]

async function lighthouseRun({ url, appUrl, user, preset, seedUser, label, index }) {
  const lighthouse = await loadLighthouse()
  const config = preset === 'desktop' ? await loadDesktopConfig() : undefined
  await fs.mkdir(PROOF_WORK, { recursive: true })
  const userDataDir = await fs.mkdtemp(resolve(PROOF_WORK, 'lh-profile-'))
  const browser = await puppeteer.launch({
    executablePath: CHROME_PATH,
    headless: true,
    userDataDir,
    args: ['--no-first-run', '--no-default-browser-check'],
  })
  try {
    const port = Number(new URL(browser.wsEndpoint()).port)
    if (user) {
      if (user.ensureFresh) await user.ensureFresh()
      const page = await browser.newPage()
      await seedUser(page, appUrl, user)
      const cdp = await page.createCDPSession()
      await cdp.send('Network.clearBrowserCache')
      await cdp.detach()
      await page.goto('about:blank')
      await page.close()
    }
    const result = await lighthouse(
      url,
      {
        port,
        output: 'json',
        logLevel: 'error',
        onlyCategories: ['performance'],
        disableStorageReset: true,
        throttlingMethod: args.lhThrottling,
      },
      config,
    )
    const lhr = result.lhr
    const dir = resolve(PROOF_WORK, 'lhr', label)
    await fs.mkdir(dir, { recursive: true })
    const page = new URL(url).pathname.startsWith('/boards/') ? 'board' : 'workspace'
    await fs.writeFile(resolve(dir, `${page}-${preset}-${index}.json.gz`), gzipSync(JSON.stringify(lhr)))
    const audits = {}
    for (const id of LH_AUDITS) {
      const a = lhr.audits[id]
      if (!a) continue
      audits[id] = a.numericValue ?? a.details?.overallSavingsBytes ?? null
      if (id === 'unused-javascript') audits[id] = a.details?.overallSavingsBytes ?? a.numericValue ?? null
    }
    audits['network-requests'] = lhr.audits['network-requests']?.details?.items?.length ?? null
    audits['long-tasks'] = lhr.audits['long-tasks']?.details?.items?.length ?? null
    return {
      score: lhr.categories.performance.score === null ? null : Math.round(lhr.categories.performance.score * 100),
      audits,
      runtimeError: lhr.runtimeError?.code ?? null,
      warnings: (lhr.runWarnings ?? []).map((w) => String(w).slice(0, 200)),
      lighthouseVersion: lhr.lighthouseVersion,
    }
  } finally {
    await browser.close().catch(() => {})
    await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {})
  }
}

function medianLighthouse(runs) {
  const ok = runs.filter((r) => !r.failed && r.score !== null)
  const keys = new Set(ok.flatMap((r) => Object.keys(r.audits)))
  return {
    runsOk: ok.length,
    runsFailed: runs.length - ok.length,
    score: median(ok.map((r) => r.score)),
    audits: Object.fromEntries([...keys].map((k) => [k, median(ok.map((r) => r.audits[k]))])),
  }
}

function medianVitals(runs) {
  const ok = runs.filter((r) => !r.failed)
  const pick = (fn) => summarize(ok.map(fn).filter((v) => typeof v === 'number'))
  const kinds = new Set(ok.flatMap((r) => Object.keys(r.interact.perKind)))
  return {
    runsOk: ok.length,
    runsFailed: runs.length - ok.length,
    readyMs: pick((r) => r.load.readyMs),
    ttfbMs: pick((r) => r.load.ttfbMs),
    fcpMs: pick((r) => r.load.fcpMs),
    lcpMs: pick((r) => r.load.lcpMs),
    clsLoad: pick((r) => r.load.clsLoad),
    clsFinal: pick((r) => r.interact.clsFinal),
    tbtLoadMs: pick((r) => r.load.tbtLoadMs),
    longTasksLoad: pick((r) => r.load.longTasksLoad),
    longTaskMsLoad: pick((r) => r.load.longTaskMsLoad),
    longestTaskMsLoad: pick((r) => r.load.longestTaskMsLoad),
    inpMs: pick((r) => r.interact.inpMs),
    tbtInteractMs: pick((r) => r.interact.tbtInteractMs),
    longTasksInteract: pick((r) => r.interact.longTasksInteract),
    interactionWorstMsByKind: Object.fromEntries(
      [...kinds].map((k) => [k, pick((r) => r.interact.perKind[k]?.worstMs)]),
    ),
    jsHeapUsedMbLoad: pick((r) => r.heapLoad.jsHeapUsedMb),
    jsHeapUsedAfterGcMbLoad: pick((r) => r.heapLoad.jsHeapUsedAfterGcMb),
    jsHeapUsedAfterGcMbInteract: pick((r) => r.heapAfterInteract.jsHeapUsedAfterGcMb),
    domNodesLoad: pick((r) => r.heapLoad.domNodes),
    scriptDurationSLoad: pick((r) => r.heapLoad.scriptDurationS),
    taskDurationSLoad: pick((r) => r.heapLoad.taskDurationS),
    scriptDurationSTotal: pick((r) => r.heapAfterInteract.scriptDurationS),
    appKbDown: pick((r) => r.load.appKbDown),
    appRequests: pick((r) => r.load.appRequests),
    backendKbDown: pick((r) => r.load.backendKbDown),
    backendRequests: pick((r) => r.load.backendRequests),
  }
}

// ---------------------------------------------------------------------------------------------

const started = Date.now()
const sourceInfo = await selectSource(args.ref || null, log)
// Import the harness only after the source root is selected (paths are resolved lazily anyway).
const { startEnvironment } = await import('../measure/runtime/environment.mjs')
const { startDevEnvironment } = await import('../measure/runtime/dev-target.mjs')
const { createEmulatorUser, seedSignedInUser } = await import('../measure/runtime/adapters/auth.mjs')
const { openSession } = await import('../measure/runtime/session.mjs')
const editor = await import('../measure/runtime/adapters/editor.mjs')
const { ownerOnNewBoard, measureSave } = await import('../measure/runtime/scenarios/helpers.mjs')
const harness = { openSession, editor }

const idleBeforePct = await cpuBusyOver(5000)
const load = startLoadSampler()
const releaseEmu = args.target === 'emulators' ? await acquireLock('emulators', { log }) : null
let releasePort = null
const out = {
  kind: 'proof-vitals',
  label: args.label,
  date: today(),
  target: args.target,
  ...sourceInfo,
  options: args,
  machine: await describeMachine(),
  tools: { lighthouse: toolVersion('lighthouse'), webVitals: toolVersion('web-vitals') },
  machineCpuBusyPctBeforeRun: idleBeforePct,
}
let env
try {
  env =
    args.target === 'dev'
      ? await startDevEnvironment({ log, skipBuild: args.skipBuild })
      : await startEnvironment({ log, skipBuild: args.skipBuild })
  if (args.target === 'dev')
    releasePort = await acquireLock(`dev-port-${new URL(env.appUrl).port}`, { log, maxWaitMs: 0 })
  const owner = env.createOwner
    ? await env.createOwner()
    : await createEmulatorUser(env.authUrl, {
        email: `proof-owner-${Date.now()}@example.com`,
        displayName: 'Proof Owner',
      })
  const ctx = { env, owner, log, repeats: 1 }

  // Fixture: one board with N generated elements, saved to the cloud.
  log(`[vitals] fixture board with ${args.boardElements} elements`)
  // The first saves after the emulators start hit cold function workers; the old core can then
  // end in "Sync failed" (the measure harness has a warm-up pass for the same reason). Retry.
  let created
  out.fixtureAttempts = []
  for (let attempt = 1; !created; attempt++) {
    try {
      created = await ownerOnNewBoard(ctx, 'Proof vitals')
      out.fixtureAttempts.push({ attempt, ok: true })
    } catch (error) {
      out.fixtureAttempts.push({ attempt, ok: false, error: error.message.split('\n')[0] })
      log(`[vitals] fixture attempt ${attempt} failed: ${error.message.split('\n')[0]}`)
      if (attempt >= 3) throw error
    }
  }
  const { session: fixture, boardId } = created
  await measureSave(ctx, fixture, () => editor.addGeneratedElements(fixture.page, args.boardElements, 'proof'), {
    inventory: false,
  })
  const expected = (await editor.sceneSnapshot(fixture.page)).ids.length
  await fixture.close()
  const boardUrl = editor.boardUrl(env.appUrl, boardId)
  const workspaceUrl = `${env.appUrl}/`
  out.fixture = { boardElements: expected }

  if (!args.skipVitals) {
    // Warm-up: one unmeasured pass of each page (cold function workers, emulator JIT).
    log('[vitals] warm-up (unmeasured)')
    for (const [kind, url] of [
      ['workspace', workspaceUrl],
      ['board', boardUrl],
    ])
      await measurePage(env, owner, kind, url, expected, harness).catch((e) =>
        log(`  warm-up ${kind} failed: ${e.message.split('\n')[0]}`),
      )
    const runs = { workspace: [], board: [] }
    for (let i = 0; i < args.repeats; i++)
      for (const [kind, url] of [
        ['workspace', workspaceUrl],
        ['board', boardUrl],
      ]) {
        const t = Date.now()
        try {
          const r = await measurePage(env, owner, kind, url, expected, harness)
          r.machineLoad = load.summary(t)
          runs[kind].push(r)
          log(
            `[vitals] ${kind} #${i + 1}: ready ${r.load.readyMs} ms, FCP ${Math.round(r.load.fcpMs)} ms, LCP ${Math.round(r.load.lcpMs)} ms, TBT ${r.load.tbtLoadMs} ms, INP ${r.interact.inpMs} ms, heap ${r.heapLoad.jsHeapUsedAfterGcMb} MB`,
          )
        } catch (error) {
          log(`[vitals] ${kind} #${i + 1} FAILED: ${error.message.split('\n')[0]}`)
          runs[kind].push({ failed: true, error: error.message.split('\n')[0] })
        }
      }
    out.vitals = {
      workspace: { median: medianVitals(runs.workspace), runs: runs.workspace },
      board: { median: medianVitals(runs.board), runs: runs.board },
    }
  }

  if (!args.skipLighthouse) {
    const presets = args.lhPresets.split(',')
    const lh = {}
    for (let i = 0; i < args.lhRepeats; i++)
      for (const preset of presets)
        for (const [page, url] of [
          ['workspace', workspaceUrl],
          ['board', boardUrl],
        ]) {
          const key = `${page}-${preset}`
          lh[key] ??= []
          const t = Date.now()
          try {
            const r = await lighthouseRun({
              url,
              appUrl: env.appUrl,
              user: owner,
              preset,
              seedUser: seedSignedInUser,
              label: args.label,
              index: i + 1,
            })
            r.machineLoad = load.summary(t)
            lh[key].push(r)
            const a = r.audits
            log(
              `[lighthouse] ${key} #${i + 1}: score ${r.score}, FCP ${Math.round(a['first-contentful-paint'])} ms, LCP ${Math.round(a['largest-contentful-paint'])} ms, TBT ${Math.round(a['total-blocking-time'])} ms, CLS ${a['cumulative-layout-shift']?.toFixed(3)}${r.runtimeError ? ` (${r.runtimeError})` : ''}`,
            )
          } catch (error) {
            log(`[lighthouse] ${key} #${i + 1} FAILED: ${error.message.split('\n')[0]}`)
            lh[key].push({ failed: true, error: error.message.split('\n')[0] })
          }
        }
    out.lighthouse = Object.fromEntries(
      Object.entries(lh).map(([k, runs]) => [k, { median: medianLighthouse(runs), runs }]),
    )
  }
} finally {
  await env?.stop().catch(() => {})
  await releasePort?.()
  await releaseEmu?.()
  load.stop()
}
out.machineLoad = load.summary(started)
out.durationMs = Date.now() - started
const file = await writeProofJson(`proof-vitals-${args.label}-${out.date}.json`, out)
log(`Wrote ${file} (${Math.round(out.durationMs / 1000)} s)`)
process.exit(0)
