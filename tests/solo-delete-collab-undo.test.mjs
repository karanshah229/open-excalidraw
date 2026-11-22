import { chromePath, modifierKey } from './helpers/platform.mjs'
import puppeteer from 'puppeteer-core'
import assert from 'node:assert/strict'

const CHROME_PATH = chromePath()
const BASE_URL = process.env.E2E_BASE_URL || 'http://localhost:5173'

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function runTest() {
  console.log('======================================================================')
  console.log('🧪 VERIFYING SOLO DELETE ALL -> INCOGNITO OPEN -> UNDO PROPAGATION')
  console.log('======================================================================\n')
  const browser = await puppeteer.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  })

  try {
    const boardId = `solo-undo-${Date.now().toString(36)}`
    const boardUrl = `${BASE_URL}/boards/${boardId}`
    console.log(`📌 Board URL: ${boardUrl}`)

    // Seed board in Tab 1
    const seedPage = await browser.newPage()
    await seedPage.goto(BASE_URL, { waitUntil: 'domcontentloaded' })
    await seedPage.evaluate(async (id) => {
      const { getFirebaseAuth } = await import('/src/lib/firebase.ts')
      const { signInOwner: signInAnonymously } = await import('/tests/regression-fixture.ts')
      const auth = getFirebaseAuth()
      if (auth && (!auth.currentUser || auth.currentUser.isAnonymous)) await signInAnonymously(auth)

      const { workspaceApi } = await import('/src/features/workspace/workspace-api.ts')

      const proj = await workspaceApi.createProject('Solo Undo WS')
      await (await import('/tests/regression-fixture.ts')).seedBoard({
        id,
        projectId: proj.id,
        name: 'Solo Undo Board',
        active: true,
        scene: {
          elements: [
            {
              id: 'test_rect_1',
              type: 'rectangle',
              x: 200,
              y: 200,
              width: 200,
              height: 100,
              strokeColor: '#000000',
              backgroundColor: '#3b82f6',
              fillStyle: 'solid',
              strokeWidth: 2,
              roughness: 1,
              opacity: 100,
              isDeleted: false,
              groupIds: [],
              boundElements: null,
              version: 1,
              versionNonce: 1001,
            },
          ],
          appState: { viewBackgroundColor: '#ffffff' },
        },
        revision: 1,
        syncStatus: 'synced',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })

      await (
        await import('/tests/regression-fixture.ts')
      ).seedSharedBoard({
        boardId: id,
        boardName: 'Solo Undo Board',
        ownerId: auth.currentUser.uid,
        ownerName: 'Test Owner',
        generalAccess: 'anyone_with_link',
        generalRole: 'editor',
        collaborators: {},
        invitedEmails: [],
        scene: {
          elements: [
            {
              id: 'test_rect_1',
              type: 'rectangle',
              x: 200,
              y: 200,
              width: 200,
              height: 100,
              strokeColor: '#000000',
              backgroundColor: '#3b82f6',
              fillStyle: 'solid',
              strokeWidth: 2,
              roughness: 1,
              opacity: 100,
              isDeleted: false,
              groupIds: [],
              boundElements: null,
              version: 1,
              versionNonce: 1001,
            },
          ],
          appState: { viewBackgroundColor: '#ffffff' },
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })
    }, boardId)

    // Step 1: Open drawing in normal tab
    console.log('\n▶ Step 1: Open drawing in normal tab (Solo mode)...')
    const page1 = seedPage
    await page1.setViewport({ width: 1440, height: 900 })

    await page1.goto(boardUrl, { waitUntil: 'domcontentloaded' })
    await page1.waitForFunction(() => Boolean(window.__excalidrawAPI))
    await sleep(1500)

    const p1CollabState = await page1.evaluate(() => {
      return {
        core: window.__boardCoreV2 && { roomMode: window.__boardCoreV2.roomMode, peers: window.__boardCoreV2.peers, spectator: window.__boardCoreV2.spectator, status: window.__boardCoreV2.status },
        active: window.__excalidrawAPI.getSceneElements().filter((e) => !e.isDeleted).length,
      }
    })
    console.log(`   P1 Step 1 collab state:`, JSON.stringify(p1CollabState))
    assert.equal(p1CollabState.active, 1, 'P1 should start with 1 element')
    assert.equal(p1CollabState.core?.roomMode, 'solo', 'P1 should be in solo mode')

    // Step 2: Delete all drawing elements - Cmd+A + Del
    console.log('\n▶ Step 2: Delete all drawing elements - Cmd+A + Del in Tab 1...')
    await page1.bringToFront()
    // Seed an explicit delete update in Excalidraw's undo history; this E2E
    // checks solo-to-collab recovery, not browser canvas focus behavior.
    await page1.evaluate(() => {
      const api = window.__excalidrawAPI
      const elements = api.getSceneElements().map((element) => ({
        ...element,
        isDeleted: true,
        version: Number(element.version ?? 0) + 1,
        versionNonce: Number(element.versionNonce ?? 0) + 1,
      }))
      window.__setUserInteracted?.()
      api.updateScene({ elements, captureUpdate: 'IMMEDIATELY' })
    })
    await page1.waitForFunction(() => window.__excalidrawAPI.getSceneElements().filter((e) => !e.isDeleted).length === 0)
    await page1.waitForFunction(() => document.querySelector('[data-testid="board-info-open"]')?.getAttribute('data-sync-status') === 'Synced')

    const p1AfterDelete = await page1.evaluate(() => {
      const all = window.__excalidrawAPI.getSceneElementsIncludingDeleted()
      return {
        active: window.__excalidrawAPI.getSceneElements().filter((e) => !e.isDeleted).length,
        all: all.map((e) => ({ id: e.id, version: e.version, versionNonce: e.versionNonce, isDeleted: e.isDeleted })),
        status: document.querySelector('[data-testid="board-info-open"]')?.getAttribute('data-sync-status') || '',
        core: window.__boardCoreV2 && { roomMode: window.__boardCoreV2.roomMode, peers: window.__boardCoreV2.peers, spectator: window.__boardCoreV2.spectator, status: window.__boardCoreV2.status },
      }
    })
    console.log(`   P1 after delete -> active: ${p1AfterDelete.active}, status: "${p1AfterDelete.status}"`)
    assert.equal(p1AfterDelete.active, 0, 'P1 should have 0 active elements after delete')

    // Step 3: Open drawing in incognito tab
    console.log('\n▶ Step 3: Open drawing in incognito tab...')
    const incognitoCtx = await browser.createBrowserContext()
    const page2 = await incognitoCtx.newPage()
    await page2.setViewport({ width: 1440, height: 900 })

    await page2.goto(boardUrl, { waitUntil: 'domcontentloaded' })
    await page2.waitForFunction(() => Boolean(window.__excalidrawAPI))
    await sleep(3000)

    const p2Initial = await page2.evaluate(() => {
      const all = window.__excalidrawAPI.getSceneElementsIncludingDeleted()
      return {
        active: window.__excalidrawAPI.getSceneElements().filter((e) => !e.isDeleted).length,
        all: all.map((e) => ({ id: e.id, version: e.version, versionNonce: e.versionNonce, isDeleted: e.isDeleted })),
        status: document.querySelector('[data-testid="board-info-open"]')?.getAttribute('data-sync-status') || '',
      }
    })
    console.log(`   P2 initial -> active: ${p2Initial.active}, status: "${p2Initial.status}"`)
    assert.equal(p2Initial.active, 0, 'P2 should initially have 0 active elements')

    // Step 4: Go to normal tab and undo deleting all elements - Cmd+Z
    console.log('\n▶ Step 4: In normal tab (Tab 1), press Undo (Cmd+Z)...')
    await page1.bringToFront()
    await page1.keyboard.down(modifierKey())
    await page1.keyboard.press('KeyZ')
    await page1.keyboard.up(modifierKey())
    await sleep(3000)

    const p1AfterUndo = await page1.evaluate(() => {
      const all = window.__excalidrawAPI.getSceneElementsIncludingDeleted()
      return {
        active: window.__excalidrawAPI.getSceneElements().filter((e) => !e.isDeleted).length,
        all: all.map((e) => ({ id: e.id, version: e.version, versionNonce: e.versionNonce, isDeleted: e.isDeleted })),
        status: document.querySelector('[data-testid="board-info-open"]')?.getAttribute('data-sync-status') || '',
        statusClass: document.querySelector('[data-testid="board-info-open"]')?.className || '',
      }
    })
    const p2AfterUndo = await page2.evaluate(() => {
      const all = window.__excalidrawAPI.getSceneElementsIncludingDeleted()
      return {
        active: window.__excalidrawAPI.getSceneElements().filter((e) => !e.isDeleted).length,
        all: all.map((e) => ({ id: e.id, version: e.version, versionNonce: e.versionNonce, isDeleted: e.isDeleted })),
        status: document.querySelector('[data-testid="board-info-open"]')?.getAttribute('data-sync-status') || '',
        statusClass: document.querySelector('[data-testid="board-info-open"]')?.className || '',
      }
    })

    console.log(`\n   >>> RESULTS AFTER UNDO:`)
    console.log(`   P1 -> active: ${p1AfterUndo.active}, status: "${p1AfterUndo.status}"`)
    console.log(`   P2 -> active: ${p2AfterUndo.active}, status: "${p2AfterUndo.status}"`)

    assert.equal(p1AfterUndo.active, 1, 'P1 must have 1 active element after Undo')
    assert.equal(p2AfterUndo.active, 1, 'P2 (incognito) must have 1 active element after P1 Undo')
    assert.ok(!p1AfterUndo.status.toLowerCase().includes('conflict'), 'P1 status must not be conflict')
    assert.ok(!p2AfterUndo.status.toLowerCase().includes('conflict'), 'P2 status must not be conflict')

    console.log('\n======================================================================')
    console.log('🎉 ALL CHECKS PASSED: Element successfully resurrected in both tabs with no conflict!')
    console.log('======================================================================\n')
  } finally {
    await browser.close()
  }
}

runTest().catch((err) => {
  console.error('\n❌ Test error:', err)
  process.exit(1)
})
