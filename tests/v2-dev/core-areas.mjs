// Areas of the core stress suite beyond size/images (see core-stress.mjs for the runner).
// Every area takes ctx = { args, browser, errors, extraBrowsers, log, userPage, state }.
import { createHash, randomUUID } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { devAdmin } from './dev-env.mjs'
import * as L from './core-lib.mjs'
import { addMixedElements, benchPack } from './core-scene-gen.mjs'

const { sleep } = L
const KEY_DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
/** Valid fractional index: integer part of 2 digits ("b" prefix), no fraction. */
const validKey = (i) => 'b' + KEY_DIGITS[Math.floor(i / 62) % 62] + KEY_DIGITS[i % 62]

// ---------------------------------------------------------------- preflight
// Real Firebase enforces a limit the emulators do not: Storage rules may access at most two
// Firestore documents per evaluation. v2CanAccess accesses up to five, so client reads and
// writes of boards that have a head are denied. This area detects that state.
export async function preflightArea(ctx) {
  const { page } = await ctx.userPage('preflight')
  const { boardId } = await L.createBoard(page, 'Preflight')
  await L.openBoard(page, boardId).catch(() => {})
  await sleep(1000)
  const head = await L.waitForAdminHead(boardId)
  const res = {
    boardId,
    headRevision: head.revision,
    headObjectRead: await L.storageProbe(page, head.objectPath, 'get'),
    missingFileWithHead: await L.storageProbe(page, `boards/${boardId}/files/preflight-missing`, 'meta'),
    missingFileNoHead: await L.storageProbe(page, `boards/nohead-${Date.now()}/files/preflight-missing`, 'meta'),
    fileUploadWithHead: await L.storageProbe(page, `boards/${boardId}/files/preflight${Date.now()}`, 'put'),
    sessionStatus: await page.evaluate(() => window.__boardCoreV2?.status),
  }
  res.storageBlocked = res.headObjectRead !== 'ok'
  ctx.state.storageBlocked = res.storageBlocked
  ctx.log('preflight', JSON.stringify(res))
  await page.browserContext().close()
  return res
}

// ---------------------------------------------------------------- versions (trigger)
// Head writes go through the app's own CloudBackend.commitHead (real Firestore rules, real
// trigger). Scene objects are uploaded with the Admin SDK (client Storage access is blocked, see
// preflight); the trigger reads them the same way either way.
export async function versionsArea(ctx) {
  const { bucket, db } = devAdmin()
  const windowWait = ctx.args['version-wait'] !== 'false'
  const { user, page } = await ctx.userPage('ver-owner')
  const { boardId, projectId } = await L.createBoard(page, 'Versions')
  await L.openBoard(page, boardId).catch(() => {})
  let head = await L.waitForAdminHead(boardId)
  const res = { boardId, writes: [], checks: {} }
  let seq = 0
  const write = async (reason, label = null) => {
    const base = head.revision
    const rev = base + 1
    const elements = Array.from({ length: 5 + seq }, (_, i) => ({
      id: `v-${i}`,
      type: 'rectangle',
      x: i * 10 + seq,
      y: 0,
      width: 50,
      height: 50,
      version: seq + 2,
      versionNonce: 1000 + seq,
      isDeleted: false,
      index: validKey(i),
    }))
    seq++
    const object = { formatVersion: 2, elements, appState: { viewBackgroundColor: '#ffffff' }, files: {}, fileIds: [] }
    const bytes = gzipSync(Buffer.from(JSON.stringify(object)))
    const objectPath = `boards/${boardId}/scenes/${rev}-${randomUUID()}.json.gz`
    await bucket.file(objectPath).save(bytes, {
      contentType: 'application/gzip',
      metadata: { metadata: { uploaderUid: user.uid, ownerId: user.uid, projectId } },
    })
    const out = await L.clientCommit(page, boardId, base, {
      objectPath,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      sizeBytes: bytes.length,
      elementCount: elements.length,
      reason,
      label,
      ownerId: user.uid,
      projectId,
    })
    if (!out.ok) throw new Error(`commit failed: ${JSON.stringify(out)}`)
    head = await L.adminHead(boardId)
    const entry = { rev, reason, commitMs: out.t1 - out.t0, committedAt: out.t1, objectPath }
    res.writes.push({ rev, reason, commitMs: entry.commitMs })
    return entry
  }
  const versionDoc = (rev) => db.doc(`sceneHeads/${boardId}/versions/${rev}`).get()
  const waitVersion = async (rev, timeout = 90_000) => {
    const t0 = Date.now()
    for (;;) {
      const snap = await versionDoc(rev)
      if (snap.exists) return { ms: Date.now(), data: snap.data() }
      if (Date.now() - t0 > timeout) return null
      await sleep(200)
    }
  }
  const objectExists = async (path) => (await bucket.file(path).exists())[0]
  const waitGone = async (path, timeout = 90_000) => {
    const t0 = Date.now()
    while (Date.now() - t0 < timeout) {
      if (!(await objectExists(path))) return Date.now()
      await sleep(250)
    }
    return null
  }
  const rev1Path = head.objectPath
  // 1. First edit after the migration head: versions/1 is kept (migrated / first).
  const w2 = await write('edit')
  const v1 = await waitVersion(1)
  res.checks.firstVersion = v1
    ? { latencyMs: v1.ms - w2.committedAt, keptBecause: v1.data.keptBecause, expiresAt: v1.data.expiresAt?.toDate().toISOString() ?? null }
    : 'missing'
  // 2. Four quick edits inside the window: each replaced object is deleted, no new versions.
  const quick = []
  let prev = w2
  for (let i = 0; i < 4; i++) {
    await sleep(1500)
    const w = await write('edit')
    const gone = await waitGone(prev.objectPath)
    quick.push({ replacedRev: prev.rev, deleteLatencyMs: gone ? gone - w.committedAt : null })
    prev = w
  }
  await sleep(3000)
  const afterQuick = await L.adminVersions(boardId)
  res.checks.quickEdits = { deletes: quick, versionIds: afterQuick.map((v) => v.id), noExtraVersions: afterQuick.length === 1 }
  // 3. Named checkpoint: previous kept (reason named), the named object listed itself, no expiry.
  const named = await write('named', 'core named checkpoint')
  const vNamed = await waitVersion(named.rev)
  const vPrevNamed = await waitVersion(prev.rev)
  res.checks.named = {
    namedLatencyMs: vNamed ? vNamed.ms - named.committedAt : null,
    namedLabel: vNamed?.data.label ?? null,
    namedExpiresAt: vNamed ? (vNamed.data.expiresAt ?? null) : 'missing',
    previousKeptBecause: vPrevNamed ? vPrevNamed.data.keptBecause : 'missing',
  }
  // 4. An edit right after: the named object survives being replaced.
  await write('edit')
  await sleep(5000)
  res.checks.namedObjectSurvives = await objectExists(named.objectPath)
  // 5. Interval: an edit just inside the window makes no version; one 5 min after the newest
  //    version's createdAt keeps the previous object (interval) with a 30-day expiry.
  if (windowWait) {
    const versions = await L.adminVersions(boardId)
    const newest = Math.max(...versions.map((v) => v.createdAt.toMillis()))
    const waitMs = newest + 5 * 60_000 + 5000 - Date.now()
    ctx.log(`versions: waiting ${Math.round(waitMs / 1000)} s for the 5-minute window`)
    if (waitMs > 40_000) {
      await sleep(waitMs - 40_000)
      const early = await write('edit')
      await sleep(5000)
      res.checks.insideWindowNoVersion = !(await versionDoc(early.rev - 1)).exists
      await sleep(35_000)
    } else await sleep(Math.max(0, waitMs))
    const late = await write('edit')
    const vInt = await waitVersion(late.rev - 1)
    res.checks.interval = vInt
      ? {
          latencyMs: vInt.ms - late.committedAt,
          keptBecause: vInt.data.keptBecause,
          ttlDays: vInt.data.expiresAt ? (vInt.data.expiresAt.toMillis() - vInt.data.createdAt.toMillis()) / 86_400_000 : null,
        }
      : 'missing'
  }
  const finalVersions = await L.adminVersions(boardId)
  res.versions = finalVersions.map((v) => ({
    id: v.id,
    keptBecause: v.keptBecause,
    reason: v.reason,
    label: v.label,
    created: v.createdAt.toDate().toISOString(),
    expires: v.expiresAt ? v.expiresAt.toDate().toISOString() : null,
    docBytes: v._docBytes,
  }))
  res.objectsLeftByRevision = (await L.adminObjects(boardId)).map((o) => o.name.split('/').pop().split('-')[0])
  res.migrationObjectKept = await objectExists(rev1Path)
  res.ttlPolicy = await L.ttlPolicy()
  await page.browserContext().close()
  return res
}

