// Timeline diagnostic for `--target dev`: where do "create -> canvas ready" (s1) and
// "cold open -> all elements" (s2) spend their time on real Firebase? Prints every backend
// request (start, end, category, name) relative to the action, plus status and console lines.
// Usage: node tests/v2-dev/measure-timeline.mjs [--skip-build]
import { startDevEnvironment } from '../../scripts/measure/runtime/dev-target.mjs'
import { openSession } from '../../scripts/measure/runtime/session.mjs'
import { waitSettledSynced } from '../../scripts/measure/runtime/observe.mjs'
import {
  openWorkspace,
  createBoardViaUi,
  waitCanvasReady,
  drawRectangle,
  addGeneratedElements,
  boardUrl,
  statusLog,
} from '../../scripts/measure/runtime/adapters/editor.mjs'

function trace(page, classify) {
  const rows = []
  const open = new Map()
  page.on('request', (r) => {
    const c = classify(r.url())
    if (c.category === 'app' || c.category === 'other') return
    let detail = ''
    if (c.category === 'firestore.listen' && r.method() === 'POST') {
      // Which documents/queries the client adds to the watch stream (ids masked).
      const body = decodeURIComponent((r.postData() ?? '').replace(/\+/g, ' '))
      const added = [...body.matchAll(/documents\/([A-Za-z]+(?:\/[^"\],]*)?)/g)].map((m) =>
        m[1].replace(/coretest-[\w-]+/g, 'UID').replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, 'ID'),
      )
      const removes = (body.match(/removeTarget/g) ?? []).length
      detail = ` add[${[...new Set(added)].join(' ')}]${removes ? ` remove x${removes}` : ''}`
    }
    const row = { t0: Date.now(), cat: c.category, name: c.name + detail, method: r.method() }
    open.set(r, row)
    rows.push(row)
  })
  const end = (r) => {
    const row = open.get(r)
    if (row) row.t1 = Date.now()
  }
  page.on('requestfinished', end)
  page.on('requestfailed', end)
  page.on('console', (m) => {
    if (/9399|RxDB|unload/.test(m.text())) return
    rows.push({ t0: Date.now(), cat: `console.${m.type()}`, name: m.text().slice(0, 140) })
  })
  return (since, label) => {
    console.log(`--- ${label}`)
    for (const r of rows.filter((x) => x.t0 >= since))
      console.log(
        `${String(r.t0 - since).padStart(6)} ${r.t1 ? String(r.t1 - r.t0).padStart(5) + 'ms' : '       '} ${r.cat} ${r.method ?? ''} ${r.name}`,
      )
  }
}

const env = await startDevEnvironment({ skipBuild: process.argv.includes('--skip-build') })
try {
  const owner = await env.createOwner()
  const s = await openSession(env, { user: owner })
  const print = trace(s.page, env.classify)
  await openWorkspace(s.page, env.appUrl)
  const t0 = Date.now()
  const boardId = await createBoardViaUi(s.page, 'Timeline')
  const tUrl = Date.now() - t0
  await waitCanvasReady(s.page)
  console.log(`create: url after ${tUrl} ms, canvas ready after ${Date.now() - t0} ms`)
  print(t0, 'create -> canvas ready')
  const statuses = await statusLog(s.page)
  console.log('status:', statuses.map((e) => `${e.t - t0}:${e.s}`).join(' | '))
  const { upAt } = await drawRectangle(s.page, 0)
  await waitSettledSynced(s, upAt)
  await addGeneratedElements(s.page, 300, 'tl')
  await waitSettledSynced(s, Date.now())
  await s.close()

  for (const label of ['cold open', 'second cold open']) {
    const v = await openSession(env, { user: owner })
    const p = trace(v.page, env.classify)
    const t1 = Date.now()
    await v.page.goto(boardUrl(env.appUrl, boardId), { waitUntil: 'domcontentloaded' })
    await waitCanvasReady(v.page, { minElements: 301 })
    console.log(`${label}: ${Date.now() - t1} ms`)
    p(t1, label)
    const st = await statusLog(v.page)
    console.log('status:', st.map((e) => `${e.t - t1}:${e.s}`).join(' | '))
    const t2 = Date.now()
    await v.page.reload({ waitUntil: 'domcontentloaded' })
    await waitCanvasReady(v.page, { minElements: 301 })
    console.log(`warm reload: ${Date.now() - t2} ms`)
    p(t2, 'warm reload')
    await v.close()
  }
} finally {
  await env.stop()
}
process.exit(0)
