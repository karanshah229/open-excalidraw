// Repro for an orphaned scene upload on the first big save of a new board: prints the save's
// event timeline (uploads, commits), session recreations and leftover objects, per attempt.
//   node tests/v2-dev/core-orphan-repro.mjs --n=1000 --runs=3
import { createTestUser } from './dev-env.mjs'
import * as L from './core-lib.mjs'
import { addMixedElements } from './core-scene-gen.mjs'

const arg = (k, d) => process.argv.find((a) => a.startsWith(`--${k}=`))?.split('=')[1] ?? d
const n = Number(arg('n', 1000))
const runs = Number(arg('runs', 3))
const browser = await L.launch()
const user = await createTestUser('orphan')
const page = await L.newSession(browser, 'orphan')
await L.signIn(page, user)
for (let r = 0; r < runs; r++) {
  const { boardId } = await L.createBoard(page, `Orphan ${r}`)
  await L.openBoard(page, boardId)
  await L.waitForSynced(page)
  const sessions0 = await page.evaluate(() => window.__boardCoreV2.sessions)
  const t0 = Date.now()
  await addMixedElements(page, n, `o${r}`)
  await L.sleep(12_000)
  await L.waitForSynced(page, 120_000)
  const ev = (await L.events(page, t0)).map((e) => `${Math.round(e.t0 - t0)}..${Math.round((e.t1 ?? e.t0) - t0)}ms ${e.k}${e.rev ? ` rev${e.rev}` : ''}${e.path ? ` ${e.path.split('/').pop().slice(0, 10)}` : ''}${e.msg ? ` ${e.msg}` : ''}`)
  const sessions1 = await page.evaluate(() => window.__boardCoreV2.sessions)
  const head = await L.adminHead(boardId)
  const objects = await L.adminObjects(boardId)
  const versions = await L.adminVersions(boardId)
  const referenced = new Set([head.objectPath, ...versions.map((v) => v.objectPath)])
  console.log(JSON.stringify({ run: r, boardId, sessionRecreations: sessions1 - sessions0, head: head.revision, orphans: objects.filter((o) => !referenced.has(o.name)).map((o) => o.name.split('/').pop().slice(0, 10)), events: ev, warnings: (await L.warnings(page)).slice(-3) }))
}
await browser.close()
process.exit(0)
