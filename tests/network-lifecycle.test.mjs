import { chromePath } from './helpers/platform.mjs'
import { collabState } from './helpers/collab-state.mjs'
import puppeteer from 'puppeteer-core'
import assert from 'node:assert/strict'

const CHROME_PATH = chromePath()
const BASE_URL = process.env.E2E_BASE_URL || 'http://localhost:5173'

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isRtdbWsUrl(url) {
  return Boolean(url && url.includes('/.ws?v='))
}

function isFirestoreApiRequest(url) {
  return Boolean(
    url &&
    (url.includes('firestore.googleapis.com') || url.includes('/google.firestore.v1.Firestore/')) &&
    !url.includes('Listen'),
  )
}

async function runNetworkLifecycleTest() {
  console.log('======================================================================')
  console.log('🧪 RUNNING NETWORK-SPECIFIC PUPPETEER TEST SUITE')
  console.log('======================================================================\n')

  const browser = await puppeteer.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  })

  try {
    const boardId = `net-${Date.now().toString(36)}`
    const boardUrl = `${BASE_URL}/boards/${boardId}`
    console.log(`📌 Test Board: ${boardUrl}\n`)

    // -------------------------------------------------------------
    // SETUP: Seed board and share configuration
    // -------------------------------------------------------------
    const seedPage = await browser.newPage()
    await seedPage.goto(BASE_URL, { waitUntil: 'domcontentloaded' })
    await seedPage.evaluate(async (id) => {
      const { getFirebaseAuth } = await import('/src/lib/firebase.ts')
      const { signInOwner: signInAnonymously } = await import('/tests/regression-fixture.ts')
      const auth = getFirebaseAuth()
      if (auth && (!auth.currentUser || auth.currentUser.isAnonymous)) await signInAnonymously(auth)

      const { workspaceApi } = await import('/src/features/workspace/workspace-api.ts')
      const proj = await workspaceApi.createProject('Network Test WS')
      await (await import('/tests/regression-fixture.ts')).seedBoard({
        id,
        projectId: proj.id,
        name: 'Network Test Canvas',
        active: true,
        scene: {
          elements: [
            {
              id: 'initial_box',
              type: 'rectangle',
              x: 100,
              y: 100,
              width: 200,
              height: 120,
              strokeColor: '#3b82f6',
              backgroundColor: '#1e3a8a',
              fillStyle: 'solid',
              strokeWidth: 2,
              roughness: 1,
              opacity: 100,
              isDeleted: false,
              version: 1,
              versionNonce: 1001,
            },
          ],
          appState: { viewBackgroundColor: '#121212' },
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
        boardName: 'Network Test Canvas',
        ownerId: auth.currentUser.uid,
        ownerName: 'Network Host',
        generalAccess: 'anyone_with_link',
        generalRole: 'editor',
        collaborators: {},
        invitedEmails: [],
        scene: {
          elements: [
            {
              id: 'initial_box',
              type: 'rectangle',
              x: 100,
              y: 100,
              width: 200,
              height: 120,
              strokeColor: '#3b82f6',
              backgroundColor: '#1e3a8a',
              fillStyle: 'solid',
              strokeWidth: 2,
              roughness: 1,
              opacity: 100,
              isDeleted: false,
              version: 1,
              versionNonce: 1001,
            },
          ],
          appState: { viewBackgroundColor: '#121212' },
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })
    }, boardId)

    // -------------------------------------------------------------
    // STEP 1: Solo mode keeps only the connection-owned session lobby alive.
    // -------------------------------------------------------------
    console.log('▶ Step 1: Open board URL in Window 1 (Solo mode)...')
    const page1 = seedPage
    await page1.setViewport({ width: 1440, height: 900 })

    const cdp1 = await page1.createCDPSession()
    await cdp1.send('Network.enable')

    const p1RtdbSockets = new Map() // requestId -> { url, open: true }
    const p1HttpRequests = []
    const p1BoardWrites = []
    const p1WsFramesSent = []

    cdp1.on('Network.webSocketCreated', (e) => {
      if (isRtdbWsUrl(e.url)) {
        p1RtdbSockets.set(e.requestId, { url: e.url, open: true })
        console.log('   [P1 Network] RTDB WebSocket CREATED:', e.url.split('?')[0])
      }
    })

    cdp1.on('Network.webSocketClosed', (e) => {
      if (p1RtdbSockets.has(e.requestId)) {
        p1RtdbSockets.get(e.requestId).open = false
        console.log('   [P1 Network] RTDB WebSocket CLOSED:', e.requestId)
      }
    })

    cdp1.on('Network.webSocketFrameSent', (e) => {
      if (p1RtdbSockets.has(e.requestId)) {
        p1WsFramesSent.push(e.response.payloadData)
      }
    })

    cdp1.on('Network.requestWillBeSent', (e) => {
      if (isFirestoreApiRequest(e.request.url)) {
        p1HttpRequests.push({
          method: e.request.method,
          url: e.request.url,
          postData: e.request.postData,
        })
      }
      // v2 save path: the gzip scene object goes to Storage, then the head is a Firestore
      // transaction (REST Commit) on sceneHeads/{id}.
      const url = e.request.url
      if (e.request.method === 'POST' && url.includes('/v0/b/') && decodeURIComponent(url).includes(`boards/${boardId}/scenes/`))
        p1BoardWrites.push({ endpoint: 'scene-object', url })
      else if (
        e.request.method === 'POST' &&
        (url.includes('/documents:commit') || url.includes('/google.firestore.v1.Firestore/Commit'))
      )
        p1BoardWrites.push({ endpoint: 'head-commit', url, postData: e.request.postData })
    })

    await page1.goto(boardUrl, { waitUntil: 'domcontentloaded' })
    await page1.waitForFunction(() => Boolean(window.__excalidrawAPI))
    await sleep(2000)

    let soloState = await collabState(page1)
    for (let i = 0; i < 20 && soloState.sessions !== 1; i++) {
      await sleep(500)
      soloState = await collabState(page1)
    }
    assert.equal(soloState.sessions, 1, 'Step 1 Failed: the solo session must be registered in rooms/{id}/sessions')
    assert.equal(soloState.roomMode, 'solo', 'Step 1 Failed: one session must remain in solo mode')
    console.log('   ✓ Step 1 Passed: room session registered; scene collaboration remains disabled')

    // -------------------------------------------------------------
    // STEP 2: Make changes - expect an API call with board state being sent
    // -------------------------------------------------------------
    console.log('\n▶ Step 2: Make changes in Window 1 (Solo mode)...')
    p1HttpRequests.length = 0
    p1BoardWrites.length = 0
    p1WsFramesSent.length = 0

    await page1.evaluate(() => {
      window.__setUserInteracted?.()
      const api = window.__excalidrawAPI
      const prev = api.getSceneElements()
      const updated = prev.map((el) =>
        el.id === 'initial_box' ? { ...el, strokeColor: '#e11d48', version: el.version + 1 } : el,
      )
      api.updateScene({ elements: updated })
      // Simulate Excalidraw onChange trigger
      window.__triggerSceneChange?.(updated)
    })

    // Wait for debounced save and REST API call
    // The v2 save: one REST commit (a delta document, or the head after a new scene object).
    let restCallMade = false
    for (let i = 0; i < 12; i++) {
      await sleep(500)
      if (p1BoardWrites.some((call) => call.endpoint === 'head-commit')) {
        restCallMade = true
        break
      }
    }

    console.log(`   P1 board writes: ${p1BoardWrites.map((call) => call.endpoint).join(', ')}`)
    console.log(`   P1 RTDB WS frames sent: ${p1WsFramesSent.length}`)
    assert.ok(restCallMade, 'Step 2 Failed: Expected an API call updating board state (head commit)')
    // A small edit is saved as a delta document (sceneHeads/{id}/deltas/{deltaId}); a large one as a
    // new scene object plus the head. Either way this board's own scene path is written.
    const savedScene = () =>
      p1BoardWrites.some(
        (call) =>
          call.endpoint === 'scene-object' || String(call.postData ?? '').includes(`/sceneHeads/${boardId}/deltas/`),
      )
    assert.ok(savedScene(), 'Step 2 Failed: Expected a scene delta or a scene object upload')
    assert.equal((await collabState(page1)).roomMode, 'solo')
    console.log('   ✓ Step 2 Passed: solo edit persisted without enabling scene collaboration')

    // -------------------------------------------------------------
    // STEP 3: Open board URL in another window - Should auto upgrade
    // -------------------------------------------------------------
    console.log('\n▶ Step 3: Open board URL in Window 2 (Trigger Auto-Upgrade)...')
    const incognitoContext = await browser.createBrowserContext()
    const page2 = await incognitoContext.newPage()
    await page2.setViewport({ width: 1440, height: 900 })

    const cdp2 = await page2.target().createCDPSession()
    await cdp2.send('Network.enable')
    const p2RtdbSockets = new Map()
    const p2WsFramesSent = []
    cdp2.on('Network.webSocketCreated', (e) => {
      if (isRtdbWsUrl(e.url)) {
        p2RtdbSockets.set(e.requestId, { url: e.url, open: true })
        console.log('   [P2 Network] RTDB WebSocket CREATED:', e.url.split('?')[0])
      }
    })
    cdp2.on('Network.webSocketClosed', (e) => {
      if (p2RtdbSockets.has(e.requestId)) {
        p2RtdbSockets.get(e.requestId).open = false
        console.log('   [P2 Network] RTDB WebSocket CLOSED:', e.requestId)
      }
    })
    cdp2.on('Network.webSocketFrameSent', (e) => {
      if (p2RtdbSockets.has(e.requestId)) {
        p2WsFramesSent.push(e.response.payloadData)
      }
    })

    await page2.goto(boardUrl, { waitUntil: 'domcontentloaded' })
    await page2.waitForFunction(() => Boolean(window.__excalidrawAPI))

    await Promise.all(
      [page1, page2].map((page) =>
        page.waitForFunction(() => window.__boardCoreV2?.roomMode === 'collab' && window.__boardCoreV2.peers >= 1, {
          timeout: 30_000,
        }),
      ),
    )

    await page1.waitForSelector('.collab-avatar', { timeout: 10000 })
    await page2.waitForSelector('.collab-avatar', { timeout: 10000 })
    assert.equal((await collabState(page1)).sessions, 2, 'Step 3 Failed: both sessions are in rooms/{id}/sessions')
    console.log('   ✓ Step 3 Passed: both windows upgraded to live scene collaboration')

    // -------------------------------------------------------------
    // STEP 4: Make changes in both boards - via sockets only, updates reflect
    // -------------------------------------------------------------
    console.log('\n▶ Step 4: Make changes in both boards (Live WebSocket-only sync)...')
    p1HttpRequests.length = 0
    p1WsFramesSent.length = 0
    p2WsFramesSent.length = 0

    const newGuestShapeId = `guest_rect_${Date.now().toString(36)}`

    // Window 2 adds a shape
    await page2.evaluate(async (id) => {
      window.__setUserInteracted?.()
      const api = window.__excalidrawAPI
      const prev = api.getSceneElements()
      const { convertToExcalidrawElements } = await import('/tests/frame-reload-fixture.ts')
      const [converted] = convertToExcalidrawElements(
        [
          {
            id,
            type: 'rectangle',
            x: 400,
            y: 250,
            width: 180,
            height: 90,
            strokeColor: '#10b981',
            backgroundColor: '#064e3b',
            fillStyle: 'solid',
            strokeWidth: 2,
            roughness: 1,
            opacity: 100,
            isDeleted: false,
            version: 2,
            versionNonce: 2002,
          },
        ],
        { regenerateIds: false },
      )
      const next = [...prev, converted]
      api.updateScene({ elements: next, captureUpdate: 'IMMEDIATELY' })
    }, newGuestShapeId)

    // Verify it arrives in Window 1
    let syncedInP1 = false
    for (let i = 0; i < 8; i++) {
      await sleep(500)
      const elementsInP1 = await page1.evaluate(() => window.__excalidrawAPI.getSceneElements().map((e) => e.id))
      if (elementsInP1.includes(newGuestShapeId)) {
        syncedInP1 = true
        break
      }
    }
    assert.ok(syncedInP1, 'Step 4 Failed: Window 2 shape must arrive in Window 1 via WebSocket')

    // Window 1 modifies initial_box color
    await page1.evaluate(() => {
      window.__setUserInteracted?.()
      const api = window.__excalidrawAPI
      const prev = api.getSceneElements()
      const updated = prev.map((el) =>
        el.id === 'initial_box' ? { ...el, strokeColor: '#a855f7', version: el.version + 1, versionNonce: 3003 } : el,
      )
      api.updateScene({ elements: updated, captureUpdate: 'IMMEDIATELY' })
    })

    // Verify it arrives in Window 2
    let syncedInP2 = false
    for (let i = 0; i < 8; i++) {
      await sleep(500)
      const initialBoxInP2 = await page2.evaluate(() => {
        const el = window.__excalidrawAPI.getSceneElements().find((e) => e.id === 'initial_box')
        return el ? el.strokeColor : null
      })
      if (initialBoxInP2 === '#a855f7') {
        syncedInP2 = true
        break
      }
    }
    assert.ok(syncedInP2, 'Step 4 Failed: Window 1 modification must arrive in Window 2 via WebSocket')
    console.log('   ✓ Step 4 Passed: bidirectional scene synchronization verified')

    // -------------------------------------------------------------
    // STEP 5: Closing a peer downgrades scene collaboration while preserving
    // the lightweight active-session lobby for future peers.
    // -------------------------------------------------------------
    console.log('\n▶ Step 5: Close Window 2 (Trigger Auto-Downgrade in Window 1)...')
    await page2.evaluate(() => {
      window.dispatchEvent(new Event('beforeunload'))
    })
    await sleep(250)
    await page2.close()
    await incognitoContext.close()

    await page1.waitForFunction(() => window.__boardCoreV2?.roomMode === 'solo', { timeout: 30_000 })
    let afterLeave = await collabState(page1)
    for (let i = 0; i < 20 && afterLeave.sessions !== 1; i++) {
      await sleep(500)
      afterLeave = await collabState(page1)
    }
    assert.equal(afterLeave.sessions, 1, 'Step 5 Failed: the closed peer leaves rooms/{id}/sessions')

    const finalAvatars = await page1.evaluate(() => document.querySelectorAll('.collab-avatar').length)
    assert.equal(finalAvatars, 0, 'Step 5 Failed: Collaborator avatars must return to 0')
    console.log('   ✓ Step 5 Passed: Window 1 downgraded to solo mode and cleared avatars')

    // -------------------------------------------------------------
    // STEP 6: Make changes in first window board - normal rest api call should be made
    // -------------------------------------------------------------
    console.log('\n▶ Step 6: Make changes in Window 1 after downgrade (Solo mode)...')
    p1HttpRequests.length = 0
    p1BoardWrites.length = 0
    p1WsFramesSent.length = 0

    await page1.evaluate(() => {
      window.__setUserInteracted?.()
      const api = window.__excalidrawAPI
      const prev = api.getSceneElements()
      const updated = prev.map((el) =>
        el.id === 'initial_box' ? { ...el, strokeColor: '#f59e0b', version: el.version + 1, versionNonce: 4004 } : el,
      )
      api.updateScene({ elements: updated })
      // Trigger scene save
      window.__triggerSceneChange?.(updated)
    })

    let step6RestCalled = false
    for (let i = 0; i < 6; i++) {
      await sleep(500)
      if (p1BoardWrites.length > 0) {
        step6RestCalled = true
        break
      }
    }

    console.log(`   P1 board persistence calls made: ${p1BoardWrites.length}`)
    assert.ok(step6RestCalled, 'Step 6 Failed: Expected a board persistence callable after returning to solo mode')
    for (let i = 0; i < 10 && !p1BoardWrites.some((call) => call.endpoint === 'head-commit'); i++) await sleep(500)
    assert.ok(p1BoardWrites.some((call) => call.endpoint === 'head-commit'),
      'Step 6 Failed: the solo edit must be committed to Firestore (a delta or the scene head)')
    assert.ok(savedScene(), 'Step 6 Failed: the solo edit must be saved as a scene delta or a scene object')
    assert.equal((await collabState(page1)).roomMode, 'solo')
    console.log('   ✓ Step 6 Passed: solo changes persist while live scene collaboration stays disabled')

    console.log('\n======================================================================')
    console.log('🎉 ALL 6 NETWORK-SPECIFIC PUPPETEER TESTS PASSED 100%!')
    console.log('======================================================================\n')
  } finally {
    await browser.close()
  }
}

runNetworkLifecycleTest().catch((err) => {
  console.error('\n❌ NETWORK LIFECYCLE TEST FAILED:', err)
  process.exit(1)
})
