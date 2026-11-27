// B80: bulk export of a board whose cloud image bytes are missing.
// - With the owner's retained local bytes (v2 local record), the export succeeds with the image:
//   export-boards.ts `capture` hydrates images from the local record first.
// - Without local bytes, the board fails with a retryable error naming the missing image count
//   (v1 behaviour) instead of silently exporting it without the image; once the image is back,
//   a retry with `previous` exports it.
import { chromePath } from './helpers/platform.mjs'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import puppeteer from 'puppeteer-core'

const require = createRequire(new URL('../functions/package.json', import.meta.url))
const { initializeApp } = require('firebase-admin/app')
const { getStorage } = require('firebase-admin/storage')
const adminApp = initializeApp({ projectId: 'demo-regression', storageBucket: 'demo-regression.appspot.com' }, 'export-retry')

if (process.env.GCLOUD_PROJECT !== 'demo-regression') throw new Error('Requires isolated regression emulators')
const base = process.env.E2E_BASE_URL
const pixel =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aOioAAAAASUVORK5CYII='
const browser = await puppeteer.launch({
  executablePath: chromePath(),
  headless: true,
})
try {
  const page = await browser.newPage()
  page.on('dialog', (dialog) => dialog.accept())
  await page.goto(base)
  const fixture = await page.evaluate(async (dataURL) => {
    const { signInOwner, seedBoard, readCommittedScene } = await import('/tests/regression-fixture.ts')
    const { getFirebaseAuth } = await import('/src/lib/firebase.ts')
    const { workspaceApi } = await import('/src/features/workspace/workspace-api.ts')
    const { convertToExcalidrawElements } = await import('/tests/frame-reload-fixture.ts')
    await signInOwner(getFirebaseAuth())
    const project = await workspaceApi.createProject('Export retry')
    const seedImageBoard = async (name, fileId) => {
      const boardId = `export-${crypto.randomUUID()}`
      await seedBoard({
        id: boardId,
        projectId: project.id,
        name,
        scene: {
          elements: convertToExcalidrawElements([
            { type: 'image', fileId, status: 'saved', x: 0, y: 0, width: 100, height: 100 },
          ]),
          appState: {},
          files: { [fileId]: { id: fileId, mimeType: 'image/png', created: 1, dataURL } },
        },
      })
      const committed = await readCommittedScene(boardId)
      if (!committed?.scene.files?.[fileId]?.dataURL) throw new Error('The image was not committed with the v2 head.')
      return boardId
    }
    const boardId = await seedImageBoard('Missing image', 'missing')
    // Never opened on this device: no v2 local record, so no retained bytes.
    const lostBoardId = await seedImageBoard('Lost image', 'lost')
    return {
      boardId,
      lostBoardId,
      projectId: project.id,
      storagePath: `boards/${boardId}/files/missing`,
      lostStoragePath: `boards/${lostBoardId}/files/lost`,
    }
  }, pixel)

  // Opening the board keeps its scene, with image bytes, in this device's v2 local record.
  await page.goto(`${base}/boards/${fixture.boardId}`)
  await page.waitForFunction(() => Boolean(window.__excalidrawAPI?.getFiles().missing?.dataURL), { timeout: 30_000 })
  await page.waitForFunction(
    async (id) => {
      const { readLocalDraft } = await import('/tests/regression-fixture.ts')
      return Boolean((await readLocalDraft(id))?.scene?.files?.missing?.dataURL)
    },
    { timeout: 20_000 },
    fixture.boardId,
  )
  await page.goto(base)

  // Admin SDK access is intentionally outside browser rules. This simulates a valid image that
  // was removed from Storage after its scene was committed.
  const bucket = getStorage(adminApp).bucket()
  await bucket.file(fixture.storagePath).delete()
  await bucket.file(fixture.lostStoragePath).delete()
  const runExport = (previous) =>
    page.evaluate(
      async ({ projectId, previous }) => {
        const { exportBoards } = await import('/src/features/workspace/export-boards.ts')
        const revive = (result) =>
          result && {
            ...result,
            files: Object.fromEntries(Object.entries(result.files).map(([path, bytes]) => [path, new Uint8Array(bytes)])),
          }
        const exported = await exportBoards({ projectId, formats: ['excalidraw'], previous: revive(previous) })
        const decoded = Object.fromEntries(
          Object.entries(exported.files).map(([path, bytes]) => [path, JSON.parse(new TextDecoder().decode(bytes))]),
        )
        return {
          ...exported,
          files: Object.fromEntries(Object.entries(exported.files).map(([path, bytes]) => [path, [...bytes]])),
          decoded,
        }
      },
      { projectId: fixture.projectId, previous },
    )
  const imageOf = (result, boardId, fileId) =>
    Object.entries(result.decoded).find(([path]) => path.includes(boardId))?.[1]?.files?.[fileId]?.dataURL ?? null

  const first = await runExport()
  console.log(
    'EXPORT RETRY DIAGNOSTIC',
    JSON.stringify({ fileNames: first.fileNames, failures: first.failures }),
  )
  assert.equal(imageOf(first, fixture.boardId, 'missing'), pixel, 'The export uses the retained local image bytes')
  assert.ok(
    first.fileNames.some((name) => name.includes(fixture.boardId)),
    'A missing cloud image with retained local bytes does not fail the export',
  )
  assert.equal(first.failures.length, 1, 'Only the board without local bytes fails')
  assert.equal(first.failures[0].boardId, fixture.lostBoardId)
  assert.match(first.failures[0].message, /^1 image could not be loaded/, 'The failure names the missing image count')
  assert.ok(
    !first.fileNames.some((name) => name.includes(fixture.lostBoardId)),
    'A board is never exported without its images',
  )
  console.log('PASS export uses retained local image bytes when the cloud image is missing (B80)')

  // The image comes back (for example a transient Storage error): the retry exports the board.
  await bucket
    .file(fixture.lostStoragePath)
    .save(Buffer.from(pixel.split(',')[1], 'base64'), { contentType: 'image/png', resumable: false })
  const retried = await runExport(first)
  assert.deepEqual(retried.failures, [], 'The retry succeeds once the image is readable')
  assert.equal(imageOf(retried, fixture.lostBoardId, 'lost'), pixel, 'The retried board contains its image')
  console.log('PASS a missing cloud image without local bytes fails the export clearly, and a retry recovers (B80)')
} finally {
  await browser.close()
}