// ---------------------------------------------------------------- live room
const BASE_EL = {
  angle: 0,
  strokeColor: '#1e1e1e',
  backgroundColor: 'transparent',
  fillStyle: 'solid',
  strokeWidth: 2,
  strokeStyle: 'solid',
  roughness: 1,
  opacity: 100,
  groupIds: [],
  frameId: null,
  roundness: null,
  seed: 1,
  boundElements: null,
  link: null,
  locked: false,
  isDeleted: false,
  width: 80,
  height: 50,
}

export async function liveArea(ctx) {
  const edits = Number(ctx.args['live-edits'] ?? 60)
  const res = {}
  const A = await ctx.userPage('live-a')
  const { boardId } = await L.createBoard(A.page, 'Live')
  res.boardId = boardId
  await L.openBoard(A.page, boardId).catch(() => {})
  await L.shareAsLinkEditor(A.page, boardId)
  await A.page.waitForFunction(() => window.__boardCoreV2?.roomMode === 'solo', { timeout: 60_000, polling: 100 })
  // Presence join
  const B = await ctx.userPage('live-b')
  const tGoto = Date.now()
  await L.openBoard(B.page, boardId).catch(() => {})
  const tCanvas = Date.now()
  await L.waitForCollab(A.page, 1, 120_000)
  const tSeen = Date.now()
  await L.waitForCollab(B.page, 1, 120_000)
  const step = async (name, fn) => {
    try {
      await fn()
    } catch (error) {
      res[name + 'Error'] = String(error?.message ?? error).slice(0, 300)
      ctx.log('live step failed', name, res[name + 'Error'])
    }
  }
  res.join = { gotoToCanvasMs: tCanvas - tGoto, canvasToPeerOnAMs: tSeen - tCanvas, gotoToPeerOnAMs: tSeen - tGoto }
  await sleep(1500)
  // Element latency through the session's own LiveRoomController.broadcast (the RTDB LWW write the
  // editor's onChange triggers) into the peer's canvas (live room → session → adapter →
  // Excalidraw). broadcast() is called directly because saveLocal is refused while Storage is
  // blocked; the receiving side is the full app path.
  const install = (page) =>
    page.evaluate(() => {
      window.__seen = {}
      window.__excalidrawAPI.onChange((els) => {
        const t = performance.timeOrigin + performance.now()
        for (const e of els) {
          const key = `${e.id}@${e.version}`
          if (!window.__seen[key]) window.__seen[key] = t
        }
      })
    })
  await install(A.page)
  await install(B.page)
  const send = (page, el) =>
    page.evaluate(
      (el, base) => {
        const t = performance.timeOrigin + performance.now()
        window.__boardCoreV2.session.liveRoom.broadcast([{ ...base, ...el, updated: Date.now() }])
        return t
      },
      el,
      BASE_EL,
    )
  const measure = async (from, to, n, prefix, keyOffset = 0) => {
    const sent = []
    for (let i = 0; i < n; i++) {
      const move = i >= n / 2
      const id = move ? `${prefix}-mv` : `${prefix}-${i}`
      const version = move ? 2 + i : 1
      const t = await send(from, {
        id,
        type: 'rectangle',
        x: (i % 10) * 90,
        y: 100 + Math.floor(i / 10) * 60,
        version,
        versionNonce: 1000 + i,
        index: validKey(i + keyOffset),
      })
      sent.push({ key: `${id}@${version}`, t })
      await sleep(200)
    }
    await sleep(3000)
    const seen = await to.evaluate(() => window.__seen)
    const lat = sent.filter((s) => seen[s.key]).map((s) => seen[s.key] - s.t)
    return { sent: n, received: lat.length, p50: L.percentile(lat, 50), p95: L.percentile(lat, 95), max: L.percentile(lat, 100) }
  }
  await step('rtt', async () => {
    // Baseline: awaited LWW transaction commit (sender-side round trip) and a Firestore server read.
    res.rtt = await A.page.evaluate(async (base) => {
      const transport = window.__boardCoreV2.session.liveRoom.transport
      const { serializeElement } = await import('/src/features/board-core/room-transport.ts')
      const tx = []
      for (let i = 0; i < 10; i++) {
        const el = { ...base, id: 'rtt', type: 'rectangle', x: i, y: 0, version: 100 + i, versionNonce: i, index: 'a0X' }
        const t0 = performance.now()
        await transport.writeElement('rtt', { version: el.version, versionNonce: el.versionNonce, data: serializeElement(el), updatedBy: transport.uid(), updatedAt: Date.now() })
        tx.push(performance.now() - t0)
      }
      const firebase = await import('/src/lib/firebase.ts')
      const src = await (await fetch('/src/lib/firebase.ts')).text()
      const url = src.match(/"(\/node_modules\/\.vite[^/]*\/deps\/firebase_firestore\.js\?v=\w+)"/)[1]
      const { doc, getDocFromServer } = await import(url)
      const fsr = []
      for (let i = 0; i < 5; i++) {
        const t0 = performance.now()
        await getDocFromServer(doc(firebase.getFirestoreDb(), 'sceneHeads', 'rtt-probe')).catch(() => {})
        fsr.push(performance.now() - t0)
      }
      const med = (a) => Math.round([...a].sort((x, y) => x - y)[Math.floor(a.length / 2)])
      return { rtdbTransactionMedianMs: med(tx), rtdbTransactionMaxMs: Math.round(Math.max(...tx)), firestoreServerReadMedianMs: med(fsr) }
    }, BASE_EL)
  })
  await step('latency', async () => {
  const before = await L.counters(A.page)
  res.latencyAB = await measure(A.page, B.page, edits, 'lab')
  res.latencyBA = await measure(B.page, A.page, Math.max(20, Math.round(edits / 3)), 'lba', 1000)
  res.roomCountersA = L.diffCounters(await L.counters(A.page), before)
  })
  await step('burst', async () => {
  // Stroke burst: one freedraw growing by 4 points per frame for 60 frames (16 ms), broadcast on
  // every frame as the editor's onChange does during a stroke.
  const c0 = await L.counters(A.page)
  const burst = await A.page.evaluate(async (base) => {
    const points = [[0, 0]]
    const t0 = performance.timeOrigin + performance.now()
    let chars = 0
    for (let v = 1; v <= 60; v++) {
      for (let k = 0; k < 4; k++) points.push([points.length * 2, Math.sin(points.length / 5) * 20])
      const el = { ...base, id: 'burst', type: 'freedraw', x: 50, y: 500, width: points.length * 2, height: 40, version: v, versionNonce: 5000 + v, index: 'a0V', points: points.map((p) => [...p]), pressures: [], simulatePressure: true, lastCommittedPoint: null, updated: Date.now() }
      chars += JSON.stringify(el).length
      window.__boardCoreV2.session.liveRoom.broadcast([el])
      await new Promise((r) => setTimeout(r, 16))
    }
    return { t0, chars }
  }, BASE_EL)
  await sleep(4000)
  const seenB = await B.page.evaluate(() => window.__seen)
  const burstVersions = Object.keys(seenB)
    .filter((k) => k.startsWith('burst@'))
    .map((k) => Number(k.split('@')[1]))
  const cb = L.diffCounters(await L.counters(A.page), c0)
  res.strokeBurst = {
    frames: 60,
    rtdbWrites: cb.roomWrite,
    rtdbKB: L.kb(cb.roomWriteBytes),
    lostRaces: cb.roomWriteLost,
    versionsRenderedByB: burstVersions.length,
    finalVersionSeen: burstVersions.includes(60),
    finalLatencyAfterLastFrameMs: seenB['burst@60'] ? Math.round(seenB['burst@60'] - burst.t0 - 60 * 16) : null,
  }
  })
  await step('oversized', async () => {
  // Oversized record: client live limit 524288 chars (format.ts) vs RTDB rule 262144.
  const c2 = await L.counters(A.page)
  const bigChars = await A.page.evaluate((base) => {
    const points = []
    for (let i = 0; i < 18000; i++) points.push([+(i * 0.5 + 0.123456).toFixed(6), +(Math.sin(i / 7) * 33.123456).toFixed(6)])
    const el = { ...base, id: 'bigdraw', type: 'freedraw', x: 0, y: 900, width: 9000, height: 70, version: 1, versionNonce: 77, index: 'a0W', points, pressures: [], simulatePressure: true, lastCommittedPoint: null, updated: Date.now() }
    window.__boardCoreV2.session.liveRoom.broadcast([el])
    return JSON.stringify(el).length
  }, BASE_EL)
  await sleep(6000)
  const cd = L.diffCounters(await L.counters(A.page), c2)
  res.oversizedRecord = {
    approxChars: bigChars,
    writes: cd.roomWrite,
    failed: cd.roomWriteFail,
    receivedByB: Boolean((await B.page.evaluate(() => window.__seen))['bigdraw@1']),
    failure: (await L.events(A.page)).filter((e) => e.k === 'roomFail').slice(-1)[0] ?? null,
  }
  })
  await step('leave', async () => {
  // Leave (clean context close)
  const tClose = Date.now()
  await B.page.browserContext().close()
  await A.page.waitForFunction(() => window.__boardCoreV2.peers === 0, { timeout: 180_000, polling: 50 })
  res.leaveCleanMs = Date.now() - tClose
  })
  await step('stale', async () => {
  // Stale session: a separate Chrome process is killed (no clean close, no pagehide).
  const killed = await L.launch()
  ctx.extraBrowsers.push(killed)
  const C = await ctx.userPage('live-c', killed)
  await L.openBoard(C.page, boardId).catch(() => {})
  await L.waitForCollab(A.page, 1, 120_000)
  const sessionsBefore = Object.keys((await L.adminRoom(boardId)).sessions ?? {}).length
  const tKill = Date.now()
  L.killBrowser(killed)
  let peerGoneMs = null
  let sessionGoneMs = null
  while (Date.now() - tKill < 240_000 && (peerGoneMs === null || sessionGoneMs === null)) {
    if (peerGoneMs === null && (await A.page.evaluate(() => window.__boardCoreV2.peers)) === 0) peerGoneMs = Date.now() - tKill
    if (sessionGoneMs === null && Object.keys((await L.adminRoom(boardId)).sessions ?? {}).length < sessionsBefore)
      sessionGoneMs = Date.now() - tKill
    await sleep(250)
  }
  res.staleKill = { sessionsBefore, peerGoneMs, sessionRecordGoneMs: sessionGoneMs }
  })
  await step('cap', async () => {
  // Live-editor cap on real RTDB: cap 2 (DEV localStorage key), the third session is a
  // spectator and is promoted when a slot frees.
  const CAP = 'board-core:max-live-editors'
  await A.page.evaluate((k) => localStorage.setItem(k, '2'), CAP)
  await A.page.reload({ waitUntil: 'domcontentloaded' })
  await L.waitForCanvas(A.page)
  const capPage = async (label) => {
    const u = await ctx.userPage(label)
    await u.page.evaluate((k) => localStorage.setItem(k, '2'), CAP)
    await L.openBoard(u.page, boardId).catch(() => {})
    return u
  }
  const D = await capPage('live-d')
  await L.waitForCollab(D.page, 1, 120_000)
  const E = await capPage('live-e')
  const tE = Date.now()
  await E.page.waitForFunction(() => window.__boardCoreV2?.spectator === true, { timeout: 60_000, polling: 50 }).catch(() => {})
  res.cap = {
    thirdIsSpectator: await E.page.evaluate(() => window.__boardCoreV2.spectator),
    spectatorAfterMs: Date.now() - tE,
    banner: Boolean(await E.page.$('.spectator-mode-banner')),
    ownerSpectator: await A.page.evaluate(() => window.__boardCoreV2.spectator),
    secondSpectator: await D.page.evaluate(() => window.__boardCoreV2.spectator),
    ownerPeers: await A.page.evaluate(() => window.__boardCoreV2.peers),
  }
  const tFree = Date.now()
  await D.page.browserContext().close()
  await E.page.waitForFunction(() => window.__boardCoreV2?.spectator === false, { timeout: 120_000, polling: 50 }).catch(() => {})
  res.cap.promotedAfterMs = (await E.page.evaluate(() => window.__boardCoreV2.spectator)) === false ? Date.now() - tFree : null
  await E.page.browserContext().close()
  })
  await A.page.browserContext().close().catch(() => {})
  return res
}

