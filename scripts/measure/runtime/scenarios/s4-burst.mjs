// 4. Burst: 50 small edits spread over ~10 s, then time from the last edit to "Synced".
import { drawRectangle } from '../adapters/editor.mjs'
import { verifyRoundTrip } from '../observe.mjs'
import { sleep } from '../../lib/proc.mjs'
import { ownerOnNewBoard, measureSave, snapshot, repeat } from './helpers.mjs'

export const id = 's4_burst'
export const title = 'Burst of 50 edits over ~10 s'
const EDITS = 50
const SPREAD_MS = 10_000

export async function run(ctx) {
  const { session, boardId } = await ownerOnNewBoard(ctx, 'S4 burst')
  try {
    const runs = await repeat(
      ctx.repeats,
      (r) =>
        measureSave(ctx, session, async () => {
          const start = Date.now()
          for (let i = 0; i < EDITS; i++) {
            await drawRectangle(session.page, r * EDITS + i + 5)
            // Pace edits evenly across the spread window.
            const due = start + ((i + 1) * SPREAD_MS) / EDITS
            if (Date.now() < due) await sleep(due - Date.now())
          }
          return { burstMs: Date.now() - start }
        }),
      ctx.log,
    )
    const roundTrip = await verifyRoundTrip(ctx.env, { boardId, user: ctx.owner, expected: await snapshot(session) })
    return {
      edits: EDITS,
      runs: runs.map(({ actionResult, ...r }) => ({ ...r, burstMs: actionResult?.burstMs })),
      roundTrip,
      errors: session.errors.length,
    }
  } finally {
    await session.close()
  }
}
