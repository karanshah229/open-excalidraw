// 5. Large boards: 2,000 and 5,000 generated elements plus 5 images, added through the
// Excalidraw API. Measures the save (to "Synced") and a cold open in a fresh context.
import { openSession } from '../session.mjs'
import {
  addGeneratedElements,
  addGeneratedImages,
  waitCanvasReady,
  boardUrl,
  sceneSnapshot,
} from '../adapters/editor.mjs'
import { sleep } from '../../lib/proc.mjs'
import { ownerOnNewBoard, measureSave, compactNetwork, snapshot, repeat } from './helpers.mjs'

export const id = 's5_large'
export const title = 'Large boards (2k / 5k elements + 5 images)'
const IMAGES = 5

/** Cold open in a fresh context; doubles as the round-trip correctness check. */
async function coldOpen(ctx, boardId, expected) {
  const session = await openSession(ctx.env, { user: ctx.owner })
  try {
    const mark = session.net.mark()
    const t0 = Date.now()
    await session.page.goto(boardUrl(ctx.env.appUrl, boardId), { waitUntil: 'domcontentloaded' })
    await waitCanvasReady(session.page, { minElements: expected.ids.length, timeout: 300_000 })
    const openMs = Date.now() - t0
    // Images load after the canvas; record when all files are present too.
    let actual = await sceneSnapshot(session.page)
    const deadline = Date.now() + 60_000
    while (expected.files.some((f) => !actual.files.includes(f)) && Date.now() < deadline) {
      await sleep(200)
      actual = await sceneSnapshot(session.page)
    }
    const filesMs = Date.now() - t0
    await sleep(1000)
    actual = await sceneSnapshot(session.page)
    const want = new Set(expected.ids)
    const got = new Set(actual.ids)
    const missing = expected.ids.filter((x) => !got.has(x)).length
    const extra = actual.ids.filter((x) => !want.has(x)).length
    const missingFiles = expected.files.filter((f) => !actual.files.includes(f)).length
    return {
      openMs,
      openWithImagesMs: filesMs,
      network: compactNetwork(session.net.summary(mark)),
      roundTrip: {
        pass: !missing && !extra && !missingFiles,
        expectedElements: want.size,
        actualElements: got.size,
        missing,
        extra,
        expectedFiles: expected.files.length,
        missingFiles,
      },
      errors: session.errors.length,
    }
  } finally {
    await session.close()
  }
}

export async function run(ctx) {
  const result = {}
  for (const size of ctx.largeSizes) {
    result[`elements_${size}`] = {
      runs: await repeat(
        ctx.largeRepeats,
        async () => {
          const { session, boardId } = await ownerOnNewBoard(ctx, `S5 large ${size}`)
          try {
            const save = await measureSave(ctx, session, async () => {
              await addGeneratedElements(session.page, size, `s5x${size}`)
              return { imageBytes: await addGeneratedImages(session.page, IMAGES) }
            })
            const expected = await snapshot(session)
            const { actionResult, ...saveRest } = save
            return {
              elements: expected.ids.length,
              images: expected.files.length,
              imageDataUrlBytes: actionResult.imageBytes,
              save: saveRest,
              open: await coldOpen(ctx, boardId, expected),
              errors: session.errors.length,
            }
          } finally {
            await session.close()
          }
        },
        ctx.log,
      ),
    }
  }
  return result
}