// ---------------------------------------------------------------- rapid editing (save loop)
// Drives the app's real CloudSceneStore (the module the editor uses) with an in-memory backend
// with dev-like latencies, calling enqueue() at the cadence Excalidraw's onChange produces.
export async function rapidArea(ctx) {
  const secs = Number(ctx.args['rapid-secs'] ?? 60)
  const page = await L.newSession(ctx.browser, 'rapid', { errors: ctx.errors })
  await page.goto(L.base, { waitUntil: 'domcontentloaded' })
  const patterns = [
    { name: 'continuous strokes (1 s stroke, 150 ms gap)', stroke: 1000, gap: 150 },
    { name: 'strokes with pauses (1 s stroke, 700 ms gap)', stroke: 1000, gap: 700 },
    { name: 'discrete edits every 300 ms (held arrow key / slider)', stroke: 0, gap: 300 },
    { name: 'discrete edits every 1 s', stroke: 0, gap: 1000 },
  ]
  const out = []
  for (const p of patterns) {
    out.push(await page.evaluate(simulateSaveLoop, p, secs))
    ctx.log('rapid', JSON.stringify(out.at(-1)))
  }
  await page.browserContext().close()
  return out
}

async function simulateSaveLoop(p, secs) {
  const { CloudSceneStore } = await import('/src/features/board-core/cloud-scene-store.ts')
  const delay = (ms) => new Promise((r) => setTimeout(r, ms))
  /** A version nonce in [0, 1e9). */
  const nonce = () => crypto.getRandomValues(new Uint32Array(1))[0] % 1e9
  let head = null
  const objects = new Map()
  const stats = { commits: [], uploads: 0, upBytes: 0, conflicts: 0, deltas: [], deltaBytes: 0 }
  const backend = {
    uid: () => 'sim',
    async readHead() {
      await delay(80)
      return head
    },
    watchHead: () => () => {},
    async listDeltas() {
      return []
    },
    watchDeltas: () => () => {},
    async createDelta(_b, _id, delta) {
      await delay(150)
      stats.deltas.push(Date.now())
      stats.deltaBytes += delta.body.byteLength
    },
    async readDelta() {
      return null
    },
    async commitHead(_b, base, w) {
      await delay(150)
      if ((head?.revision ?? null) !== base) {
        stats.conflicts++
        return { ok: false, current: head }
      }
      head = { formatVersion: 2, ownerId: 'sim', projectId: null, revision: (base ?? 0) + 1, objectPath: w.objectPath, sha256: w.sha256, sizeBytes: w.sizeBytes, elementCount: w.elementCount, updatedAt: Date.now(), updatedBy: 'sim', reason: w.reason, label: null }
      stats.commits.push(Date.now())
      return { ok: true, head }
    },
    async putObject(path, bytes) {
      await delay(120 + bytes.byteLength / 2000)
      objects.set(path, bytes)
      stats.uploads++
      stats.upBytes += bytes.byteLength
    },
    async getObject(path) {
      await delay(80)
      return objects.get(path)
    },
    async deleteObject(path) {
      objects.delete(path)
    },
    async objectExists(path) {
      return objects.has(path)
    },
    async listVersions() {
      return []
    },
    async readVersion() {
      return null
    },
  }
  const store = new CloudSceneStore({ boardId: 'sim', backend })
  await store.load()
  const base = Array.from({ length: 300 }, (_, i) => ({ id: `b${i}`, type: 'rectangle', x: i, y: 0, width: 10, height: 10, version: 1, versionNonce: i, isDeleted: false, index: `a${i}` }))
  let elements = [...base]
  const t0 = Date.now()
  const end = t0 + secs * 1000
  let edits = 0
  let stroke = 0
  let lastEditAt = t0
  while (Date.now() < end) {
    if (p.stroke > 0) {
      const id = `stroke-${stroke++}`
      const points = [[0, 0]]
      const strokeEnd = Date.now() + p.stroke
      let v = 1
      while (Date.now() < strokeEnd) {
        points.push([points.length * 2, Math.sin(points.length / 4) * 10])
        const el = { id, type: 'freedraw', x: 0, y: stroke * 20, width: points.length * 2, height: 20, version: v++, versionNonce: nonce(), isDeleted: false, index: `c${String(stroke).padStart(4, '0')}`, points: points.map((q) => [...q]) }
        elements = [...elements.filter((e) => e.id !== id), el]
        void store.enqueue({ elements, appState: {}, files: {} })
        edits++
        lastEditAt = Date.now()
        await delay(16)
      }
    } else {
      const i = edits % base.length
      elements = elements.map((e) => (e.id === `b${i}` ? { ...e, x: e.x + 1, version: e.version + 1, versionNonce: nonce() } : e))
      void store.enqueue({ elements, appState: {}, files: {} })
      edits++
      lastEditAt = Date.now()
    }
    await delay(p.gap)
  }
  const runMs = Date.now() - t0
  const commitsDuring = stats.commits.length
  const uploadsDuring = stats.uploads
  const bytesDuring = stats.upBytes
  const gaps = []
  let prev = t0
  for (const c of [...stats.commits, ...stats.deltas].sort((a, b) => a - b)) {
    gaps.push(c - prev)
    prev = c
  }
  const savesDuring = commitsDuring + stats.deltas.length
  gaps.push(lastEditAt - prev)
  const pendingWhenEditingStopped = store.hasPending
  await store.flush()
  return {
    pattern: p.name,
    seconds: Math.round(runMs / 1000),
    edits,
    headWritesPerMin: +(commitsDuring / (runMs / 60000)).toFixed(1),
    deltasPerMin: +(stats.deltas.length / (runMs / 60000)).toFixed(1),
    savesPerMin: +(savesDuring / (runMs / 60000)).toFixed(1),
    bytesPerSave: savesDuring ? Math.round((bytesDuring + stats.deltaBytes) / savesDuring) : null,
    objectsPerMin: +(uploadsDuring / (runMs / 60000)).toFixed(1),
    uploadKBPerMin: +(bytesDuring / 1024 / (runMs / 60000)).toFixed(1),
    longestStretchWithoutCommitS: +(Math.max(...gaps) / 1000).toFixed(1),
    pendingWhenEditingStopped,
    conflicts: stats.conflicts,
    finalSceneKB: +((head?.sizeBytes ?? 0) / 1024).toFixed(1),
  }
}

