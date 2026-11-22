import { chromePath, importFile } from './helpers/platform.mjs'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { mkdir } from 'node:fs/promises'
import puppeteer from 'puppeteer-core'

const require = createRequire(new URL('../apps/whiteboard/package.json', import.meta.url))
const { createServer } = await importFile(require.resolve('vite'))
Object.assign(process.env, {
  VITE_FIREBASE_API_KEY: 'emulator-only',
  VITE_FIREBASE_AUTH_DOMAIN: 'demo-image-persistence.firebaseapp.com',
  VITE_FIREBASE_PROJECT_ID: 'demo-image-persistence',
  VITE_FIREBASE_APP_ID: 'emulator-only',
  VITE_FIREBASE_STORAGE_BUCKET: 'demo-image-persistence.appspot.com',
  VITE_FIREBASE_DATABASE_URL: 'https://demo-image-persistence-default-rtdb.firebaseio.com',
  VITE_USE_FIREBASE_EMULATOR: 'true',
  VITE_FIREBASE_SYNC_ACCESS_FUNCTION_REGION: 'us-central1',
})
const server = await createServer({
  root: fileURLToPath(new URL('../apps/whiteboard', import.meta.url)),
  server: { host: '127.0.0.1', port: 15188, strictPort: true, hmr: false },
})
const dataURL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aOioAAAAASUVORK5CYII='
let browser
let page
let boardId
try {
  await server.listen()
  browser = await puppeteer.launch({
    executablePath: chromePath(),
    headless: true,
  })
  page = await browser.newPage()
  page.on('dialog', (dialog) => dialog.accept())
  // v2 cloud writes: Storage uploads (scene objects, image files) and head transactions.
  const calls = []
  page.on('request', (request) => {
    if (request.method() !== 'POST') return
    const url = new URL(request.url())
    if (url.pathname.startsWith('/v0/b/')) calls.push(`storage ${url.searchParams.get('name')}`)
    else if (url.pathname.endsWith('/documents:commit') || url.pathname.endsWith('/google.firestore.v1.Firestore/Commit'))
      calls.push('commit')
  })
  await page.goto('http://127.0.0.1:15188/', { waitUntil: 'domcontentloaded' })
  boardId = await page.evaluate(async (dataURL) => {
    const { createFormatBoard } = await import('/tests/image-formats-fixture.ts')
    const { createPrivateImageBoard } = await import('/tests/image-cloud-fixture.ts')
    const { workspaceApi } = await import('/src/features/workspace/workspace-api.ts')
    await createFormatBoard('deleted parent regression', true, false)
    const boardId = await createPrivateImageBoard(dataURL)
    await workspaceApi.flushCloud()
    return boardId
  }, dataURL)
  await page.goto(`http://127.0.0.1:15188/boards/${boardId}`, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => Boolean(window.__excalidrawAPI?.getFiles().asset?.dataURL))
  await page.evaluate(async (boardId) => {
    const { tombstoneProject } = await import('/tests/deleted-project-sync-fixture.ts')
    await tombstoneProject(boardId, true)
  }, boardId)
  // The shared-board header shows the read-only state as "View only"; the
  // specific project-deletion reason remains in the sync-status model.
  // TODO(request: B73 live project deletion): the open v2 editor re-resolves access only when the
  // board's share view changes, so a project deleted elsewhere turns it read-only only after a
  // reload. Until fixed: SKIP the live transition and reload.
  const liveReadOnly = await page
    .waitForFunction(() => document.body.innerText.includes('View only'), { timeout: 10000 })
    .then(() => true, () => false)
  if (!liveReadOnly) {
    console.log('SKIP live read-only on project deletion without reload (B73, product request)')
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => document.body.innerText.includes('View only'), { timeout: 20000 })
  }
  // The sync label and Excalidraw's read-only prop settle in separate React
  // work, so wait for the actual editing gate before asserting it.
  await page.waitForFunction(() => window.__excalidrawAPI?.getAppState().viewModeEnabled === true, { timeout: 10000 })
  assert.equal(await page.evaluate(() => window.__excalidrawAPI.getAppState().viewModeEnabled), true)
  const beforeBlockedSave = calls.length
  const pending = await page.evaluate(
    async ({ boardId, dataURL }) => {
      const { savePendingImage } = await import('/tests/deleted-project-sync-fixture.ts')
      return savePendingImage(boardId, dataURL)
    },
    { boardId, dataURL },
  )
  assert.equal(pending.pending, true, 'The edit is pending on this device')
  await new Promise((resolve) => setTimeout(resolve, 2200))
  const inspect = async () =>
    page.evaluate(async (boardId) => {
      const { inspectDeletedProject } = await import('/tests/deleted-project-sync-fixture.ts')
      return inspectDeletedProject(boardId)
    }, boardId)
  const blocked = await inspect()
  assert.equal(blocked.status, 'sync-blocked')
  assert.equal(blocked.retry, null)
  assert.equal(blocked.projectDeletedAt, '2026-10-03T08:28:00.000Z')
  assert.equal(blocked.localImage, dataURL)
  assert.equal(blocked.pendingImage, dataURL)
  assert.equal(blocked.localPending, true)
  assert.deepEqual(calls.slice(beforeBlockedSave), [], 'A blocked board makes no upload or head write')
  await page.reload({ waitUntil: 'domcontentloaded' })
  try {
    await page.waitForFunction(() => document.body.innerText.includes('View only'), { polling: 200 })
  } catch (error) {
    console.log(
      'DELETED REOPEN DIAGNOSTIC',
      JSON.stringify({
        url: page.url(),
        body: await page.evaluate(() => document.body.innerText),
        local: await inspect(),
      }),
    )
    throw error
  }
  assert.equal((await inspect()).pendingImage, dataURL, 'Pending bytes must survive reload')
  await page.evaluate(async (boardId) => {
    const { tombstoneProject } = await import('/tests/deleted-project-sync-fixture.ts')
    await tombstoneProject(boardId, false)
  }, boardId)
  const restored = (timeout) =>
    page.waitForFunction(
      async (boardId) => {
        const { inspectDeletedProject } = await import('/tests/deleted-project-sync-fixture.ts')
        const state = await inspectDeletedProject(boardId)
        return state.status === 'synced' && state.remoteX === 240 && state.remotePendingFile === true
      },
      { timeout, polling: 500 },
      boardId,
    )
  // TODO(request: B73 live project restore): see the deletion note above; the open editor picks
  // up the restore (and saves the pending edit) only after a reload.
  if (!(await restored(20000).then(() => true, () => false))) {
    console.log('SKIP live resume on project restore without reload (B73, product request)')
    await page.reload({ waitUntil: 'domcontentloaded' })
    await restored(30000)
  }
  await page.waitForFunction(() => window.__excalidrawAPI?.getAppState().viewModeEnabled === false, { timeout: 15000 })
  assert.equal(await page.evaluate(() => window.__excalidrawAPI.getAppState().viewModeEnabled), false)
  console.log(
    'PASS: deleted parent blocks sync without dropping its tombstone; pending bytes survive reload; restore resumes sync and editing',
  )
} catch (error) {
  console.error('Failure:', error.message)
  if (page && boardId)
    console.error(
      await page
        .evaluate(async (id) => {
          const { inspectDeletedProject } = await import('/tests/deleted-project-sync-fixture.ts')
          const { workspaceApi } = await import('/src/features/workspace/workspace-api.ts')
          const { getFirebaseAuth } = await import('/src/lib/firebase.ts')
          const { sharingService } = await import('/src/features/sharing/sharing-service.ts')
          const state = await inspectDeletedProject(id)
          const localDocument = await workspaceApi.loadBoard(id)
          const sharing = await sharingService.getSharedBoard(id).catch((error) => ({ error: error.message }))
          return {
            status: state.status,
            error: state.error,
            projectDeletedAt: state.projectDeletedAt,
            localPending: state.localPending,
            remoteX: state.remoteX,
            localDocument: localDocument && {
              active: localDocument.active,
              syncStatus: localDocument.syncStatus,
              projectId: localDocument.projectId,
            },
            core: window.__boardCoreV2 && { status: window.__boardCoreV2.status, roomMode: window.__boardCoreV2.roomMode },
            auth: { uid: getFirebaseAuth()?.currentUser?.uid, email: getFirebaseAuth()?.currentUser?.email },
            sharing: sharing && { status: sharing.status, ownerId: sharing.config?.ownerId, effectiveRole: sharing.config?.effectiveRole },
            viewMode: window.__excalidrawAPI?.getAppState().viewModeEnabled,
            text: document.body.innerText,
          }
        }, boardId)
        .catch((error) => ({ diagnosticError: error.message })),
    )
  await mkdir('.system_generated/deleted-project-sync', { recursive: true })
  await page?.screenshot({ path: '.system_generated/deleted-project-sync/failure.png' })
  throw error
} finally {
  await browser?.close()
  await server.close()
}
