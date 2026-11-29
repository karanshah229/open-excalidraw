// 1. Create a board from the workspace UI, draw the first shape, until "Synced".
import { openSession } from '../session.mjs'
import { openWorkspace, createBoardViaUi, waitCanvasReady, drawRectangle } from '../adapters/editor.mjs'
import { waitSettledSynced, verifyRoundTrip } from '../observe.mjs'
import { compactNetwork, snapshot, repeat } from './helpers.mjs'

export const id = 's1_create'
export const title = 'Create board + first save'

export async function run(ctx) {
  const runs = await repeat(
    ctx.repeats,
    async (i) => {
      const session = await openSession(ctx.env, { user: ctx.owner })
      try {
        await openWorkspace(session.page, ctx.env.appUrl)
        const mark = session.net.mark()
        const t0 = Date.now()
        const boardId = await createBoardViaUi(session.page, `S1 create ${i}`)
        await waitCanvasReady(session.page)
        const canvasAt = Date.now()
        const { upAt } = await drawRectangle(session.page, 1)
        const sync = await waitSettledSynced(session, upAt)
        const network = compactNetwork(session.net.summary(mark))
        const roundTrip = await verifyRoundTrip(ctx.env, {
          boardId,
          user: ctx.owner,
          expected: await snapshot(session),
        })
        return {
          createToCanvasMs: canvasAt - t0,
          firstEditToSyncedMs: sync.syncedMs,
          createToSyncedMs: sync.syncedMs === null ? null : upAt + sync.syncedMs - t0,
          createToSettledMs: upAt + sync.settledMs - t0,
          // Backend requests of the flow, relative to the click on Create (diagnostics).
          firstEditAtMs: upAt - t0,
          requests: session.net.timeline(t0),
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
