// Real-browser check of the IndexedDB key-value backend (board-core local-scene-store.ts): the
// write-token shortcut (an update after our own write does not read the record back) keeps the
// semantics of read-merge-write, and what it saves on a big record. Uses a throwaway database.
//   node tests/v2-dev/core-idb-check.mjs --n=50000
import * as L from './core-lib.mjs'

const n = Number(process.argv.find((a) => a.startsWith('--n='))?.slice(4) ?? 50000)
const browser = await L.launch()
const page = await L.newSession(browser, 'idb')
await page.goto(`${L.base}/`, { waitUntil: 'domcontentloaded' })
const result = await page.evaluate(async (count) => {
  const { createIndexedDbBackend } = await import('/src/features/board-core/local-scene-store.ts')
  const name = `coretest-idb-${Date.now()}`
  const a = createIndexedDbBackend(name)
  const b = createIndexedDbBackend(name) // another tab
  const checks = []
  const check = (label, ok) => checks.push(`${ok ? 'ok' : 'FAIL'} ${label}`)
  const seen = []
  const step = (backend, value) => backend.update('scenes', 'k', (current) => (seen.push(current?.v ?? null), value === undefined ? undefined : { v: value }))
  await step(a, 1)
  await step(a, 2)
  check('own write: current is the value written', seen[1] === 1)
  await step(b, 3) // the other writer
  await step(a, 4)
  check("another writer's value is read back", seen[3] === 3)
  await Promise.all([step(a, 5), step(a, 6)])
  check('overlapping updates in order', seen[4] === 4 && seen[5] === 5)
  check('get returns the latest', (await b.get('scenes', 'k')).v === 6)
  await step(a, undefined)
  check('delete', (await a.get('scenes', 'k')) === undefined && (await b.get('scenes', 'k#w')) === undefined)

  // Cost on a big record: an update after our own write vs after another writer's.
  const elements = Array.from({ length: count }, (_, i) => ({
    id: `e${i}`, type: i % 10 === 9 ? 'freedraw' : 'rectangle', x: i, y: i, width: 50, height: 40, angle: 0,
    strokeColor: '#1e1e1e', backgroundColor: 'transparent', fillStyle: 'solid', strokeWidth: 2, roughness: 1,
    opacity: 100, groupIds: [], frameId: null, index: `a${i}`, seed: i, version: 2, versionNonce: i, isDeleted: false,
    boundElements: null, updated: 1, link: null, locked: false,
    ...(i % 10 === 9 ? { points: Array.from({ length: 200 }, (_, k) => [k, k]) } : {}),
  }))
  const record = (tag) => ({ scene: { elements, appState: {}, files: {} }, tag })
  const time = async (fn) => { const t = performance.now(); await fn(); return Math.round(performance.now() - t) }
  const first = await time(() => a.update('scenes', 'big', () => record(1)))
  const own = []
  for (let i = 0; i < 3; i++) own.push(await time(() => a.update('scenes', 'big', (c) => ({ ...c, tag: c.tag + 1 }))))
  await b.update('scenes', 'big', (c) => ({ ...c, tag: 100 }))
  const foreign = await time(() => a.update('scenes', 'big', (c) => ({ ...c, tag: c.tag + 1 })))
  check('after a foreign write the record is read back', (await a.get('scenes', 'big')).tag === 101)
  indexedDB.deleteDatabase(name)
  return { checks, ms: { firstWrite: first, updateAfterOwnWrite: own, updateAfterForeignWrite: foreign } }
}, n)
console.log(result.checks.join('\n'))
console.log(JSON.stringify({ n, ...result.ms }))
await browser.close()
process.exit(result.checks.some((c) => c.startsWith('FAIL')) ? 1 : 0)
