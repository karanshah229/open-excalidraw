// Helpers for the real-dev core stress suite (core-stress.mjs). Browser side: puppeteer-core
// against the shared Vite dev server (http://localhost:5173, dev Firebase). Oracle side: the
// Admin SDK from dev-env.mjs, used only on boards created by `coretest-` users of this run.
//
// Page instrumentation (test-side only, no app change): every page gets an init script that
// records long tasks and wraps the live session's CloudBackend and room transport methods
// (reached through the DEV-only `window.__boardCoreV2.session`) to count head commits, CAS
// conflicts, Storage uploads/downloads and RTDB element writes with their byte sizes.
import { gunzipSync } from 'node:zlib'
import { spawnSync } from 'node:child_process'
import puppeteer from 'puppeteer-core'
import { chromePath, taskkillExe } from '../helpers/platform.mjs'
import { base, devAdmin, assertDevProject, TEST_PREFIX } from './dev-env.mjs'

export { base }
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export const now = () => Date.now()

export async function launch({ headless = true } = {}) {
  assertDevProject()
  return puppeteer.launch({
    executablePath: chromePath(),
    headless,
    protocolTimeout: 600_000,
    args: [
      '--no-sandbox',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--js-flags=--max-old-space-size=4096',
      // The dev bucket's CORS list allows only :5173 (and the hosted origins). Against the private
      // core-vite-server (:9390) the throwaway test browser skips the CORS check instead.
      ...(/:939\d/.test(base) ? ['--disable-web-security'] : []),
    ],
  })
}

/** Init script: long-task log + backend/transport counters, installed on every new document. */
const INSTRUMENT = () => {
  const S = (window.__coreStress = {
    longtasks: [],
    c: {
      commitOk: 0,
      commitConflict: 0,
      commitError: 0,
      putScene: 0,
      putSceneBytes: 0,
      putSceneFail: 0,
      putFile: 0,
      putFileBytes: 0,
      getObject: 0,
      getObjectBytes: 0,
      deleteObject: 0,
      readHead: 0,
      deltaOk: 0,
      deltaBytes: 0,
      deltaError: 0,
      roomWrite: 0,
      roomWriteBytes: 0,
      roomWriteFail: 0,
      roomWriteLost: 0,
    },
    events: [],
    warnings: [],
  })
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) S.longtasks.push([Math.round(entry.startTime), Math.round(entry.duration)])
    }).observe({ type: 'longtask', buffered: true })
  } catch {
    // No long-task observer in this browser: long tasks stay empty.
  }
  const t = () => performance.timeOrigin + performance.now()
  const wrap = (target, name, fn) => {
    const original = target[name]
    if (typeof original !== 'function') return
    target[name] = function (...args) {
      return fn.call(this, original.bind(this), ...args)
    }
  }
  const patch = () => {
    const session = window.__boardCoreV2?.session
    if (!session) return
    const backend = session.cloud?.options?.backend
    if (backend && !backend.__cs) {
      backend.__cs = true
      wrap(backend, 'commitHead', async (orig, boardId, baseRevision, write) => {
        const t0 = t()
        try {
          const out = await orig(boardId, baseRevision, write)
          if (out.ok) {
            S.c.commitOk++
            S.events.push({ k: 'commit', t0, t1: t(), rev: out.head.revision, n: write.elementCount, bytes: write.sizeBytes })
          } else {
            S.c.commitConflict++
            S.events.push({ k: 'conflict', t0, t1: t(), base: baseRevision, cur: out.current?.revision ?? null })
          }
          return out
        } catch (error) {
          S.c.commitError++
          S.events.push({ k: 'commitError', t0, t1: t(), msg: String(error?.code ?? error?.message ?? error) })
          throw error
        }
      })
      // Delta saves (the default; off with VITE_DELTA_SAVES=false on the dev server): one Firestore create per save.
      wrap(backend, 'createDelta', async (orig, boardId, deltaId, delta) => {
        const t0 = t()
        try {
          const out = await orig(boardId, deltaId, delta)
          S.c.deltaOk++
          S.c.deltaBytes += delta.body.byteLength
          S.events.push({ k: 'delta', t0, t1: t(), n: delta.elementCount, bytes: delta.body.byteLength })
          return out
        } catch (error) {
          S.c.deltaError++
          S.events.push({ k: 'deltaError', t0, t1: t(), msg: String(error?.code ?? error?.message ?? error) })
          throw error
        }
      })
      wrap(backend, 'putObject', async (orig, path, bytes, contentType, metadata) => {
        const scene = path.includes('/scenes/')
        const t0 = t()
        try {
          const out = await orig(path, bytes, contentType, metadata)
          if (scene) {
            S.c.putScene++
            S.c.putSceneBytes += bytes.byteLength
          } else {
            S.c.putFile++
            S.c.putFileBytes += bytes.byteLength
          }
          S.events.push({ k: scene ? 'putScene' : 'putFile', t0, t1: t(), bytes: bytes.byteLength, path })
          return out
        } catch (error) {
          if (scene) S.c.putSceneFail++
          S.events.push({ k: 'putFail', t0, t1: t(), path, msg: String(error?.code ?? error?.message ?? error) })
          throw error
        }
      })
      wrap(backend, 'getObject', async (orig, path, sha256) => {
        const t0 = t()
        const out = await orig(path, sha256) // sha256 lets the device object cache answer, as in the app
        S.c.getObject++
        S.c.getObjectBytes += out.byteLength
        S.events.push({ k: 'get', t0, t1: t(), bytes: out.byteLength, scene: path.includes('/scenes/') })
        return out
      })
      wrap(backend, 'deleteObject', async (orig, path) => {
        S.c.deleteObject++
        return orig(path)
      })
      wrap(backend, 'readHead', async (orig, ...args) => {
        S.c.readHead++
        return orig(...args)
      })
    }
    const transport = session.liveRoom?.transport
    if (transport && !transport.__cs) {
      transport.__cs = true
      wrap(transport, 'writeElement', async (orig, id, record) => {
        S.c.roomWrite++
        S.c.roomWriteBytes += record.data.length
        try {
          const committed = await orig(id, record)
          if (!committed) S.c.roomWriteLost++
          return committed
        } catch (error) {
          S.c.roomWriteFail++
          S.events.push({ k: 'roomFail', t0: t(), id, chars: record.data.length, msg: String(error?.code ?? error?.message ?? error) })
          throw error
        }
      })
    }
  }
  setInterval(patch, 25)
  const warn = console.warn.bind(console)
  console.warn = (...args) => {
    const text = args.map((a) => (a instanceof Error ? a.message : typeof a === 'string' ? a : '')).join(' ')
    if (/board-core/.test(text)) S.warnings.push([Math.round(performance.now()), text.slice(0, 200)])
    return warn(...args)
  }
}

