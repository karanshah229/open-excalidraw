// CPU profile of a cold open of a TEST board as its owner in a fresh context: main-thread self time
// by source area and the top functions, plus the long tasks from navigation to all elements shown.
//   node tests/v2-dev/core-open-profile.mjs <boardId>
// Read-only on the board (opening writes nothing, B02). Same environment as core-stress.mjs.
import { devAdmin } from './dev-env.mjs'
import * as L from './core-lib.mjs'

const [boardId] = process.argv.slice(2)
const head = await L.adminHead(boardId) // refuses non-test boards
const { auth } = devAdmin()
const user = { uid: head.ownerId, token: () => auth.createCustomToken(head.ownerId) }
const browser = await L.launch()
const page = await L.newSession(browser, 'open-profile')
await L.signIn(page, user)
const cdp = await page.createCDPSession()
await cdp.send('Profiler.enable')
await cdp.send('Profiler.setSamplingInterval', { interval: 500 })
await cdp.send('Profiler.start')
const t0 = Date.now()
await page.goto(`${L.base}/boards/${boardId}`, { waitUntil: 'domcontentloaded', timeout: 600_000 })
await L.waitForCanvas(page, 600_000)
const canvasMs = Date.now() - t0
await page.waitForFunction((n) => window.__excalidrawAPI.getSceneElementsIncludingDeleted().length >= n, { timeout: 600_000, polling: 100 }, head.elementCount)
const elementsMs = Date.now() - t0
await L.sleep(1000)
const { profile } = await cdp.send('Profiler.stop')
const lt = await L.longtasks(page)
const dt = new Map()
profile.samples.forEach((id, i) => dt.set(id, (dt.get(id) ?? 0) + (profile.timeDeltas[i] ?? 0)))
const byArea = {}
const byFn = {}
for (const node of profile.nodes) {
  const us = dt.get(node.id) ?? 0
  if (!us) continue
  const url = node.callFrame.url
  const fn = node.callFrame.functionName || '(anon)'
  let area = 'other'
  if (/board-core\//.test(url)) area = 'board-core'
  else if (/editor\/persistence\//.test(url)) area = 'editor-persistence'
  else if (/excalidraw/i.test(url)) area = 'excalidraw'
  else if (/firebase/i.test(url)) area = 'firebase'
  else if (/\/src\//.test(url)) area = 'app-other'
  else if (fn === '(garbage collector)') area = 'gc'
  else if (fn === '(idle)' || fn === '(program)') area = fn
  else if (!url) area = `native:${fn}`
  byArea[area] = (byArea[area] ?? 0) + us
  if (area !== '(idle)') {
    const key = `${area} ${fn} ${url.split('/').pop().split('?')[0]}:${node.callFrame.lineNumber + 1}`
    byFn[key] = (byFn[key] ?? 0) + us
  }
}
const ms = (us) => Math.round(us / 1000)
console.log(JSON.stringify({ boardId, elements: head.elementCount, canvasMs, elementsMs, longtasks: L.ltSummary(lt), longest: lt.map(([, d]) => Math.round(d)).sort((a, b) => b - a).slice(0, 6) }))
console.log(JSON.stringify(Object.fromEntries(Object.entries(byArea).sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, ms(v)]))))
console.log(Object.entries(byFn).sort((a, b) => b[1] - a[1]).slice(0, 25).map(([k, v]) => `${ms(v)}ms ${k}`).join('\n'))
await browser.close()
process.exit(0)