// ---------------------------------------------------------------- size, browser side only
// While Storage is blocked the full size test cannot save. This measures the client work for a
// large scene on a signed-out local-only board (no network): Excalidraw add time, main-thread
// stalls, packSceneObject (JSON + gzip + sha256) and the object size vs the 32 MiB limit.
export async function sizeLocalArea(ctx) {
  const sizes = (ctx.args.sizes ?? '1000,5000,10000,20000,50000').split(',').map(Number)
  const out = []
  for (const n of sizes) {
    const page = await L.newSession(ctx.browser, `sizeloc-${n}`, { errors: ctx.errors })
    try {
      await page.goto(`${L.base}/`, { waitUntil: 'domcontentloaded' })
      const boardId = await page.evaluate(async () => {
        const { workspaceApi } = await import('/src/features/workspace/workspace-api.ts')
        const project = await workspaceApi.createProject('Local stress')
        return (await workspaceApi.createBoard(project.id, 'Local stress')).id
      })
      await L.openBoard(page, boardId)
      const heap0 = (await L.perfMetrics(page)).heapMB
      const pt0 = await L.pageNow(page)
      const t0 = Date.now()
      await addMixedElements(page, n, `s${n}`)
      const addMs = Date.now() - t0
      await sleep(3000)
      const addLongtasks = L.ltSummary(await L.longtasks(page, pt0))
      const pack = await benchPack(page)
      const pt1 = await L.pageNow(page)
      await page.bringToFront()
      await page.evaluate(() => window.__excalidrawAPI.setActiveTool({ type: 'freedraw' }))
      const ts = Date.now()
      await page.mouse.move(300, 300)
      await page.mouse.down()
      for (let s = 0; s < 40; s++) await page.mouse.move(300 + s * 8, 300 + Math.sin(s / 3) * 40)
      await page.mouse.up()
      const strokeMs = Date.now() - ts
      await sleep(2000)
      const stroke = { strokeMs, ...L.ltSummary(await L.longtasks(page, pt1)) }
      const status = await page.evaluate(() => window.__boardCoreV2?.status?.kind)
      const row = {
        elements: n,
        addMs,
        addLongtasks,
        pack,
        gzMB: L.mb(pack.gzBytes),
        jsonMB: L.mb(pack.jsonBytes),
        underStorageLimit: pack.gzBytes <= 32 * 1048576,
        stroke,
        heapMB: { before: heap0, after: (await L.perfMetrics(page)).heapMB },
        status,
      }
      out.push(row)
      ctx.log('size-local', JSON.stringify({ n, addMs, pack, stroke }))
    } catch (error) {
      out.push({ elements: n, error: String(error?.message ?? error).slice(0, 400) })
      ctx.log('size-local FAILED', n, String(error?.message ?? error).slice(0, 200))
    } finally {
      await page.browserContext().close().catch(() => {})
    }
  }
  return out
}

