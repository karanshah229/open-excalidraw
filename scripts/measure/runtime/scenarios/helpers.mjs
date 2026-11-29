// Building blocks shared by scenarios.
import { openSession } from '../session.mjs'
import { openWorkspace, createBoardViaUi, waitCanvasReady, drawRectangle, sceneSnapshot } from '../adapters/editor.mjs'
import { waitSettledSynced } from '../observe.mjs'
import { takeInventory, diffInventory } from '../adapters/backend-inventory.mjs'
import { mergeSummaries } from '../network.mjs'
import { sleep } from '../../lib/proc.mjs'

let boardCounter = 0

/** Owner session sitting on a freshly created (and first-saved) board. */
export async function ownerOnNewBoard(ctx, name = 'Measure') {
  const session = await openSession(ctx.env, { user: ctx.owner, label: 'owner' })
  await openWorkspace(session.page, ctx.env.appUrl)
  const boardId = await createBoardViaUi(session.page, `${name} ${++boardCounter}`)
  await waitCanvasReady(session.page)
  // An empty board never shows "Synced"; the first drawn shape triggers the first cloud save.
  const t = Date.now()
  await drawRectangle(session.page, 0)
  await waitSettledSynced(session, t)
  return { session, boardId }
}

/**
 * Run `action` and measure it: wall clock to settled "Synced", network delta on the
 * listed sessions, and backend inventory delta (documents / objects created).
 */
export async function measureSave(ctx, session, action, { extraSessions = [], inventory = true } = {}) {
  const sessions = [session, ...extraSessions]
  const marks = sessions.map((s) => s.net.mark())
  // Emulators: whole-database inventory. Real Firebase (--target dev): only this board's paths.
  const inventoryNow = () =>
    ctx.env.takeInventory
      ? ctx.env.takeInventory({
          boardId: new URL(session.page.url()).pathname.split('/').pop(),
          ownerUid: ctx.owner.uid,
        })
      : takeInventory(ctx.env.config)
  const before = inventory ? await inventoryNow() : null
  const t0 = Date.now()
  const actionResult = await action()
  const tEnd = Date.now()
  const sync = await waitSettledSynced(session, tEnd)
  const network = mergeSummaries(...sessions.map((s, i) => s.net.summary(marks[i])))
  const storage = inventory ? diffInventory(before, await inventoryNow()) : null
  // Real Firebase: the checkpoint trigger may still be cold-starting; inventory again later.
  let storageAfterTrigger
  if (inventory && ctx.env.lateInventoryMs) {
    await sleep(ctx.env.lateInventoryMs)
    storageAfterTrigger = diffInventory(before, await inventoryNow())
  }
  return {
    actionMs: tEnd - t0,
    // From the end of the user action (last edit) to the status reading "Synced".
    timeToSyncedMs: sync.syncedMs,
    timeToLocalSaveMs: sync.localMs,
    timeToSettledMs: sync.settledMs,
    statusChanged: sync.statusChanged,
    network: compactNetwork(network),
    storage,
    ...(storageAfterTrigger && { storageAfterTrigger }),
    actionResult,
  }
}

/** Keep the JSON readable: drop zero counters. */
export function compactNetwork(summary) {
  const byCategory = {}
  for (const [cat, c] of Object.entries(summary.byCategory)) {
    byCategory[cat] = Object.fromEntries(Object.entries(c).filter(([, v]) => v))
  }
  return { backend: summary.backend, callables: summary.callables, preflights: summary.preflights, byCategory }
}

export const snapshot = (session) => sceneSnapshot(session.page)

/** Run `fn` `n` times, collecting results; one failed repeat does not stop the others. */
export async function repeat(n, fn, log) {
  const runs = []
  for (let i = 0; i < n; i++) {
    try {
      runs.push(await fn(i))
    } catch (error) {
      log?.(`    repeat ${i + 1} failed: ${error.message.split('\n')[0]}`)
      runs.push({ failed: true, error: error.message.split('\n')[0] })
    }
  }
  return runs
}