/** A fresh browser context + page with instrumentation and error capture. */
export async function newSession(browser, role, { errors = [], viewport = { width: 1400, height: 900 } } = {}) {
  const context = await browser.createBrowserContext()
  const page = await context.newPage()
  await page.setViewport(viewport)
  page.on('dialog', (dialog) => dialog.accept().catch(() => {}))
  page.on('pageerror', (error) => errors.push({ role, error: error.message.slice(0, 300) }))
  page.on('console', (message) => {
    if (message.type() === 'error' && process.env.CORE_CONSOLE) console.log(`  [${role}] ${message.text().slice(0, 300)}`)
  })
  await page.evaluateOnNewDocument(INSTRUMENT)
  page.__role = role
  return page
}

/** Like dev-env signInPage, but works with any Vite dependency cache directory (core-vite-server). */
export async function signIn(page, user) {
  if (!page.url().startsWith(base)) await page.goto(base, { waitUntil: 'domcontentloaded' })
  const token = await user.token()
  await page.evaluate(async (customToken) => {
    const firebase = await import('/src/lib/firebase.ts')
    const source = await (await fetch('/src/lib/firebase.ts')).text()
    const authUrl = source.match(/"(\/node_modules\/\.vite[^/]*\/deps\/firebase_auth\.js\?v=\w+)"/)[1]
    const { signInWithCustomToken } = await import(authUrl)
    await signInWithCustomToken(firebase.getFirebaseAuth(), customToken)
  }, token)
  await page.waitForFunction(async () => Boolean((await import('/src/lib/firebase.ts')).getFirebaseAuth()?.currentUser))
  await settleFirestore(page)
}

