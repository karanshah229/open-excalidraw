// Repro: a session whose head download fails (Storage unreachable) but whose IndexedDB copy is
// marked downloaded starts the live room with an EMPTY base. When the room turns collab,
// handleModeChange seeds every element that "wins over" the (empty) base: the whole board, one
// RTDB transaction per element. Tab A = owner with the board open; tab B = same owner, opened
// once normally, then reopened with Storage scene requests blocked.
//   node tests/v2-dev/core-seed-repro.mjs --n=5000
import { createTestUser } from './dev-env.mjs'
import * as L from './core-lib.mjs'
import { addMixedElements } from './core-scene-gen.mjs'

const n = Number(process.argv.find((a) => a.startsWith('--n='))?.slice(4) ?? 5000)
const browser = await L.launch()
const user = await createTestUser(`seed-${n}`)
const A = await L.newSession(browser, 'A')
await L.signIn(A, user)
const { boardId } = await L.createBoard(A, `Seed ${n}`)
await L.openBoard(A, boardId)
await L.waitForSynced(A)
await addMixedElements(A, n, `s${n}`)
await L.waitForSynced(A, 600_000)
console.log(`board ${boardId}: ${n} elements saved, rev ${(await L.adminHead(boardId)).revision}`)
await A.goto(L.base, { waitUntil: 'domcontentloaded' }) // A leaves; B opens alone first
await L.sleep(3000)
const B = await L.newSession(browser, 'B')
await L.signIn(B, user)
await L.openBoard(B, boardId, 300_000)
await L.waitForSynced(B, 300_000)
await B.goto(L.base, { waitUntil: 'domcontentloaded' })
await L.settleFirestore(B)
// Block B's scene object downloads (a Storage hiccup) and reopen.
// Drop the device object cache first, or the reopen would not download the object at all.
await B.evaluate(() => new Promise((done) => { const r = indexedDB.deleteDatabase('open-excalidraw-object-cache-v1'); r.onsuccess = r.onerror = r.onblocked = () => done() }))
await B.setRequestInterception(true)
B.on('request', (request) => {
  const url = request.url()
  if (url.includes('firebasestorage.googleapis.com') && url.includes(encodeURIComponent(`boards/${boardId}/scenes/`))) void request.abort('failed')
  else void request.continue()
})
await B.goto(`${L.base}/boards/${boardId}`, { waitUntil: 'domcontentloaded' })
await B.waitForFunction(() => window.__boardCoreV2?.status && window.__boardCoreV2.status.kind !== 'loading', { timeout: 300_000, polling: 200 })
console.log('B after failed head download:', JSON.stringify(await B.evaluate(() => window.__boardCoreV2.status)))
const c0 = await L.counters(B)
// A comes back: the room becomes collab.
await L.openBoard(A, boardId, 300_000)
const t0 = Date.now()
for (let i = 0; i < 12; i++) {
  await L.sleep(5000)
  const c = L.diffCounters(await L.counters(B), c0)
  const room = await L.adminRoom(boardId)
  console.log(
    `${Math.round((Date.now() - t0) / 1000)}s B mode=${await B.evaluate(() => window.__boardCoreV2?.roomMode)} roomWrites=${c.roomWrite} failed=${c.roomWriteFail} lost=${c.roomWriteLost} MB=${L.mb(c.roomWriteBytes)} | RTDB records=${Object.keys(room.elements ?? {}).length}`,
  )
}
console.log('B warnings', JSON.stringify((await L.warnings(B)).slice(-3)))
await browser.close()
process.exit(0)
