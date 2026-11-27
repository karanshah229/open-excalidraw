// Diagnostic for `scripts/measure/run.mjs --target dev`: one owner, one new board, one drawn
// rectangle; prints the sync-status transitions and the backend requests seen afterwards.
// Usage: node tests/v2-dev/measure-diag.mjs [--skip-build]
import { startDevEnvironment } from '../../scripts/measure/runtime/dev-target.mjs'
import { openSession } from '../../scripts/measure/runtime/session.mjs'
import {
  openWorkspace,
  createBoardViaUi,
  waitCanvasReady,
  drawRectangle,
  statusLog,
} from '../../scripts/measure/runtime/adapters/editor.mjs'

const env = await startDevEnvironment({ skipBuild: process.argv.includes('--skip-build') })
try {
  const owner = await env.createOwner()
  const session = await openSession(env, { user: owner })
  session.page.on('console', (m) => console.log(`  [console.${m.type()}] ${m.text().slice(0, 160)}`))
  await openWorkspace(session.page, env.appUrl)
  const boardId = await createBoardViaUi(session.page, 'Diag')
  await waitCanvasReady(session.page)
  const mark = session.net.mark()
  const { upAt } = await drawRectangle(session.page, 0)
  await new Promise((r) => setTimeout(r, 25_000))
  const log = await statusLog(session.page)
  console.log('board', boardId)
  console.log('status:', log.map((e) => `${e.t - upAt}:${e.s}`).join(' | '))
  const s = session.net.summary(mark)
  console.log(
    'network:',
    JSON.stringify({ backend: s.backend, callables: s.callables, byCategory: s.byCategory, others: s.others }),
  )
  console.log('last backend request ms after up:', session.net.lastActivity() - upAt)
  console.log(
    'inventory:',
    JSON.stringify(await env.takeInventory({ boardId, ownerUid: owner.uid }), null, 0).slice(0, 800),
  )
  await session.close()
} finally {
  await env.stop()
}
process.exit(0)