/** One completed server read before navigating (see tests/v2-wire/e2e-helpers.mjs). */
export async function settleFirestore(page) {
  await page.evaluate(async () => {
    const firebase = await import('/src/lib/firebase.ts')
    const source = await (await fetch('/src/lib/firebase.ts')).text()
    const url = source.match(/"(\/node_modules\/\.vite[^/]*\/deps\/firebase_firestore\.js\?v=\w+)"/)[1]
    const { doc, getDocFromServer } = await import(url)
    await getDocFromServer(doc(firebase.getFirestoreDb(), 'sceneHeads', 'warmup')).catch(() => {})
  })
}

export async function createBoard(page, name) {
  return page.evaluate(async (boardName) => {
    const { workspaceApi } = await import('/src/features/workspace/workspace-api.ts')
    const firebase = await import('/src/lib/firebase.ts')
    await workspaceApi.activateCloudWorkspace(firebase.getFirebaseAuth().currentUser.uid)
    const project = await workspaceApi.createProject('Core stress')
    const board = await workspaceApi.createBoard(project.id, boardName)
    return { boardId: board.id, projectId: project.id }
  }, name)
}

export async function openBoard(page, boardId, timeout = 120_000) {
  await page.goto(`${base}/boards/${boardId}`, { waitUntil: 'domcontentloaded', timeout })
  await waitForCanvas(page, timeout)
}

export async function waitForCanvas(page, timeout = 120_000) {
  await page.waitForFunction(
    () =>
      Boolean(window.__excalidrawAPI) &&
      document.querySelector('.excalidraw') &&
      window.__excalidrawAPI.getAppState().isLoading === false &&
      window.__boardCoreV2?.status?.kind !== 'loading',
    { timeout, polling: 50 },
  )
}

export async function waitForSynced(page, timeout = 60_000) {
  await page.waitForFunction(
    () => {
      const status = window.__boardCoreV2?.status
      return status && !status.pending && (status.kind === 'synced' || status.kind === 'local-only')
    },
    { timeout, polling: 50 },
  )
}

export async function shareAsLinkEditor(page, boardId, role = 'editor') {
  await page.evaluate(
    async ({ id, role }) => {
      const { sharingService } = await import('/src/features/sharing/sharing-service.ts')
      const config = await sharingService.getShareConfig(id)
      await sharingService.saveShareConfig({ ...config, generalAccess: 'anyone_with_link', generalRole: role })
    },
    { id: boardId, role },
  )
}

export async function waitForCollab(page, peers = 1, timeout = 60_000) {
  await page.waitForFunction(
    (expected) => window.__boardCoreV2?.roomMode === 'collab' && window.__boardCoreV2.peers >= expected,
    { timeout, polling: 50 },
    peers,
  )
}

const cdpSessions = new WeakMap()
async function cdp(page) {
  let session = cdpSessions.get(page)
  if (!session) {
    session = await page.createCDPSession()
    await session.send('Network.enable')
    await session.send('Performance.enable')
    cdpSessions.set(page, session)
  }
  return session
}

export async function setOffline(page, offline) {
  const session = await cdp(page)
  await session.send('Network.emulateNetworkConditions', { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 })
}

/** JS heap and task time from CDP Performance metrics. */
export async function perfMetrics(page) {
  const session = await cdp(page)
  const { metrics } = await session.send('Performance.getMetrics')
  const m = Object.fromEntries(metrics.map((x) => [x.name, x.value]))
  return { heapMB: +(m.JSHeapUsedSize / 1048576).toFixed(1), taskS: +m.TaskDuration.toFixed(2), scriptS: +m.ScriptDuration.toFixed(2) }
}

export const counters = (page) => page.evaluate(() => ({ ...window.__coreStress.c }))
export const events = (page, since = 0) =>
  page.evaluate((s) => window.__coreStress.events.filter((e) => (e.t1 ?? e.t0) >= s), since)
export const longtasks = (page, sinceMs = 0) =>
  page.evaluate((s) => window.__coreStress.longtasks.filter(([start]) => start >= s), sinceMs)
export const pageNow = (page) => page.evaluate(() => performance.now())
export const warnings = (page) => page.evaluate(() => window.__coreStress.warnings)

/** Summary of long tasks: count, total ms, max ms. */
export function ltSummary(list) {
  return {
    count: list.length,
    totalMs: list.reduce((t, [, d]) => t + d, 0),
    maxMs: list.reduce((m, [, d]) => Math.max(m, d), 0),
  }
}