// ---------------------------------------------------------------- concurrency (needs Storage)
// N signed-in sessions (separate contexts) edit one shared board for --conc-secs seconds: add,
// move and delete own elements; move and re-text shared elements. Session u1 goes offline for
// 20 s. Then: convergence (every page == head), nothing lost, deletions stick, counters.
export async function concurrencyArea(ctx) {
  const out = []
  for (const n of (ctx.args.conc ?? '2,5,10').split(',').map(Number)) {
    ctx.log(`concurrency ${n}`)
    try {
      out.push(await concurrencyOne(ctx, n, Number(ctx.args['conc-secs'] ?? 60)))
    } catch (error) {
      out.push({ sessions: n, error: String(error?.stack ?? error).slice(0, 600) })
    }
    ctx.log('concurrency', JSON.stringify(out.at(-1)).slice(0, 600))
  }
  return out
}

/**
 * One collaboration run. `plan` (chaos scenarios) replaces parts of the default run:
 * - offline(pages, secs): the network schedule (default: tab 1 offline for 20 s, a third of the way in)
 * - edit(page, i, secs): this tab's edits, resolving to an array of edit-loop results (default: one
 *   loop for `secs`); a tab that ends closed resolves `{ closed: true, runs }`
 * - sharedDeletes: the edit loop also deletes shared shapes while others move them
 */
async function concurrencyOne(ctx, n, secs, plan = {}) {
  const res = { sessions: n, ...(plan.name && { scenario: plan.name }) }
  const owner = await ctx.userPage(`conc${n}-0`)
  const { boardId } = await L.createBoard(owner.page, `Concurrency ${n}`)
  res.boardId = boardId
  await L.openBoard(owner.page, boardId)
  await addMixedElements(owner.page, 60, 'shared', { freedrawEvery: 1e9 })
  await L.waitForSynced(owner.page, 120_000)
  await L.shareAsLinkEditor(owner.page, boardId)
  const pages = [owner.page]
  for (let i = 1; i < n; i++) {
    const u = await ctx.userPage(`conc${n}-${i}`)
    await L.openBoard(u.page, boardId)
    pages.push(u.page)
  }
  if (n > 1) for (const p of pages) await L.waitForCollab(p, 1, 120_000)
  const head0 = await L.adminHead(boardId)
  const objects0 = (await L.adminObjects(boardId)).length
  const versions0 = (await L.adminVersions(boardId)).length
  const c0 = await Promise.all(pages.map(L.counters))
  const c0ByPage = new Map(pages.map((p, i) => [p, c0[i]]))
  const offlineTask = plan.offline
    ? plan.offline(pages, secs)
    : (async () => {
        if (n < 2) return
        await sleep(Math.min(20, secs / 3) * 1000)
        await L.setOffline(pages[1], true)
        await sleep(20_000)
        await L.setOffline(pages[1], false)
      })()
  const tEdit = Date.now()
  const movesOnly = ctx.args['conc-ops'] === 'moves'
  res.ops_mode = movesOnly ? 'moves and text edits only (own elements pre-created)' : 'mixed'
  const sharedDeletes = Boolean(plan.sharedDeletes)
  const edit = plan.edit ?? ((p, i) => p.evaluate(editLoop, `u${i}`, secs * 1000, movesOnly, sharedDeletes).then((r) => [r]))
  const outcomes = await Promise.all(pages.map((p, i) => edit(p, i, secs, sharedDeletes)))
  await offlineTask
  // A tab that ended closed (its author vanished) is no longer compared; its edits still count.
  const closed = new Set(outcomes.map((o, i) => (o?.closed ? i : -1)).filter((i) => i >= 0))
  const runs = outcomes.flatMap((o) => (o?.closed ? o.runs : o))
  pages.splice(0, pages.length, ...pages.filter((_, i) => !closed.has(i)))
  if (closed.size) res.closedTabs = [...closed]
  res.editPhaseS = Math.round((Date.now() - tEdit) / 1000)
  res.ops = runs.reduce((t, r) => t + r.ops, 0)
  res.watchOnlyS = Object.fromEntries(runs.filter((r) => r.watchOnlyMs).map((r) => [r.me, Math.round(r.watchOnlyMs / 1000)]))
  const tStop = Date.now()
  const syncedAt = await Promise.all(pages.map((p) => L.waitForSynced(p, 240_000).then(() => Math.round((Date.now() - tStop) / 1000), () => null)))
  res.syncedAfterS = syncedAt
  res.statusAtSettle = await Promise.all(pages.map((p) => p.evaluate(() => window.__boardCoreV2?.status).catch((e) => String(e.message).slice(0, 80))))
  res.commitErrors = [...new Set((await Promise.all(pages.map((p) => L.events(p)))).flat().filter((e) => e.k === 'commitError' || e.k === 'putFail' || e.k === 'deltaError').map((e) => e.msg))].slice(0, 5)
  res.headRevisionAtSettle = (await L.adminHead(boardId)).revision
  const tSettle = Date.now()
  let converged = false
  let divergence = null
  while (Date.now() - tSettle < 180_000) {
    const stamps = await Promise.all(pages.map(L.pageStamps))
    const hs = await L.adminScene(boardId)
    const headStamps = Object.fromEntries(hs.object.elements.map((e) => [e.id, `${e.version}:${e.versionNonce}:${e.isDeleted ? 'D' : 'L'}`]))
    const diffs = stamps.map((s) => diffStamps(headStamps, s))
    if (diffs.every((d) => !d.length)) {
      converged = true
      break
    }
    // Stamps differ: compare content too. Two copies with the same content and version that differ
    // only in versionNonce are one edit as far as anyone can see, and the app saves neither again
    // (B35); only a content difference is a lost or unsaved edit.
    const differingIds = [...new Set(diffs.flat().map((line) => line.slice(0, line.indexOf(':'))))]
    const headById = new Map(hs.object.elements.map((e) => [e.id, e]))
    const pageContent = await Promise.all(pages.map((p) => L.pageContents(p, differingIds)))
    const contentDiffs = pageContent.map((byId) =>
      differingIds.filter((id) => {
        const head = headById.get(id)
        const gone = (key, element) => key === undefined || element?.isDeleted
        return byId[id] !== (head ? L.contentKey(head) : undefined) && !(gone(byId[id], null) && gone(undefined, head))
      }),
    )
    if (contentDiffs.every((d) => !d.length)) {
      converged = true
      res.stampOnlyDifferences = diffs.map((d, i) => ({ who: `u${i}`, differing: d.length, examples: d.slice(0, 3) }))
      break
    }
    divergence = diffs.map((d, i) => ({ who: `u${i}`, differing: d.length, examples: d.slice(0, 3) }))
    // Who lagged and how, every 10 s while not converged (a slow but eventual convergence is still a
    // finding: a tab showing stale content while it says "synced").
    if (!res.lagTimeline || Date.now() - res.lagTimeline.at(-1).t * 1000 - tSettle >= 10_000)
      (res.lagTimeline ??= []).push({
        t: Math.round((Date.now() - tSettle) / 1000),
        lagging: divergence.filter((d) => d.differing),
        status: await Promise.all(pages.map((p) => p.evaluate(() => window.__boardCoreV2?.status?.kind).catch(() => '?'))),
      })
    await sleep(2000)
  }
  res.convergedAfterS = converged ? Math.round((Date.now() - tSettle) / 1000) : null
  if (!converged) {
    res.divergence = divergence
    const ids = [...new Set(divergence.flatMap((d) => d.examples.map((line) => line.slice(0, line.indexOf(':')))))].slice(0, 5)
    res.stuck = await Promise.all(
      pages.map((p) =>
        p
          .evaluate((stuckIds) => {
            const core = window.__boardCoreV2
            const session = core?.session
            const stamp = (e) => (e ? `${e.version}:${e.versionNonce}:${e.isDeleted ? 'D' : 'L'}` : null)
            return {
              spectator: core?.spectator,
              status: core?.status,
              byId: Object.fromEntries(
                stuckIds.map((id) => [
                  id,
                  {
                    canvas: stamp(window.__excalidrawAPI?.getSceneElementsIncludingDeleted().find((e) => e.id === id)),
                    view: stamp(session?.view?.get?.(id)),
                    persisted: stamp(session?.cloud?.baseElements?.find?.((e) => e.id === id)),
                    peerCopy: session?.peerCopies?.has?.(id) ?? null,
                  },
                ]),
              ),
            }
          }, ids)
          .catch((e) => String(e).slice(0, 120)),
      ),
    )
  }
  const hs = await L.adminScene(boardId)
  const byId = new Map(hs.object.elements.map((e) => [e.id, e]))
  const lost = []
  const resurrected = []
  const wrong = []
  for (const r of runs)
    for (const id of r.created) {
      const want = r.own[id]
      const got = byId.get(id)
      // Absent and deleted are the same to a reader: an element created and deleted between two
      // saves is never persisted (dirty.ts: a never-persisted tombstone has nothing to persist).
      if (!got) {
        if (!want.d) lost.push(id)
      } else if (want.d && !got.isDeleted) resurrected.push(id)
      else if (!want.d && got.isDeleted) lost.push(`${id} (deleted)`)
      else if (!want.d && (got.x !== want.x || got.y !== want.y)) wrong.push(id)
    }
  res.correctness = {
    created: runs.reduce((t, r) => t + r.created.length, 0),
    deleted: runs.reduce((t, r) => t + r.deleted.length, 0),
    lostCount: lost.length,
    lost: lost.slice(0, 10),
    resurrectedCount: resurrected.length,
    resurrected: resurrected.slice(0, 10),
    wrongFinalPosition: wrong.length,
    sharedDeleted: hs.object.elements.filter((e) => e.id.startsWith('shared-') && e.isDeleted).length,
  }
  const c1 = await Promise.all(pages.map(L.counters))
  res.counters = L.sumCounters(c1.map((c, i) => L.diffCounters(c, c0ByPage.get(pages[i]))))
  // Head CAS round trip of the commits that won (CloudBackend.commitHead call to its reply).
  const commitMs = (await Promise.all(pages.map((p) => L.events(p)))).flat().filter((e) => e.k === 'commit').map((e) => e.t1 - e.t0)
  res.commitMs = { p50: Math.round(L.percentile(commitMs, 50)), p95: Math.round(L.percentile(commitMs, 95)), n: commitMs.length }
  res.headWrites = hs.head.revision - head0.revision
  res.commitsPerMin = +((res.headWrites / res.editPhaseS) * 60).toFixed(1)
  // Delta saves: saves/min, bytes per save, deltas still pending; compactions are the head moves
  // no client made (only clients and the compaction trigger move the head).
  res.deltaSaves = await L.pageDeltaSaves(owner.page)
  Object.assign(res, await L.saveStats(boardId, res.counters, res.editPhaseS / 60))
  res.compactions = Math.max(0, res.headWrites - res.counters.commitOk)
  res.storageObjectsDelta = (await L.adminObjects(boardId)).length - objects0
  // Scene objects neither the head nor a version references (orphans; the trigger's own deletes of
  // replaced objects take about a second, so wait a little first).
  await sleep(8000)
  {
    const head = await L.adminHead(boardId)
    const referenced = new Set([head.objectPath, ...(await L.adminVersions(boardId)).map((v) => v.objectPath)])
    res.orphanObjects = (await L.adminObjects(boardId)).filter((o) => !referenced.has(o.name)).length
  }
  res.versionsCreated = (await L.adminVersions(boardId)).length - versions0
  res.gzKB = L.kb(hs.gzBytes)
  for (const p of pages) await p.browserContext().close().catch(() => {})
  return res
}

