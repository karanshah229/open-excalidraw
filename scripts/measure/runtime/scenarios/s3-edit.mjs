// 3. One small edit (draw a rectangle) on an existing synced board -> "Synced".
import { drawRectangle } from '../adapters/editor.mjs'
import { verifyRoundTrip } from '../observe.mjs'
import { ownerOnNewBoard, measureSave, snapshot, repeat } from './helpers.mjs'

export const id = 's3_single_edit'
export const title = 'Single small edit'

export async function run(ctx) {
  const { session, boardId } = await ownerOnNewBoard(ctx, 'S3 edit')
  try {
    // One unmeasured edit so per-board lazy work (first history upload, ...) is not counted.
    await measureSave(ctx, session, () => drawRectangle(session.page, 2), { inventory: false })
    const runs = await repeat(
      ctx.repeats,
      (i) => measureSave(ctx, session, () => drawRectangle(session.page, 3 + i)),
      ctx.log,
    )
    const roundTrip = await verifyRoundTrip(ctx.env, { boardId, user: ctx.owner, expected: await snapshot(session) })
    return { runs: runs.map(({ actionResult: _unused, ...r }) => r), roundTrip, errors: session.errors.length }
  } finally {
    await session.close()
  }
}