export function diffCounters(after, before) {
  const out = {}
  for (const key of Object.keys(after)) out[key] = after[key] - (before?.[key] ?? 0)
  return out
}

export function sumCounters(list) {
  const out = {}
  for (const c of list) for (const [k, v] of Object.entries(c)) out[k] = (out[k] ?? 0) + v
  return out
}

/** Element stamps for convergence: id → "version:nonce:deleted". */
export const pageStamps = (page) =>
  page.evaluate(() => {
    const out = {}
    for (const e of window.__excalidrawAPI.getSceneElementsIncludingDeleted())
      out[e.id] = `${e.version}:${e.versionNonce}:${e.isDeleted ? 'D' : 'L'}`
    return out
  })

/**
 * An element's content as the app compares it (merge.ts `contentSignature`): every field except the
 * transport stamps, keys sorted. Two copies with equal content differ only in `version`,
 * `versionNonce`, `updated` or `lastModifiedBy`; the app does not save such a copy again (B35).
 */
export function contentKey(element) {
  const skip = new Set(['version', 'versionNonce', 'updated', 'lastModifiedBy'])
  const canonical = (value, top) => {
    if (Array.isArray(value)) return value.map((item) => canonical(item, false))
    if (value && typeof value === 'object') {
      const out = {}
      for (const key of Object.keys(value).sort())
        if (value[key] !== undefined && !(top && skip.has(key))) out[key] = canonical(value[key], false)
      return out
    }
    return value
  }
  return JSON.stringify(canonical(element, true))
}

/** `contentKey` of the given elements in the page (the same algorithm, run in the page). */
export const pageContents = (page, ids) =>
  page.evaluate(
    (wanted, source) => {
      const contentKey = new Function(`return (${source})`)()
      const out = {}
      for (const e of window.__excalidrawAPI.getSceneElementsIncludingDeleted())
        if (wanted.includes(e.id)) out[e.id] = contentKey(e)
      return out
    },
    ids,
    contentKey.toString(),
  )

/** Detailed element snapshot for identity checks. */
export const pageElements = (page) =>
  page.evaluate(() =>
    window.__excalidrawAPI.getSceneElementsIncludingDeleted().map((e) => ({
      id: e.id,
      type: e.type,
      version: e.version,
      versionNonce: e.versionNonce,
      isDeleted: Boolean(e.isDeleted),
      x: e.x,
      y: e.y,
      width: e.width,
      height: e.height,
      text: e.text ?? null,
      fileId: e.fileId ?? null,
      points: e.points ? e.points.length : null,
      pointsSum: e.points ? e.points.reduce((s, p) => s + p[0] + p[1], 0) : null,
    })),
  )

export function elementKey(e) {
  return JSON.stringify([
    e.id,
    e.type,
    e.version,
    e.versionNonce,
    Boolean(e.isDeleted),
    e.x,
    e.y,
    e.width,
    e.height,
    e.text ?? null,
    e.fileId ?? null,
    e.points ? (Array.isArray(e.points) ? e.points.length : e.points) : null,
    e.pointsSum ?? (Array.isArray(e.points) ? e.points.reduce((s, p) => s + p[0] + p[1], 0) : null),
  ])
}

/** Compares two element lists; returns counts and a few examples. */
export function compareElements(expected, actual) {
  const a = new Map(expected.map((e) => [e.id, elementKey(e)]))
  const b = new Map(actual.map((e) => [e.id, elementKey(e)]))
  const missing = [...a.keys()].filter((id) => !b.has(id))
  const extra = [...b.keys()].filter((id) => !a.has(id))
  const differ = [...a.keys()].filter((id) => b.has(id) && a.get(id) !== b.get(id))
  return {
    identical: !missing.length && !extra.length && !differ.length,
    expected: a.size,
    actual: b.size,
    missing: missing.length,
    extra: extra.length,
    differ: differ.length,
    examples: [...missing.slice(0, 3).map((id) => `missing ${id}`), ...extra.slice(0, 3).map((id) => `extra ${id}`), ...differ.slice(0, 3).map((id) => `differ ${id}: ${a.get(id)} vs ${b.get(id)}`)],
  }
}

// ---- Admin oracle (test boards only) ----

