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

/** Cloud versions the open board lists; null on a build without the v2 test hook (the old core). */
export const cloudVersionCount = (page) =>
  page.evaluate(async () => {
    const session = window.__boardCoreV2?.session
    if (!session?.history) return null
    return (await session.history.list({ limit: 50 })).items.length
  })

/**
 * Delta saves move no head, so a version is written only when the server compacts the board's
 * deltas (64 deltas, 1 MiB, or the oldest 5 minutes old). Writing one empty delta dated 6 minutes
 * ago makes the delta trigger compact now, which writes one version, as `pnpm test:e2e` does.
 * Emulators: a rules-bypassing REST commit. Real Firebase: the guarded helper (test owners only).
 */
export async function forceCompaction(ctx, boardId) {
  const delta = { id: `measure-compact-${Date.now()}`, elements: [], createdAtMs: Date.now() - 6 * 60_000 }
  if (ctx.env.takeInventory) {
    const dev = await import(new URL('../../../../tests/v2-dev/e2e-dev-adapter.mjs', import.meta.url).href)
    return dev.adminPutDeltas(boardId, [delta])
  }
  const format = await import(new URL('../../../../functions/lib/v2/format.js', import.meta.url).href)
  const { PROJECT_ID } = await import('../../lib/paths.mjs')
  const { host, port } = ctx.env.config.emulators.firestore
  const bytes = format.encodeDeltaBody({ elements: [], files: {}, fileIds: [] })
  const integer = (value) => ({ integerValue: String(value) })
  const name = `projects/${PROJECT_ID}/databases/(default)/documents/${format.sceneDeltaPath(boardId, delta.id)}`
  const fields = {
    formatVersion: integer(1),
    baseRevision: integer(1),
    body: { bytesValue: Buffer.from(bytes).toString('base64') },
    sizeBytes: integer(bytes.byteLength),
    elementCount: integer(0),
    createdAt: { timestampValue: new Date(delta.createdAtMs).toISOString() },
    createdBy: { stringValue: ctx.owner.uid },
  }
  const response = await fetch(`http://${host}:${port}/v1/projects/${PROJECT_ID}/databases/(default)/documents:commit`, {
    method: 'POST',
    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
    body: JSON.stringify({ writes: [{ update: { name, fields } }] }),
  })
  if (response.status !== 200) throw new Error(`forced compaction delta: ${response.status} ${await response.text()}`)
}

/**
 * Make sure the board lists at least `min` cloud versions. History lists the objects a head write
 * replaced (the current head is the synthetic "Current version"), keeping the first and at most
 * one per 5 minutes after it. A core that saves deltas replaces the head only at a compaction, so
 * force one: the creation revision is then kept and listed. The old core (no hook) and a board
 * that already lists enough need nothing.
 */
export async function ensureVersions(ctx, session, boardId, min = 1, { timeout = 120_000 } = {}) {
  const enough = async () => {
    const count = await cloudVersionCount(session.page)
    return count === null || count >= min
  }
  const quietUntil = Date.now() + 5000
  while (Date.now() < quietUntil) {
    if (await enough()) return
    await sleep(500)
  }
  await forceCompaction(ctx, boardId)
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await enough()) return
    await sleep(1000)
  }
  throw new Error(`fewer than ${min} cloud versions ${timeout} ms after a forced compaction`)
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
