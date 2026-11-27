// Observation helpers shared by scenarios: "settled and synced" detection, timing a
// phase with network accounting, and the round-trip correctness check.
import { statusLog, currentStatus, sceneSnapshot, waitCanvasReady, boardUrl } from './adapters/editor.mjs'
import { openSession } from './session.mjs'
import { sleep } from '../lib/proc.mjs'

/**
 * Wait until, after time `since`, the board status has left "Synced", come back to it,
 * stayed there for `stableMs`, and no backend request has been sent for `quietMs`.
 * Returns:
 *   syncedMs   since -> the last transition to "Synced" (what a user sees)
 *   localMs    since -> first "Synced locally" (local save), if shown
 *   settledMs  since -> the last backend request (trailing uploads, history, ...)
 */
export async function waitSettledSynced(
  session,
  since,
  { quietMs = 2000, stableMs = 2500, timeout = 300_000, graceMs = 8000 } = {},
) {
  const { page, net } = session
  const deadline = since + timeout
  while (Date.now() < deadline) {
    const log = await statusLog(page)
    const after = log.filter((e) => e.t >= since)
    // The status in force at `since` counts too: the v2 core already shows "Saving" during the
    // gesture, before `since`, so the board has left "Synced" even if no later change says so. The
    // measure keeps its meaning for both cores: since -> the last transition to "Synced".
    const atSince = log.filter((e) => e.t < since).at(-1)?.s
    const savingAtSince = atSince === 'Saving' || atSince === 'Synced locally'
    const left = savingAtSince || after.some((e) => e.s !== 'Synced')
    const now = Date.now()
    if (!left && now - since < graceMs) {
      await sleep(100)
      continue
    }
    const cur = await currentStatus(page)
    const lastChange = log.at(-1)?.t ?? since
    const lastNet = net.lastActivity()
    if (cur === 'Synced' && now - lastChange >= stableMs && now - lastNet >= quietMs) {
      const syncedAt = [...after].reverse().find((e) => e.s === 'Synced')?.t
      const localAt = after.find((e) => e.s === 'Synced locally')?.t
      return {
        syncedMs: left && syncedAt ? syncedAt - since : null,
        localMs: localAt ? localAt - since : null,
        settledMs: Math.max(0, Math.max(lastNet, syncedAt ?? since) - since),
        transitions: after.map((e) => `${e.t - since}:${e.s}`),
        statusChanged: left,
      }
    }
    if (
      cur &&
      !['Synced', 'Saving', 'Synced locally', 'Loading board', null].includes(cur) &&
      now - lastChange > 15_000
    )
      throw new Error(`Board stuck in status "${cur}"`)
    // The badge can disappear (null) after "Sync failed"; don't wait out the full timeout then.
    const lastReal = [...after].reverse().find((e) => e.s !== null)
    if (!cur && lastReal?.s === 'Sync failed' && now - lastReal.t > 15_000)
      throw new Error(`Board stuck after "Sync failed" (${after.map((e) => `${e.t - since}:${e.s}`).join(' ')})`)
    await sleep(100)
  }
  throw new Error(`Not synced within ${timeout} ms; status=${await currentStatus(page)}`)
}

/**
 * Correctness: open the board in a brand-new browser context (no local data) and check
 * that live element ids (and image file ids) match what the initiating tab had.
 */
export async function verifyRoundTrip(env, { boardId, user, expected, timeout = 180_000 }) {
  const session = await openSession(env, { user, label: 'verify' })
  try {
    await session.page.goto(boardUrl(env.appUrl, boardId), { waitUntil: 'domcontentloaded' })
    await waitCanvasReady(session.page, { minElements: expected.ids.length, timeout })
    // Give late chunks/files a moment so a superset or late arrivals are caught too.
    let actual = await sceneSnapshot(session.page)
    const filesDeadline = Date.now() + 30_000
    while (expected.files.some((f) => !actual.files.includes(f)) && Date.now() < filesDeadline) {
      await sleep(500)
      actual = await sceneSnapshot(session.page)
    }
    await sleep(1000)
    actual = await sceneSnapshot(session.page)
    const want = new Set(expected.ids)
    const got = new Set(actual.ids)
    const missing = expected.ids.filter((id) => !got.has(id)).length
    const extra = actual.ids.filter((id) => !want.has(id)).length
    const missingFiles = expected.files.filter((f) => !actual.files.includes(f)).length
    return {
      pass: missing === 0 && extra === 0 && missingFiles === 0,
      expectedElements: want.size,
      actualElements: got.size,
      missing,
      extra,
      expectedFiles: expected.files.length,
      missingFiles,
    }
  } catch (error) {
    return { pass: false, error: error.message.split('\n')[0] }
  } finally {
    await session.close()
  }
}
