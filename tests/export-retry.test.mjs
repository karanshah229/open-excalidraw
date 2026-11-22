// B80: bulk export of a board whose cloud image bytes are missing uses the owner's retained
// local bytes. v2 reads the head (sceneHeads/{id} + Storage object) and hydrates images from
// the v2 local record first (export-boards.ts `capture`), so the export succeeds with the image.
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
    const boardId = `export-${crypto.randomUUID()}`
    await seedBoard({
      id: boardId,
      projectId: project.id,
      name: 'Missing image',
      scene: {
        elements: convertToExcalidrawElements([
          { type: 'image', fileId: 'missing', status: 'saved', x: 0, y: 0, width: 100, height: 100 },
        ]),
        appState: {},
        files: { missing: { id: 'missing', mimeType: 'image/png', created: 1, dataURL } },
      },
    })
    const committed = await readCommittedScene(boardId)
    if (!committed?.scene.files?.missing?.dataURL) throw new Error('The image was not committed with the v2 head.')
    return { boardId, projectId: project.id, storagePath: `boards/${boardId}/files/missing` }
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
  await getStorage(adminApp).bucket().file(fixture.storagePath).delete()
  const result = await page.evaluate(async ({ projectId }) => {
    const { exportBoards } = await import('/src/features/workspace/export-boards.ts')
    const exported = await exportBoards({ projectId, formats: ['excalidraw'] })
    const decoded = Object.values(exported.files).map((bytes) => JSON.parse(new TextDecoder().decode(bytes)))
    return {
      fileNames: exported.fileNames,
      failures: exported.failures,
      exportedImage: decoded[0]?.files?.missing?.dataURL ?? null,
    }
  }, fixture)
  console.log('EXPORT RETRY DIAGNOSTIC', JSON.stringify({ ...result, exportedImage: Boolean(result.exportedImage) }))
  assert.deepEqual(result.failures, [], 'A missing cloud image with retained local bytes must not fail the export')
  assert.equal(result.fileNames.length, 1, 'The board is exported')
  assert.equal(result.exportedImage, pixel, 'The export uses the retained local image bytes')
  console.log('PASS export uses retained local image bytes when the cloud image is missing (B80)')
} finally {
  await browser.close()
}
