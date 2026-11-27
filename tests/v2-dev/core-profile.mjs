// CPU profile of one freedraw stroke on a large local-only board (signed out, no network):
// attributes main-thread self time to source areas (board-core, editor persistence, Excalidraw,
// IndexedDB/structured clone, GC) so stalls can be blamed on the right layer.
//   node tests/v2-dev/core-profile.mjs --n=5000
import * as L from './core-lib.mjs'
import { addMixedElements } from './core-scene-gen.mjs'

const n = Number(process.argv.find((a) => a.startsWith('--n='))?.slice(4) ?? 5000)
const browser = await L.launch()
const page = await L.newSession(browser, 'profile')
await page.goto(`${L.base}/`, { waitUntil: 'domcontentloaded' })
const boardId = await page.evaluate(async () => {
  const { workspaceApi } = await import('/src/features/workspace/workspace-api.ts')
  const project = await workspaceApi.createProject('Profile')
  return (await workspaceApi.createBoard(project.id, 'Profile')).id
})
await L.openBoard(page, boardId)
await addMixedElements(page, n, `p${n}`)
await L.sleep(4000)
await page.bringToFront()
await page.evaluate(() => window.__excalidrawAPI.setActiveTool({ type: 'freedraw' }))
const cdp = await page.createCDPSession()
await cdp.send('Profiler.enable')
await cdp.send('Profiler.setSamplingInterval', { interval: 200 })
await cdp.send('Profiler.start')
const t0 = Date.now()
await page.mouse.move(300, 300)
await page.mouse.down()
for (let s = 0; s < 40; s++) await page.mouse.move(300 + s * 8, 300 + Math.sin(s / 3) * 40)
await page.mouse.up()
const strokeMs = Date.now() - t0
await L.sleep(1500)
const { profile } = await cdp.send('Profiler.stop')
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
  else if (/\/src\//.test(url)) area = 'app-other'
  else if (fn === '(garbage collector)') area = 'gc'
  else if (fn === '(idle)' || fn === '(program)') area = fn
  else if (!url) area = `native:${fn}`
  byArea[area] = (byArea[area] ?? 0) + us
  if (area === 'board-core' || area === 'editor-persistence' || area.startsWith('native'))
    byFn[`${area} ${fn} ${url.split('/').pop()}`] = (byFn[`${area} ${fn} ${url.split('/').pop()}`] ?? 0) + us
}
const ms = (us) => Math.round(us / 1000)
console.log(JSON.stringify({ n, strokeMs, byAreaMs: Object.fromEntries(Object.entries(byArea).sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, ms(v)])) }))
console.log(JSON.stringify(Object.entries(byFn).sort((a, b) => b[1] - a[1]).slice(0, 15).map(([k, v]) => `${ms(v)}ms ${k}`), null, 1))
await browser.close()
process.exit(0)