// ---------------------------------------------------------------- chaos (harder sync scenarios)
// --chaos=long,flaky,many,reload (default: all), --chaos-repeat=<n> (default 1). Each scenario is a
// collaboration run (concurrencyOne) with the same checks: no element lost, resurrected or left in
// the wrong place, and every tab equal to the saved board (content and stamps).
const CHAOS = {
  // A tab offline for 6 of 7 minutes: compaction (oldest delta 5 min) folds what it missed while it is
  // away; a second tab is offline for a minute.
  long: { n: 4, secs: 420, offline: offlineWindows([[1, 30, 360], [2, 90, 60]]) },
  // Two tabs lose and regain the network every 2-10 s for the whole run.
  flaky: { n: 5, secs: 150, offline: flakyNetwork([1, 2]) },
  // Fifteen editors, the standard 20 s offline tab.
  many: { n: 15, secs: 90 },
  // A tab reloads every 30 s mid-edit, another makes a last burst and closes at once (no flush), and
  // shared shapes are deleted while others move them.
  // (Tab 3 goes offline for 20 s, not the reloading tab: a reload with no network shows the browser's
  // offline page, as for any website.)
  reload: { n: 5, secs: 120, sharedDeletes: true, offline: offlineWindows([[3, 40, 20]]), edit: (p, i, secs, sd) => (i === 1 ? reloadingEdits(p, i, secs, sd) : i === 2 ? closeAfterBurst(p, i, secs, sd) : p.evaluate(editLoop, `u${i}`, secs * 1000, false, sd).then((r) => [r])) },
}

export async function chaosArea(ctx) {
  const names = (ctx.args.chaos ?? Object.keys(CHAOS).join(',')).split(',')
  const repeat = Number(ctx.args['chaos-repeat'] ?? 1)
  const out = []
  for (let round = 1; round <= repeat; round++)
    for (const name of names) {
      const plan = CHAOS[name]
      if (!plan) throw new Error(`unknown chaos scenario ${name}`)
      ctx.log(`chaos ${name} round ${round}`)
      try {
        out.push({ round, ...(await concurrencyOne(ctx, plan.n, plan.secs, { name, ...plan })) })
      } catch (error) {
        out.push({ round, scenario: name, error: String(error?.stack ?? error).slice(0, 3000) })
      }
      const r = out.at(-1)
      ctx.log('chaos', JSON.stringify({ round, scenario: name, convergedAfterS: r.convergedAfterS, correctness: r.correctness, commitErrors: r.commitErrors, stampOnly: Boolean(r.stampOnlyDifferences), error: r.error }).slice(0, 600))
    }
  return out
}

