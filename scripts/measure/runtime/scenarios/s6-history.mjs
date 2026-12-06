// 6. Version history in the initiating tab: open the dialog, preview the newest version,
// select an older version and restore it.
import { drawRectangle, history } from '../adapters/editor.mjs'
import { waitSettledSynced, verifyRoundTrip } from '../observe.mjs'
import { sleep } from '../../lib/proc.mjs'
import {
  ownerOnNewBoard,
  measureSave,
  compactNetwork,
  snapshot,
  repeat,
  ensureVersions,
} from './helpers.mjs'

export const id = 's6_history'
export const title = 'Version history: open, preview, restore'
const EXTRA_VERSIONS = 3

export async function run(ctx) {
  const runs = await repeat(
    ctx.repeats,
    async () => {
      const { session, boardId } = await ownerOnNewBoard(ctx, 'S6 history')
      try {
        for (let i = 0; i < EXTRA_VERSIONS; i++)
          await measureSave(ctx, session, () => drawRectangle(session.page, 20 + i), { inventory: false })
        // Delta saves: versions come from compactions; force one (not timed) so the list has a cloud
        // version besides "Current version" to restore, as a full-save core lists after a few saves.
        await ensureVersions(ctx, session, boardId, 1)
        const { page } = session
        const mark = session.net.mark()
        const t0 = Date.now()
        const versions = await history.open(page)
        const openMs = Date.now() - t0
        await history.previewNewest(page)
        const previewNewestMs = Date.now() - t0
        // Restore a version two steps back when available (else the oldest listed).
        const target = versions[Math.min(2, versions.length - 1)]
        const t1 = Date.now()
        await history.select(page, target)
        const previewOlderMs = Date.now() - t1
        const t2 = Date.now()
        await history.restore(page)
        const restoreMs = Date.now() - t2
        const network = compactNetwork(session.net.summary(mark))
        // Let any post-restore save finish before the round-trip check.
        await sleep(500)
        await waitSettledSynced(session, Date.now(), { graceMs: 3000, timeout: 60_000 }).catch(() => null)
        const after = await snapshot(session)
        const roundTrip = await verifyRoundTrip(ctx.env, { boardId, user: ctx.owner, expected: after })
        return {
          versionsListed: versions.length,
          restoredElements: after.ids.length,
          openMs,
          previewNewestMs,
          previewOlderMs,
          restoreMs,
          network,
          roundTrip,
          errors: session.errors.length,
        }
      } finally {
        await session.close()
      }
    },
    ctx.log,
  )
  return { runs }
}
