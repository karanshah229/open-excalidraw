// 2. Open an existing board: cold (brand-new browser context, nothing cached or stored
// locally) until the canvas shows every element, then a warm reload of the same tab.
import { openSession } from '../session.mjs'
import { addGeneratedElements, waitCanvasReady, boardUrl } from '../adapters/editor.mjs'
import { ownerOnNewBoard, measureSave, compactNetwork, snapshot, repeat } from './helpers.mjs'

export const id = 's2_open'
export const title = 'Open existing board (cold + warm reload)'
const ELEMENTS = 300

export async function run(ctx) {
  const { session: owner, boardId } = await ownerOnNewBoard(ctx, 'S2 open')
  await measureSave(ctx, owner, () => addGeneratedElements(owner.page, ELEMENTS, 's2'), { inventory: false })
  const expected = await snapshot(owner)
  await owner.close()

  const runs = await repeat(
    ctx.repeats,
    async () => {
      const session = await openSession(ctx.env, { user: ctx.owner })
      try {
        const coldMark = session.net.mark()
        const t0 = Date.now()
        await session.page.goto(boardUrl(ctx.env.appUrl, boardId), { waitUntil: 'domcontentloaded' })
        await waitCanvasReady(session.page, { minElements: expected.ids.length })
        const coldMs = Date.now() - t0
        const cold = compactNetwork(session.net.summary(coldMark))
        const actual = await snapshot(session)
        const warmMark = session.net.mark()
        const t1 = Date.now()
        await session.page.reload({ waitUntil: 'domcontentloaded' })
        await waitCanvasReady(session.page, { minElements: expected.ids.length })
        const warmMs = Date.now() - t1
        const warm = compactNetwork(session.net.summary(warmMark))
        const same = actual.ids.length === expected.ids.length && actual.ids.every((x, k) => x === expected.ids[k])
        return {
          elements: expected.ids.length,
          coldOpenMs: coldMs,
          warmReloadMs: warmMs,
          coldNetwork: cold,
          warmNetwork: warm,
          roundTrip: { pass: same, expectedElements: expected.ids.length, actualElements: actual.ids.length },
          errors: session.errors.length,
        }
      } finally {
        await session.close()
      }
    },
    ctx.log,
  )
  return { boardElements: expected.ids.length, runs }
}