/** Each [tab, startS, forS]: that tab's network is off for forS seconds from startS. */
function offlineWindows(windows) {
  return (pages) =>
    Promise.all(
      windows.map(async ([tab, startS, forS]) => {
        if (!pages[tab]) return
        await sleep(startS * 1000)
        await L.setOffline(pages[tab], true)
        await sleep(forS * 1000)
        await L.setOffline(pages[tab], false)
      }),
    )
}

/** These tabs flip offline/online every 2-10 s until 15 s before the edits end; they end online. */
function flakyNetwork(tabs) {
  return (pages, secs) =>
    Promise.all(
      tabs.map(async (tab) => {
        const page = pages[tab]
        if (!page) return
        const end = Date.now() + (secs - 15) * 1000
        let offline = false
        while (Date.now() < end) {
          await sleep(2000 + Math.random() * 8000)
          offline = !offline
          await L.setOffline(page, offline).catch(() => {})
        }
        if (offline) await L.setOffline(page, false).catch(() => {})
      }),
    )
}

/** Edits in 30 s segments with a reload right after each (saves may still be pending). */
async function reloadingEdits(page, i, secs, sharedDeletes) {
  const runs = []
  const end = Date.now() + secs * 1000
  for (let seg = 0; Date.now() < end; seg++) {
    const ms = Math.min(30_000, end - Date.now())
    runs.push(await page.evaluate(editLoop, `u${i}s${seg}`, ms, false, sharedDeletes))
    if (Date.now() < end - 5000) {
      await page.reload({ waitUntil: 'domcontentloaded' })
      try {
        await L.waitForCanvas(page)
      } catch (error) {
        // A board that does not finish loading after a reload is a finding, not a harness hiccup.
        const state = await page
          .evaluate(() => ({ url: location.pathname, status: window.__boardCoreV2?.status, loading: window.__excalidrawAPI?.getAppState().isLoading, hasApi: Boolean(window.__excalidrawAPI), text: document.body.innerText.slice(0, 300) }))
          .catch((e) => String(e))
        throw new Error(`tab u${i} did not finish loading after reload ${seg + 1}: ${JSON.stringify(state)}`, { cause: error })
      }
    }
  }
  return runs
}

/** Edits, then a 3 s burst and the tab closes at once: its peers' fallback must save the burst. */
async function closeAfterBurst(page, i, secs, sharedDeletes) {
  const first = await page.evaluate(editLoop, `u${i}`, Math.max(0, secs - 3) * 1000, false, sharedDeletes)
  const burst = await page.evaluate(editLoop, `u${i}x`, 3000, false, sharedDeletes)
  await page.browserContext().close()
  return { closed: true, runs: [first, burst] }
}

/** Stamp differences; a missing element equals a tombstone (never-persisted deletions are not saved). */
function diffStamps(a, b) {
  const out = []
  const gone = (stamp) => stamp === undefined || stamp.endsWith(':D')
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)]))
    if (a[k] !== b[k] && !(gone(a[k]) && gone(b[k]))) out.push(`${k}: ${a[k]} vs ${b[k]}`)
  return out
}

async function editLoop(me, ms, movesOnly = false, sharedDeletes = false) {
  /** Uniform in [0, 1), like Math.random. */
  const random = () => crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32
  /** A version nonce in [0, 2^31). */
  const nonce = () => crypto.getRandomValues(new Uint32Array(1))[0] % 2 ** 31
  // The shared dev server can hot-reload a page; wait until the canvas is back.
  for (let i = 0; i < 600 && !(window.__excalidrawAPI && window.__setUserInteracted); i++) await new Promise((r) => setTimeout(r, 100))
  const api = window.__excalidrawAPI
  window.__setUserInteracted()
  const created = []
  const deleted = []
  const sharedDeleted = []
  let k = 0
  let ops = 0
  const bump = (e, patch) => ({ ...e, ...patch, version: e.version + 1, versionNonce: nonce(), updated: Date.now() })
  if (movesOnly) {
    // Pre-create 5 own elements one by one (staggered), then only move/re-text.
    for (let i = 0; i < 5; i++) {
      const id = `${me}-${k++}`
      created.push(id)
      api.updateScene({ elements: [...api.getSceneElementsIncludingDeleted(), { id, type: 'rectangle', x: Math.round(random() * 3000), y: Math.round(random() * 2000), width: 60, height: 40, angle: 0, strokeColor: '#1e1e1e', backgroundColor: 'transparent', fillStyle: 'solid', strokeWidth: 2, strokeStyle: 'solid', roughness: 1, opacity: 100, groupIds: [], frameId: null, index: null, roundness: null, seed: 1, version: 1, versionNonce: nonce(), isDeleted: false, boundElements: null, updated: Date.now(), link: null, locked: false }], captureUpdate: 'IMMEDIATELY' })
      await new Promise((res) => setTimeout(res, 1500 + random() * 1500))
    }
    await new Promise((res) => setTimeout(res, 8000))
  }
  const end = Date.now() + ms
  let watchOnlyMs = 0
  while (Date.now() < end) {
    // A spectator (beyond the live editor cap) or a read-only view cannot edit in the real UI: wait.
    if (window.__boardCoreV2?.spectator || api.getAppState().viewModeEnabled) {
      watchOnlyMs += 500
      await new Promise((res) => setTimeout(res, 500))
      continue
    }
    const els = api.getSceneElementsIncludingDeleted()
    const mine = els.filter((e) => e.id.startsWith(`${me}-`) && !e.isDeleted)
    const shapes = els.filter((e) => e.id.startsWith('shared-') && !e.isDeleted && e.type !== 'text')
    const texts = els.filter((e) => e.id.startsWith('shared-') && !e.isDeleted && e.type === 'text')
    const r = random()
    let next
    if (!movesOnly && (r < 0.35 || mine.length < 3)) {
      const id = `${me}-${k++}`
      created.push(id)
      next = [
        ...els,
        { id, type: 'rectangle', x: Math.round(random() * 3000), y: Math.round(random() * 2000), width: 60, height: 40, angle: 0, strokeColor: '#1e1e1e', backgroundColor: 'transparent', fillStyle: 'solid', strokeWidth: 2, strokeStyle: 'solid', roughness: 1, opacity: 100, groupIds: [], frameId: null, index: null, roundness: null, seed: 1, version: 1, versionNonce: nonce(), isDeleted: false, boundElements: null, updated: Date.now(), link: null, locked: false },
      ]
    } else if (r < 0.55 || (movesOnly && r < 0.65)) {
      const t = mine[Math.floor(random() * mine.length)]
      next = els.map((e) => (e.id === t.id ? bump(e, { x: e.x + 7, y: e.y + 3 }) : e))
    } else if (r < 0.65) {
      const t = mine[Math.floor(random() * mine.length)]
      deleted.push(t.id)
      next = els.map((e) => (e.id === t.id ? bump(e, { isDeleted: true }) : e))
    } else if (sharedDeletes && r < 0.68 && shapes.length > 10) {
      // Delete a shared shape that others may be moving at the same moment (delete vs edit, LWW).
      const t = shapes[Math.floor(random() * shapes.length)]
      sharedDeleted.push(t.id)
      next = els.map((e) => (e.id === t.id ? bump(e, { isDeleted: true }) : e))
    } else if (r < 0.85 && shapes.length) {
      const t = shapes[Math.floor(random() * shapes.length)]
      next = els.map((e) => (e.id === t.id ? bump(e, { x: e.x + 5 }) : e))
    } else if (texts.length) {
      const t = texts[Math.floor(random() * texts.length)]
      const text = `${me} edit ${ops}`
      next = els.map((e) => (e.id === t.id ? bump(e, { text, originalText: text }) : e))
    } else continue
    api.updateScene({ elements: next, captureUpdate: 'IMMEDIATELY' })
    ops++
    await new Promise((res) => setTimeout(res, 300 + random() * 500))
  }
  const own = {}
  for (const e of api.getSceneElementsIncludingDeleted()) if (e.id.startsWith(`${me}-`)) own[e.id] = { x: e.x, y: e.y, d: Boolean(e.isDeleted) }
  return { me, ops, created, deleted, sharedDeleted, own, watchOnlyMs }
}

