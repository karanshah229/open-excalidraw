// Diagnoses a slow/hung cold open: opens a TEST board as its owner in a fresh context and
// logs status, loading flag, element count, downloads, heap and board-core warnings every 5 s.
//   node tests/v2-dev/core-open-diag.mjs <boardId> [seconds]
import { devAdmin } from './dev-env.mjs'
import * as L from './core-lib.mjs'

const [boardId, secs = '240'] = process.argv.slice(2)
const head = await L.adminHead(boardId) // refuses non-test boards
const { auth } = devAdmin()
const user = { uid: head.ownerId, token: () => auth.createCustomToken(head.ownerId) }
console.log(`head rev ${head.revision} elements ${head.elementCount} gz ${L.mb(head.sizeBytes)} MB`)
const browser = await L.launch()
const page = await L.newSession(browser, 'diag')
page.on('console', (m) => {
  if (/error|board-core/i.test(m.text())) console.log(`  console.${m.type()}: ${m.text().slice(0, 250)}`)
})
await L.signIn(page, user)
const t0 = Date.now()
await page.goto(`${L.base}/boards/${boardId}`, { waitUntil: 'domcontentloaded', timeout: 120_000 })
const deadline = t0 + Number(secs) * 1000
while (Date.now() < deadline) {
  const s = await page
    .evaluate(() => ({
      status: window.__boardCoreV2?.status?.kind ?? null,
      readOnly: window.__boardCoreV2?.status?.readOnly ?? null,
      api: Boolean(window.__excalidrawAPI),
      loading: window.__excalidrawAPI?.getAppState().isLoading ?? null,
      elements: window.__excalidrawAPI?.getSceneElementsIncludingDeleted().length ?? null,
      downloads: window.__coreStress.c.getObject,
      downloadMB: +(window.__coreStress.c.getObjectBytes / 1048576).toFixed(2),
      text: document.body.innerText.replace(/\s+/g, ' ').slice(0, 120),
    }))
    .catch((e) => ({ evalError: String(e.message).slice(0, 120) }))
  const heap = await L.perfMetrics(page).catch(() => ({}))
  console.log(`${Math.round((Date.now() - t0) / 1000)}s ${JSON.stringify({ ...s, heapMB: heap.heapMB })}`)
  if (s.elements >= head.elementCount && s.loading === false) break
  await L.sleep(5000)
}
console.log('warnings', JSON.stringify(await L.warnings(page).catch(() => [])).slice(0, 1500))
await browser.close()
process.exit(0)
