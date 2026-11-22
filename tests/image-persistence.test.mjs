import { chromePath, importFile } from './helpers/platform.mjs'
import { skipBlockedLocalOnly } from './helpers/known-product-gaps.mjs'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import puppeteer from 'puppeteer-core'

const require = createRequire(new URL('../apps/whiteboard/package.json', import.meta.url))
// Isolate this test from production Firebase and other running dev servers.
const live = process.argv.find((arg) => arg.startsWith('--live='))?.split('=')[1]
if (live && !['development', 'production'].includes(live))
  throw new Error('Use --live=development or --live=production')
// --live=production writes to the production project. Never from `pnpm test` or CI.
if (live === 'production' && process.env.ALLOW_PRODUCTION_WRITES !== 'I_UNDERSTAND')
  throw new Error('Refusing --live=production: set ALLOW_PRODUCTION_WRITES=I_UNDERSTAND to write to production.')
const cloud = process.argv.includes('--cloud') || Boolean(live)
// TODO(request: local store when Firebase is not configured): the local branch is blocked.
if (!cloud && skipBlockedLocalOnly('image-persistence (local)')) process.exit(0)
const { createServer, loadEnv } = await importFile(require.resolve('vite'))
Object.assign(
  process.env,
  live
    ? {
        ...loadEnv(live, fileURLToPath(new URL('../apps/whiteboard', import.meta.url)), 'VITE_'),
        VITE_USE_FIREBASE_EMULATOR: 'false',
      }
    : cloud
      ? {
          VITE_FIREBASE_API_KEY: 'emulator-only',
          VITE_FIREBASE_AUTH_DOMAIN: 'demo-image-persistence.firebaseapp.com',
          VITE_FIREBASE_PROJECT_ID: 'demo-image-persistence',
          VITE_FIREBASE_APP_ID: 'emulator-only',
          VITE_FIREBASE_STORAGE_BUCKET: 'demo-image-persistence.appspot.com',
          VITE_FIREBASE_DATABASE_URL: 'https://demo-image-persistence-default-rtdb.firebaseio.com',
          VITE_USE_FIREBASE_EMULATOR: 'true',
          VITE_FIREBASE_SYNC_ACCESS_FUNCTION_REGION: 'us-central1',
        }
      : { VITE_FIREBASE_API_KEY: '' },
)
const server = await createServer({
  root: fileURLToPath(new URL('../apps/whiteboard', import.meta.url)),
  server: { host: '127.0.0.1', port: 15179, strictPort: true, hmr: false },
})
await server.listen()
const browser = await puppeteer.launch({
  executablePath: chromePath(),
  headless: true,
})
const dataURL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aOioAAAAASUVORK5CYII='
const fixtureDir = await mkdtemp(join(tmpdir(), 'image-e2e-'))
const fixturePath = join(fixtureDir, 'uploaded-image.png')
await writeFile(fixturePath, Buffer.from(dataURL.split(',')[1], 'base64'))
try {
  const page = await browser.newPage()
  // Only generated test boards are used here; allow reload while background
  // cloud sync settles after the deliberately metadata-only local snapshot.
  page.on('dialog', (dialog) => (dialog.type() === 'beforeunload' ? dialog.accept() : dialog.dismiss()))
  // Chromium cannot intercept the OS File System Access picker. Exercise
  // Excalidraw's supported HTML file-input fallback through the real toolbar.
  await page.evaluateOnNewDocument(() => {
    delete window.showOpenFilePicker
  })
  await page.goto('http://127.0.0.1:15179/', { waitUntil: 'domcontentloaded' })
  if (cloud) {
    // v2 image traffic: Storage uploads of boards/{id}/files/{fileId} and media downloads of them.
    const storageRequests = []
    page.on('request', (request) => {
      const url = new URL(request.url())
      if (!url.pathname.startsWith('/v0/b/')) return
      const name = url.searchParams.get('name') ?? decodeURIComponent(url.pathname.split('/o/')[1] ?? '')
      if (!/^boards\/[^/]+\/files\/[^/?]+$/.test(name)) return
      storageRequests.push({
        method: request.method(),
        name,
        operation: request.method() === 'POST' ? 'upload' : url.searchParams.get('alt') === 'media' ? 'read' : 'stat',
      })
    })
    const uploads = () => storageRequests.filter((request) => request.operation === 'upload').length
    const result = await page.evaluate(async (dataURL) => {
      const { exerciseCloudAssets } = await import('/tests/image-cloud-fixture.ts')
      return exerciseCloudAssets(dataURL)
    }, dataURL)
    assert.equal(result.privateInlineBytes, '', 'The private head object holds file metadata only')
    assert.equal(result.sharedInlineBytes, '', 'The shared head object holds file metadata only')
    assert.ok(result.privateFileIds.includes('asset'), 'The head object lists the image in fileIds')
    assert.equal(result.privateRestored, dataURL, 'Private image bytes round-trip through Storage')
    assert.equal(result.sharedRestored, dataURL, 'The share reader hydrates the shared image')
    assert.notEqual(result.privateOutsiderRead, 'ok', 'An outsider cannot read a private image')
    assert.equal(result.sharedOutsiderRead, 'ok', 'A link visitor can read the shared image')
    assert.equal(uploads(), 2, 'One upload per board image (boards/{id}/files/asset)')
    await page.reload({ waitUntil: 'domcontentloaded' })
    const beforeMove = uploads()
    const moved = await page.evaluate(async (id) => {
      const { moveImage } = await import('/tests/image-cloud-fixture.ts')
      return moveImage(id)
    }, result.sharedId)
    assert.equal(moved.x, 60)
    assert.equal(moved.fileId, 'asset')
    assert.equal(uploads() - beforeMove, 0, 'Moving an existing image after reload must not upload its bytes again')
    await page.goto(`http://127.0.0.1:15179/boards/${result.sharedId}`, { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => Boolean(window.__excalidrawAPI?.getFiles().asset?.dataURL))
    await page.click('[data-testid="toolbar-selection"]')
    // Let the initial auto-center and snapshot hydration settle before measuring.
    await new Promise((resolve) => setTimeout(resolve, 700))
    const beforeDragRequests = storageRequests.length
    for (let drag = 0; drag < 3; drag++) {
      const position = await page.evaluate(() => {
        const api = window.__excalidrawAPI
        const element = api.getSceneElements().find((el) => el.fileId === 'asset')
        const state = api.getAppState()
        return {
          sceneX: element.x,
          sceneY: element.y,
          x: (element.x + element.width / 2 + state.scrollX) * state.zoom.value + state.offsetLeft,
          y: (element.y + element.height / 2 + state.scrollY) * state.zoom.value + state.offsetTop,
        }
      })
      await page.mouse.move(position.x, position.y)
      await page.mouse.down()
      await page.mouse.move(position.x + 40, position.y + 25, { steps: 8 })
      await page.mouse.up()
      await page.waitForFunction(
        (oldX) => window.__excalidrawAPI.getSceneElements().find((el) => el.fileId === 'asset').x !== oldX,
        {},
        position.sceneX,
      )
      const expected = await page.evaluate(() => {
        const el = window.__excalidrawAPI.getSceneElements().find((el) => el.fileId === 'asset')
        return { x: el.x, y: el.y }
      })
      await page.waitForFunction(
        async ({ boardId, expected }) => {
          const { readCommittedPosition } = await import('/tests/image-cloud-fixture.ts')
          const saved = await readCommittedPosition(boardId)
          return saved.x === expected.x && saved.y === expected.y && saved.dataURL === ''
        },
        {},
        { boardId: result.sharedId, expected },
      )
    }
    const dragRequests = storageRequests.slice(beforeDragRequests)
    assert.equal(
      dragRequests.filter((request) => ['upload', 'read'].includes(request.operation)).length,
      0,
      'Real mouse drags must not upload or download image bytes',
    )
    console.log('PASS: real editor mouse drags persist positions with zero image upload/download calls')
    console.log('PASS: network asserts one upload per board image and zero uploads for three moves after reload')
    console.log(
      'PASS: private/shared cloud image round trips; head objects exclude bytes; private images closed to outsiders',
    )
    const dialogBoardId = await page.evaluate(async (dataURL) => {
      const { createPrivateImageBoard } = await import('/tests/image-cloud-fixture.ts')
      return createPrivateImageBoard(dataURL)
    }, dataURL)
    assert.equal(
      await page.evaluate(async (id) => (await import('/tests/image-cloud-fixture.ts')).outsiderCanReadImage(id), dialogBoardId),
      false,
      'The unshared image is closed to outsiders',
    )
    await page.goto(`http://127.0.0.1:15179/boards/${dialogBoardId}`, { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => Boolean(window.__excalidrawAPI?.getFiles().asset?.dataURL))
    await page.click('button[title="Share board"]')
    await page.waitForSelector('.google-share-dialog')
    // The merged sharing dialog saves policy changes once; unchanged Done only closes.
    for (let attempt = 0; ; attempt++) {
      await page.click('[aria-label="General access setting"]')
      if (await page.waitForSelector('.google-share-dropdown-item', { timeout: 3000 }).then(() => true, () => false)) break
      if (attempt >= 4) throw new Error('The general access menu did not open')
    }
    await page.click('.google-share-dropdown-item:last-child')
    await page.waitForFunction(() => !document.querySelector('button.google-share-done-btn')?.disabled)

    const done = await page.$('button.google-share-done-btn')
    assert.ok(done, 'Sharing dialog exposes Done')
    await done.click()
    await page.waitForSelector('.google-share-dialog', { hidden: true })
    // Images live once per board (ADR 008): sharing changes access, not paths (B84 obsolete).
    await page.waitForFunction(
      async (boardId) => (await import('/tests/image-cloud-fixture.ts')).outsiderCanReadImage(boardId),
      { polling: 500, timeout: 30_000 },
      dialogBoardId,
    )
    console.log('PASS: the real Share dialog opens the existing image to link visitors without copying it')
    await page.evaluate(async (boardId) => {
      const { persistMetadataOnlyLocalScene } = await import('/tests/image-cloud-fixture.ts')
      await persistMetadataOnlyLocalScene(boardId)
    }, dialogBoardId)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => Boolean(window.__excalidrawAPI?.getFiles().asset?.dataURL))
    assert.equal(await page.evaluate(() => window.__excalidrawAPI.getFiles().asset.dataURL), dataURL)
    console.log('PASS: reload hydrates bytes when the local record holds only image metadata (B85)')
    await page.goto('http://127.0.0.1:15179/', { waitUntil: 'domcontentloaded' })
    const lifecycle = await page.evaluate(
      async ({ boardId, dataURL }) => {
        const { exerciseAssetLifecycle } = await import('/tests/image-cloud-fixture.ts')
        return exerciseAssetLifecycle(boardId, dataURL)
      },
      { boardId: dialogBoardId, dataURL },
    )
    assert.ok(
      Object.values(lifecycle).every((value) => value === true),
      JSON.stringify(lifecycle),
    )
    console.log(
      'PASS: image tombstones retain bytes; files immutable for clients; link roles gate reads/uploads; board/project/share soft delete denies reads until restored',
    )
  } else {
    const boardId = await page.evaluate(async () => {
      const { workspaceApi } = await import('/src/features/workspace/workspace-api.ts')
      const project = await workspaceApi.createProject('Image regression')
      return (await workspaceApi.createBoard(project.id, 'Uploaded image')).id
    })
    await page.goto(`http://127.0.0.1:15179/boards/${boardId}`, { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => Boolean(window.__excalidrawAPI))
    const chooserPromise = page.waitForFileChooser()
    await page.click('[data-testid="toolbar-image"]')
    const chooser = await chooserPromise
    await chooser.accept([fixturePath])
    await page.waitForFunction(() => Boolean(window.__excalidrawAPI.getAppState().pendingImageElementId))
    await page.waitForFunction(() => Object.keys(window.__excalidrawAPI.getFiles()).length > 0)
    await page.mouse.click(400, 350)
    await page.waitForFunction(() =>
      window.__excalidrawAPI.getSceneElements().some((element) => element.type === 'image'),
    )
    const fileId = await page.evaluate(
      () => window.__excalidrawAPI.getSceneElements().find((element) => element.type === 'image').fileId,
    )
    const uploadedDataURL = await page.evaluate((id) => window.__excalidrawAPI.getFiles()[id].dataURL, fileId)
    await page.waitForFunction(
      async ({ id, fileId }) => {
        const { readLocalFormatScene } = await import('/tests/image-formats-fixture.ts')
        const board = await readLocalFormatScene(id)
        return Boolean(board?.scene.files?.[fileId]?.dataURL)
      },
      {},
      { id: boardId, fileId },
    )
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => Boolean(window.__excalidrawAPI))
    const restored = await page.evaluate((id) => window.__excalidrawAPI.getFiles()[id]?.dataURL, fileId)
    assert.equal(restored, uploadedDataURL, 'Uploaded image bytes must be restored after reload')
    // Excalidraw can deliver file bytes after the element itself was saved.
    await page.evaluate(async () => {
      const { convertToExcalidrawElements } = await import('/node_modules/.vite/deps/@excalidraw_excalidraw.js')
      const api = window.__excalidrawAPI
      window.__setUserInteracted()
      api.updateScene({
        elements: [
          ...api.getSceneElements(),
          ...convertToExcalidrawElements(
            [
              {
                id: 'late-element',
                type: 'image',
                fileId: 'late-image',
                status: 'saved',
                x: 250,
                y: 100,
                width: 100,
                height: 100,
              },
            ],
            { regenerateIds: false },
          ),
        ],
      })
    })
    await page.waitForFunction(
      async (id) => {
        const { readLocalFormatScene } = await import('/tests/image-formats-fixture.ts')
        return (await readLocalFormatScene(id))?.scene.elements.some((el) => el.fileId === 'late-image')
      },
      {},
      boardId,
    )
    await page.evaluate((dataURL) => {
      window.__excalidrawAPI.addFiles([{ id: 'late-image', dataURL, mimeType: 'image/png', created: 2 }])
    }, dataURL)
    await page.waitForFunction(
      async (id) => {
        const { readLocalFormatScene } = await import('/tests/image-formats-fixture.ts')
        return Boolean((await readLocalFormatScene(id))?.scene.files?.['late-image']?.dataURL)
      },
      {},
      boardId,
    )
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => Boolean(window.__excalidrawAPI))
    assert.equal(await page.evaluate(() => window.__excalidrawAPI.getFiles()['late-image']?.dataURL), dataURL)
    console.log('PASS: uploaded images and later file-only changes survive save and page reload')
  }
} finally {
  await browser.close()
  await server.close()
  await rm(fixtureDir, { recursive: true })
}