// ---------------------------------------------------------------- rapid editing in the real app
// One signed-in user draws freedraw strokes with the mouse on a real board for --rapid-secs per
// pattern; head commits, scene uploads and bytes come from the page instrumentation.
export async function rapidRealArea(ctx) {
  const secs = Number(ctx.args['rapid-secs'] ?? 60)
  const { page } = await ctx.userPage('rapid-real')
  const { boardId } = await L.createBoard(page, 'Rapid')
  await L.openBoard(page, boardId)
  await L.waitForSynced(page)
  await page.bringToFront()
  await page.evaluate(() => {
    window.__setUserInteracted()
    window.__excalidrawAPI.setActiveTool({ type: 'freedraw' })
  })
  const out = { boardId, deltaSaves: await L.pageDeltaSaves(page), patterns: [] }
  for (const p of [
    { name: 'continuous strokes (≈1 s stroke, 150 ms gap)', gap: 150 },
    { name: 'strokes with pauses (≈1 s stroke, 700 ms gap)', gap: 700 },
  ]) {
    const c0 = await L.counters(page)
    const t0 = Date.now()
    let strokes = 0
    let lastCommitAt = t0
    let longestNoCommit = 0
    while (Date.now() - t0 < secs * 1000) {
      const x = 200 + (strokes % 10) * 100
      const y = 150 + (Math.floor(strokes / 10) % 6) * 100
      await page.mouse.move(x, y)
      await page.mouse.down()
      for (let s = 0; s < 30; s++) await page.mouse.move(x + s * 3, y + Math.sin(s / 3) * 20)
      await page.mouse.up()
      strokes++
      await L.sleep(p.gap)
      const commits = (await L.events(page, lastCommitAt)).filter((e) => e.k === 'commit' || e.k === 'delta')
      if (commits.length) lastCommitAt = commits.at(-1).t1
      longestNoCommit = Math.max(longestNoCommit, Date.now() - lastCommitAt)
    }
    const runMin = (Date.now() - t0) / 60000
    const pendingAtStop = await page.evaluate(() => window.__boardCoreV2.status.pending)
    const tStop = Date.now()
    await L.waitForSynced(page, 120_000).catch(() => {})
    const c = L.diffCounters(await L.counters(page), c0)
    out.patterns.push({
      pattern: p.name,
      strokes,
      headWritesPerMin: +(c.commitOk / runMin).toFixed(1),
      sceneUploadsPerMin: +(c.putScene / runMin).toFixed(1),
      uploadKBPerMin: +(c.putSceneBytes / 1024 / runMin).toFixed(1),
      longestStretchWithoutCommitS: +(longestNoCommit / 1000).toFixed(1),
      pendingWhenStopped: pendingAtStop,
      syncedAfterStopS: +((Date.now() - tStop) / 1000).toFixed(1),
      conflicts: c.commitConflict,
      ...(await L.saveStats(boardId, c, runMin)),
    })
    ctx.log('rapid-real', JSON.stringify(out.patterns.at(-1)))
  }
  const head = await L.adminHead(boardId)
  out.finalHead = { revision: head.revision, gzKB: L.kb(head.sizeBytes), elements: head.elementCount }
  await page.browserContext().close()
  return out
}

// ---------------------------------------------------------------- restore reaches peers live
// Owner + link editor on a shared board. The owner restores version 1 (the empty migration
// head) from the history dialog; time until the editor's canvas shows the restored scene.
export async function restoreArea(ctx) {
  const A = await ctx.userPage('restore-a')
  const { boardId } = await L.createBoard(A.page, 'Restore')
  await L.openBoard(A.page, boardId)
  await L.shareAsLinkEditor(A.page, boardId)
  await A.page.waitForFunction(() => window.__boardCoreV2?.roomMode === 'solo', { timeout: 60_000, polling: 100 })
  await addMixedElements(A.page, 12, 'r', { freedrawEvery: 1e9 })
  await L.waitForSynced(A.page, 60_000)
  await devAdmin().db.doc(`sceneHeads/${boardId}`).get()
  const v1 = await (async () => {
    for (let i = 0; i < 100; i++) {
      const snap = await devAdmin().db.doc(`sceneHeads/${boardId}/versions/1`).get()
      if (snap.exists) return snap.data()
      await sleep(300)
    }
    return null
  })()
  if (!v1) throw new Error('version 1 never appeared')
  const B = await ctx.userPage('restore-b')
  await L.openBoard(B.page, boardId)
  await L.waitForCollab(A.page, 1, 120_000)
  await B.page.waitForFunction(() => window.__excalidrawAPI.getSceneElements().length === 12, { timeout: 60_000, polling: 100 })
  // Open the history dialog, select version 1, restore.
  await A.page.bringToFront()
  const opened = await A.page.evaluate(() => {
    const button = document.querySelector('[data-testid="board-history-open"]')
    if (!button || button.disabled) return false
    button.click()
    return true
  })
  if (!opened) {
    await A.page.evaluate(() => document.querySelector('.sidebar-trigger')?.click())
    await A.page.waitForSelector('[data-testid="board-history-open"]:not([disabled])', { timeout: 20_000 })
    await A.page.click('[data-testid="board-history-open"]')
  }
  await A.page.waitForSelector('[data-testid="board-history-dialog"]', { timeout: 20_000 })
  await A.page.waitForSelector('[data-version-id="1"]', { timeout: 20_000 })
  await A.page.click('[data-version-id="1"]')
  await A.page.waitForSelector('[data-testid="history-preview-canvas"]', { timeout: 20_000 })
  const t0 = Date.now()
  await A.page.click('[data-testid="history-restore"]')
  await B.page.waitForFunction(() => window.__excalidrawAPI.getSceneElements().length === 0, { timeout: 120_000, polling: 50 })
  const peerMs = Date.now() - t0
  await A.page.waitForSelector('[data-testid="board-history-dialog"]', { hidden: true, timeout: 60_000 })
  const dialogClosedMs = Date.now() - t0
  await L.waitForSynced(A.page, 60_000)
  const head = await L.adminHead(boardId)
  const kept = (await L.adminVersions(boardId)).map((v) => `${v.id}:${v.keptBecause}`)
  const res = {
    boardId,
    restoreToPeerCanvasMs: peerMs,
    restoreDialogClosedMs: dialogClosedMs,
    headReason: head.reason,
    headRevision: head.revision,
    versions: kept,
    ownerLive: await A.page.evaluate(() => window.__excalidrawAPI.getSceneElements().length),
    peerLive: await B.page.evaluate(() => window.__excalidrawAPI.getSceneElements().length),
  }
  await B.page.browserContext().close()
  await A.page.browserContext().close()
  return res
}
