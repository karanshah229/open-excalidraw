// Waits until client Storage access works on dev again (rules fix deployed): one test board,
// one owner read of its head object per minute. Prints a line per check; exits 0 when allowed.
import { createTestUser } from './dev-env.mjs'
import * as L from './core-lib.mjs'

const browser = await L.launch()
const page = await L.newSession(browser, 'waitfix')
await L.signIn(page, await createTestUser('waitfix'))
const { boardId } = await L.createBoard(page, 'Wait for fix')
await L.openBoard(page, boardId).catch(() => {})
const head = await L.waitForAdminHead(boardId)
const deadline = Date.now() + Number(process.argv[2] ?? 120) * 60_000
for (;;) {
  const result = await L.storageProbe(page, head.objectPath, 'get')
  console.log(`[${new Date().toISOString().slice(11, 19)}] head object read: ${result}`)
  if (result === 'ok' || Date.now() > deadline) break
  await L.sleep(60_000)
}
await browser.close()
process.exit(0)
