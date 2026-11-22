// 7. Two-tab collaboration: the owner shares the board ("anyone with the link can edit"),
// an anonymous guest opens it in a separate browser context, and each owner edit is
// timed until it is visible in the guest's scene.
import { openSession } from '../session.mjs'
import { drawRectangle, shareAnyoneCanEdit, boardUrl, waitCanvasReady, sceneSnapshot } from '../adapters/editor.mjs'
import { verifyRoundTrip, waitSettledSynced } from '../observe.mjs'
import { summarize, median } from '../../lib/stats.mjs'
import { sleep } from '../../lib/proc.mjs'
import { ownerOnNewBoard, compactNetwork, repeat } from './helpers.mjs'
import { mergeSummaries } from '../network.mjs'

export const id = 's7_collab'
export const title = 'Two-tab collaboration latency'
const EDITS = 20
const WARMUP_EDITS = 3

/** In the guest page: remember when each element id first appears (5 ms polling). */
const installSeenTracker = (page) =>
  page.evaluate(() => {
    window.__measureSeen = {}
    setInterval(() => {
      const api = window.__excalidrawAPI
      if (!api) return
      const now = Date.now()
      for (const e of api.getSceneElements()) if (!window.__measureSeen[e.id]) window.__measureSeen[e.id] = now
    }, 5)
  })

async function timeEdit(owner, guest, index) {
  const { id, upAt } = await drawRectangle(owner.page, index)
  if (!id) throw new Error('edit did not create an element')
  const seenAt = await guest.page
    .waitForFunction((x) => window.__measureSeen?.[x], { timeout: 30_000, polling: 10 }, id)
    .then((h) => h.jsonValue())
  return seenAt - upAt
}

export async function run(ctx) {
  const { session: owner, boardId } = await ownerOnNewBoard(ctx, 'S7 collab')
  let guest
  try {
    const tShare = Date.now()
    await shareAnyoneCanEdit(owner.page)
    const shareMs = Date.now() - tShare
    guest = await openSession(ctx.env, { label: 'guest' }) // anonymous: no user seeded
    const tJoin = Date.now()
    await guest.page.goto(boardUrl(ctx.env.appUrl, boardId), { waitUntil: 'domcontentloaded' })
    await waitCanvasReady(guest.page, { minElements: 1 })
    const guestOpenMs = Date.now() - tJoin
    await installSeenTracker(guest.page)
    // Warm-up edits: collaboration switches on lazily once the second tab is admitted.
    for (let i = 0; i < WARMUP_EDITS; i++) await timeEdit(owner, guest, 100 + i)

    const rounds = await repeat(
      ctx.repeats,
      async (r) => {
        const marks = [owner.net.mark(), guest.net.mark()]
        const latencies = []
        for (let i = 0; i < EDITS; i++) {
          latencies.push(await timeEdit(owner, guest, 200 + r * EDITS + i))
          await sleep(250)
        }
        const ownerNet = owner.net.summary(marks[0])
        const guestNet = guest.net.summary(marks[1])
        const rtdbUp = ownerNet.byCategory.rtdb?.wsBytesSent ?? 0
        const rtdbDown = guestNet.byCategory.rtdb?.wsBytesReceived ?? 0
        return {
          latencyMs: summarize(latencies),
          samples: latencies,
          rtdbBytesSentPerEdit: Math.round(rtdbUp / EDITS),
          rtdbBytesReceivedPerEdit: Math.round(rtdbDown / EDITS),
          rtdbFramesSentPerEdit: (ownerNet.byCategory.rtdb?.framesSent ?? 0) / EDITS,
          network: compactNetwork(mergeSummaries(ownerNet, guestNet)),
        }
      },
      ctx.log,
    )
    // Correctness: both tabs converge, and a fresh context loads the same scene.
    // Live rooms keep the network busy, so cap this wait; it only lets a pending save land.
    await waitSettledSynced(owner, Date.now(), { graceMs: 2000, timeout: 30_000 }).catch(() => null)
    const ownerScene = await sceneSnapshot(owner.page)
    // The guest may still be applying the last records; allow a short convergence window.
    let guestScene = await sceneSnapshot(guest.page)
    for (let i = 0; i < 150 && guestScene.ids.join() !== ownerScene.ids.join(); i++) {
      await sleep(200)
      guestScene = await sceneSnapshot(guest.page)
    }
    const converged = ownerScene.ids.join() === guestScene.ids.join()
    const missingInGuest = ownerScene.ids.filter((x) => !guestScene.ids.includes(x))
    const onlyOwner = missingInGuest.length
    const onlyGuest = guestScene.ids.filter((x) => !ownerScene.ids.includes(x)).length
    const roundTrip = await verifyRoundTrip(ctx.env, { boardId, user: ctx.owner, expected: ownerScene })
    return {
      shareMs,
      guestOpenMs,
      edits: EDITS,
      latencyMs: summarize(rounds.flatMap((r) => r.samples ?? [])),
      rtdbBytesSentPerEdit: median(rounds.map((r) => r.rtdbBytesSentPerEdit)),
      rtdbBytesReceivedPerEdit: median(rounds.map((r) => r.rtdbBytesReceivedPerEdit)),
      rounds: rounds.map(({ samples: _samples, ...r }) => r),
      roundTrip: {
        ...roundTrip,
        tabsConverged: converged,
        guestElements: guestScene.ids.length,
        onlyInOwnerTab: onlyOwner,
        missingInGuestIds: missingInGuest.slice(0, 5),
        seenThenLost: await guest.page.evaluate(
          (ids) => ids.filter((x) => window.__measureSeen?.[x]).length,
          missingInGuest,
        ),
        onlyInGuestTab: onlyGuest,
        pass: roundTrip.pass && converged,
      },
      errors: owner.errors.length + guest.errors.length,
    }
  } finally {
    await guest?.close()
    await owner.close()
  }
}