function assertTestBoard(head) {
  if (head && !String(head.ownerId).startsWith(TEST_PREFIX)) throw new Error('refusing to read a non-test board')
}

export async function adminHead(boardId) {
  const snap = await devAdmin().db.doc(`sceneHeads/${boardId}`).get()
  if (!snap.exists) return null
  const data = snap.data()
  assertTestBoard(data)
  return { ...data, _docBytes: firestoreDocSize(`sceneHeads/${boardId}`, data) }
}

export async function adminObject(path) {
  const [bytes] = await devAdmin().bucket.file(path).download()
  return { gzBytes: bytes.length, object: JSON.parse(gunzipSync(bytes).toString('utf8')), jsonBytes: gunzipSync(bytes).length }
}

export async function adminHeadScene(boardId) {
  const head = await adminHead(boardId)
  if (!head) return null
  const { object, gzBytes, jsonBytes } = await adminObject(head.objectPath)
  return { head, object, gzBytes, jsonBytes }
}

/** Pending delta documents of a test board (delta saves): count and body bytes. */
export async function adminDeltas(boardId) {
  assertTestBoard(await adminHead(boardId))
  const snap = await devAdmin().db.collection(`sceneHeads/${boardId}/deltas`).get()
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }))
}

/**
 * What a reader shows: the head's object with the pending deltas folded in (the server's fold, as
 * compaction writes it). Without deltas it is the head's object (adminHeadScene).
 */
export async function adminScene(boardId) {
  const scene = await adminHeadScene(boardId)
  if (!scene) return null
  const deltas = await adminDeltas(boardId)
  if (!deltas.length) return { ...scene, pendingDeltas: 0, pendingDeltaBytes: 0 }
  const format = await import(new URL('../../functions/lib/v2/format.js', import.meta.url).href)
  const { foldDeltas } = await import(new URL('../../functions/lib/v2/merge.js', import.meta.url).href)
  const foldable = deltas.map((d) => ({
    id: d.id,
    createdAtMs: d.createdAt?.toMillis?.() ?? Date.now(),
    body: format.decodeDeltaBody(new Uint8Array(d.body)),
  }))
  return {
    ...scene,
    object: foldDeltas(scene.object, foldable, Date.now()),
    pendingDeltas: deltas.length,
    pendingDeltaBytes: deltas.reduce((t, d) => t + (d.sizeBytes ?? 0), 0),
  }
}

/** The page's build saves deltas (the default; VITE_DELTA_SAVES=false on the dev server turns it off). */
export const pageDeltaSaves = (page) =>
  page.evaluate(async () => (await import('/src/features/board-core/cloud-scene-store.ts')).deltaSavesEnabled())

/** Saves (head commits or deltas), bytes and pending deltas from page counter diffs and the board. */
export async function saveStats(boardId, counters, minutes) {
  const saves = counters.commitOk + counters.deltaOk
  const deltas = await adminDeltas(boardId)
  return {
    savesPerMin: +(saves / minutes).toFixed(1),
    deltasPerMin: +(counters.deltaOk / minutes).toFixed(1),
    headCommitsPerMin: +(counters.commitOk / minutes).toFixed(1),
    bytesPerSave: saves ? Math.round((counters.putSceneBytes + counters.deltaBytes) / saves) : null,
    deltasPending: deltas.length,
  }
}

export async function adminVersions(boardId) {
  const head = await adminHead(boardId)
  assertTestBoard(head)
  const snap = await devAdmin().db.collection(`sceneHeads/${boardId}/versions`).get()
  return snap.docs.map((d) => ({ id: d.id, ...d.data(), _docBytes: firestoreDocSize(d.ref.path, d.data()) }))
}

export async function adminObjects(boardId, kind = 'scenes') {
  const head = await adminHead(boardId)
  assertTestBoard(head)
  const [files] = await devAdmin().bucket.getFiles({ prefix: `boards/${boardId}/${kind}/` })
  return files.map((f) => ({ name: f.name, size: Number(f.metadata.size), created: f.metadata.timeCreated }))
}

export async function adminRoom(boardId) {
  const head = await adminHead(boardId)
  assertTestBoard(head)
  const snap = await devAdmin().rtdb.ref(`rooms/${boardId}`).get()
  return snap.val() ?? {}
}

