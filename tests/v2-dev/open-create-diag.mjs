// Diagnostic for `--target dev`: where do "create -> canvas ready" and "open -> canvas ready"
// spend their time on real Firebase? Times the create-board UI steps (button, dialog, submit,
// URL, canvas) and, for an open, the in-page milestones (session created, session loaded,
// canvas holds the elements), with every backend request including the RTDB WebSocket frames.
// Usage: node tests/v2-dev/open-create-diag.mjs [--skip-build] [--runs N]
import { startDevEnvironment } from '../../scripts/measure/runtime/dev-target.mjs'
import { openSession } from '../../scripts/measure/runtime/session.mjs'
import { waitSettledSynced } from '../../scripts/measure/runtime/observe.mjs'
import {
  openWorkspace,
  waitCanvasReady,
  drawRectangle,
  addGeneratedElements,
  boardUrl,
} from '../../scripts/measure/runtime/adapters/editor.mjs'

const runs = Number(process.argv[process.argv.indexOf('--runs') + 1]) || 2

/** RTDB frame summary: action and path only (an auth frame carries a token; never print it). */
function wsAction(payload) {
  try {
    const frame = JSON.parse(String(payload))
    const action = frame?.d?.a ?? frame?.t
    return action === 'auth'
      ? 'auth'
      : `${action} ${String(frame?.d?.b?.p ?? '').replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, 'ID')}`
  } catch {
    return '(frame)'
  }
}

/** Backend requests (HTTP via the classifier, RTDB as WebSocket frames) relative to a mark. */
async function traceRequests(page, classify) {
  const rows = []
  page.on('request', (r) => {
    const c = classify(r.url())
    if (c.category === 'app' || c.category === 'other' || r.method() === 'OPTIONS') return
    rows.push({ t: Date.now(), name: `${c.category} ${c.name}` })
  })
  const cdp = await page.target().createCDPSession()
  await cdp.send('Network.enable')
  cdp.on('Network.webSocketCreated', (e) => rows.push({ t: Date.now(), name: `ws open ${new URL(e.url).host}` }))
  cdp.on('Network.webSocketFrameSent', (e) =>
    rows.push({ t: Date.now(), name: `ws send ${wsAction(e.response.payloadData)}` }),
  )
  return (since) => rows.filter((x) => x.t >= since - 100).map((r) => `  ${String(r.t - since).padStart(6)} ${r.name}`)
}

/** In-page milestones: first time the v2 session exists, is loaded, and the canvas has `min` elements. */
const installMilestones = (page, min) =>
  page.evaluateOnNewDocument((minimum) => {
    const marks = (window.__openMarks = {})
    const tick = () => {
      const core = window.__boardCoreV2
      if (core?.session && !marks.session) marks.session = Date.now()
      if (core?.status && core.status.kind !== 'loading' && !marks.loaded) marks.loaded = Date.now()
      const api = window.__excalidrawAPI
      if (api && !marks.api) marks.api = Date.now()
      if (api && api.getSceneElements().length >= minimum && !marks.canvas) marks.canvas = Date.now()
      if (!marks.canvas) requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  }, min)

const env = await startDevEnvironment({ skipBuild: process.argv.includes('--skip-build') })
try {
  const owner = await env.createOwner()
  let boardId = null
  for (let run = 0; run < runs; run++) {
    const s = await openSession(env, { user: owner })
    const trace = await traceRequests(s.page, env.classify)
    await openWorkspace(s.page, env.appUrl)
    const t0 = Date.now()
    const marks = []
    const mark = (label) => marks.push([label, Date.now() - t0])
    await s.page.waitForFunction(
      () => [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'New board' && !b.disabled),
      { timeout: 60_000 },
    )
    mark('button enabled')
    await s.page.evaluate(() =>
      [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'New board' && !b.disabled).click(),
    )
    await s.page.waitForSelector('#board-name-input')
    mark('dialog open')
    await s.page.type('#board-name-input', `Diag ${run}`)
    await s.page.click('.modal-btn-create')
    await s.page.waitForFunction(() => location.pathname.startsWith('/boards/'), { timeout: 60_000 })
    mark('url')
    await waitCanvasReady(s.page)
    mark('canvas ready')
    console.log(`create ${run}: ${marks.map(([l, t]) => `${l} ${t}`).join(' | ')}`)
    console.log(trace(t0).join('\n'))
    if (!boardId) {
      boardId = new URL(s.page.url()).pathname.split('/').pop()
      const { upAt } = await drawRectangle(s.page, 0)
      await waitSettledSynced(s, upAt)
      await addGeneratedElements(s.page, 300, 'dg')
      await waitSettledSynced(s, Date.now())
    }
    await s.close()
  }
  for (let run = 0; run < runs; run++) {
    const v = await openSession(env, { user: owner })
    await installMilestones(v.page, 301)
    const trace = await traceRequests(v.page, env.classify)
    for (const label of ['cold open', 'warm reload']) {
      const t1 = Date.now()
      if (label === 'cold open') await v.page.goto(boardUrl(env.appUrl, boardId), { waitUntil: 'domcontentloaded' })
      else await v.page.reload({ waitUntil: 'domcontentloaded' })
      await waitCanvasReady(v.page, { minElements: 301 })
      const m = await v.page.evaluate(() => window.__openMarks)
      const rel = (k) => (m[k] ? m[k] - t1 : '-')
      console.log(
        `${label} ${run}: ${Date.now() - t1} ms | session ${rel('session')} | loaded ${rel('loaded')} | api ${rel('api')} | canvas ${rel('canvas')}`,
      )
      console.log(trace(t1).join('\n'))
    }
    await v.close()
  }
} finally {
  await env.stop()
}
process.exit(0)
