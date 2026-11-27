// Reproduces a large board going live: tab A (owner) has N elements saved; tab B (same owner,
// fresh context) opens the board, which makes the room 'collab'. Logs both tabs every 5 s:
// status, revision, room mode, element count, room writes/failures, head commits, warnings.
//   node tests/v2-dev/core-collab-big.mjs --n=20000 --secs=180
import { createTestUser } from './dev-env.mjs'
import * as L from './core-lib.mjs'
import { addMixedElements } from './core-scene-gen.mjs'

const arg = (k, d) => process.argv.find((a) => a.startsWith(`--${k}=`))?.split('=')[1] ?? d
const n = Number(arg('n', 20000))
const secs = Number(arg('secs', 180))
const browser = await L.launch()
const user = await createTestUser(`bigcollab-${n}`)
const A = await L.newSession(browser, 'A')
await L.signIn(A, user)
const { boardId } = await L.createBoard(A, `Big collab ${n}`)
await L.openBoard(A, boardId)
await L.waitForSynced(A)
await addMixedElements(A, n, `s${n}`)
await L.waitForSynced(A, 600_000)
const head0 = await L.adminHead(boardId)
console.log(`board ${boardId} saved: rev ${head0.revision}, ${head0.elementCount} elements, ${L.mb(head0.sizeBytes)} MB`)
const B = await L.newSession(browser, 'B')
await L.signIn(B, user)
const t0 = Date.now()
void B.goto(`${L.base}/boards/${boardId}`, { waitUntil: 'domcontentloaded', timeout: 600_000 }).catch(() => {})
const snap = (page) =>
  page
    .evaluate(() => {
      const b = window.__boardCoreV2
      const c = window.__coreStress.c
      return {
        st: b?.status?.kind,
        rev: b?.status?.revision,
        pend: b?.status?.pending,
        mode: b?.roomMode,
        els: window.__excalidrawAPI?.getSceneElementsIncludingDeleted().length ?? null,
        rw: c.roomWrite,
        rwFail: c.roomWriteFail,
        commits: c.commitOk,
        conflicts: c.commitConflict,
        puts: c.putScene,
        gets: c.getObject,
        warn: window.__coreStress.warnings.slice(-1)[0]?.[1]?.slice(0, 90),
      }
    })
    .catch((e) => ({ err: String(e.message).slice(0, 80) }))
while (Date.now() - t0 < secs * 1000) {
  const [a, b] = await Promise.all([snap(A), snap(B)])
  const head = await L.adminHead(boardId)
  const room = await L.adminRoom(boardId).catch(() => ({}))
  console.log(
    `${Math.round((Date.now() - t0) / 1000)}s head=${head.revision} roomRecords=${Object.keys(room.elements ?? {}).length} sessions=${Object.keys(room.sessions ?? {}).length}\n  A ${JSON.stringify(a)}\n  B ${JSON.stringify(b)}`,
  )
  await L.sleep(5000)
}
await browser.close()
process.exit(0)