/** Approximate Firestore stored document size (name + fields, per the documented rules). */
export function firestoreDocSize(path, data) {
  const nameSize = path.split('/').reduce((t, s) => t + Buffer.byteLength(s) + 1, 0) + 16
  const valueSize = (v) => {
    if (v === null || v === undefined) return 1
    if (typeof v === 'boolean') return 1
    if (typeof v === 'number') return 8
    if (typeof v === 'string') return Buffer.byteLength(v) + 1
    if (v?.toMillis) return 8
    if (Array.isArray(v)) return v.reduce((t, x) => t + valueSize(x), 0)
    if (typeof v === 'object') return Object.entries(v).reduce((t, [k, x]) => t + Buffer.byteLength(k) + 1 + valueSize(x), 0)
    return 8
  }
  return nameSize + valueSize(data) + 32
}

/** Kill a browser's whole process tree (simulates a crashed/killed tab, no clean close). */
export function killBrowser(browser) {
  const pid = browser.process()?.pid
  if (!pid) return false
  if (process.platform === 'win32') spawnSync(taskkillExe, ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' })
  else process.kill(pid, 'SIGKILL')
  return true
}

export function percentile(values, p) {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return +sorted[index].toFixed(1)
}

export const kb = (n) => +(n / 1024).toFixed(1)
export const mb = (n) => +(n / 1048576).toFixed(2)

/** Storage rule probe from a signed-in page: 'ok' or the Firebase error code. */
export async function storageProbe(page, path, op) {
  return page.evaluate(
    async (path, op) => {
      const firebase = await import('/src/lib/firebase.ts')
      const src = await (await fetch('/src/lib/firebase.ts')).text()
      const url = src.match(/"(\/node_modules\/\.vite[^/]*\/deps\/firebase_storage\.js\?v=\w+)"/)[1]
      const s = await import(url)
      const r = s.ref(firebase.getFirebaseStorage(), path)
      try {
        if (op === 'meta') await s.getMetadata(r)
        else if (op === 'get') await s.getBytes(r)
        else
          await s.uploadBytes(r, new Uint8Array([137, 80, 78, 71]), {
            contentType: 'image/png',
            customMetadata: { uploaderUid: firebase.getFirebaseAuth().currentUser.uid },
          })
        return 'ok'
      } catch (e) {
        return e.code ?? String(e.message)
      }
    },
    path,
    op,
  )
}

/** Head CAS through the app's own CloudBackend (real Firestore rules), from a signed-in page. */
export async function clientCommit(page, boardId, baseRevision, write) {
  return page.evaluate(
    async (boardId, baseRevision, write) => {
      const { boardCoreServices } = await import('/src/features/scenes/scene-reader-v2.ts')
      const t0 = Date.now()
      try {
        const out = await boardCoreServices().cloud.commitHead(boardId, baseRevision, write)
        return { ok: out.ok, revision: out.ok ? out.head.revision : out.current?.revision, t0, t1: Date.now() }
      } catch (e) {
        return { ok: false, error: e.code ?? String(e.message), t0, t1: Date.now() }
      }
    },
    boardId,
    baseRevision,
    write,
  )
}

/** Read-only: the Firestore TTL config of versions.expiresAt (field index API). */
export async function ttlPolicy() {
  try {
    const { createRequire } = await import('node:module')
    const { join } = await import('node:path')
    const { repoRoot } = await import('./dev-env.mjs')
    const req = createRequire(join(repoRoot, 'functions', 'package.json'))
    const reqAdmin = createRequire(req.resolve('firebase-admin'))
    const { GoogleAuth } = reqAdmin('google-auth-library')
    const client = await new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] }).getClient()
    const r = await client.request({
      url: 'https://firestore.googleapis.com/v1/projects/open-excalidraw-dev-2/databases/(default)/collectionGroups/versions/fields/expiresAt',
    })
    return r.data.ttlConfig ?? { state: 'none' }
  } catch (e) {
    return { error: String(e.response?.status ?? e.message).slice(0, 120) }
  }
}

export async function waitForAdminHead(boardId, timeout = 60_000) {
  const t0 = Date.now()
  for (;;) {
    const head = await adminHead(boardId)
    if (head) return head
    if (Date.now() - t0 > timeout) throw new Error('no head')
    await sleep(300)
  }
}
