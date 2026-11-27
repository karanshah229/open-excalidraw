// Measures how often the editor calls session.saveLocal while drawing freedraw strokes with the
// mouse (1 s strokes, 150 ms gaps), and the gaps between calls (vs the 450 ms save debounce).
import { createTestUser } from './dev-env.mjs'
import * as L from './core-lib.mjs'
const browser = await L.launch()
const page = await L.newSession(browser, 'probe')
await L.signIn(page, await createTestUser('onchange-probe'))
const { boardId } = await L.createBoard(page, 'Probe')
await L.openBoard(page, boardId)
await L.waitForSynced(page)
await page.bringToFront()
await page.evaluate(() => {
  window.__setUserInteracted()
  window.__excalidrawAPI.setActiveTool({ type: 'freedraw' })
  const s = window.__boardCoreV2.session
  const orig = s.saveLocal.bind(s)
  window.__calls = []
  s.saveLocal = (...a) => { window.__calls.push(performance.now()); return orig(...a) }
  const cloud = s.cloud
  const origEnq = cloud.enqueue.bind(cloud)
  window.__enq = []
  cloud.enqueue = (...a) => { window.__enq.push(performance.now()); return origEnq(...a) }
})
const t0 = Date.now()
let strokes = 0
while (Date.now() - t0 < 20_000) {
  const x = 200 + (strokes % 8) * 120
  await page.mouse.move(x, 300)
  await page.mouse.down()
  for (let s = 0; s < 30; s++) await page.mouse.move(x + s * 3, 300 + Math.sin(s / 3) * 20)
  await page.mouse.up()
  strokes++
  await L.sleep(150)
}
const r = await page.evaluate(() => {
  const gaps = (a) => a.slice(1).map((t, i) => t - a[i]).sort((x, y) => x - y)
  const g = gaps(window.__calls)
  const e = gaps(window.__enq)
  const q = (a, p) => (a.length ? Math.round(a[Math.min(a.length - 1, Math.floor(a.length * p))]) : null)
  return { saveLocalCalls: window.__calls.length, enqueueCalls: window.__enq.length, enqueueGapP50: q(e, 0.5), enqueueGapP90: q(e, 0.9), enqueueGapMax: q(e, 1), gapsOver450: e.filter((x) => x > 450).length, saveLocalGapP50: q(g, 0.5) }
})
console.log(JSON.stringify({ strokes, strokeAvgMs: Math.round(20000 / strokes), ...r, commits: (await L.counters(page)).commitOk }))
await browser.close()
process.exit(0)
