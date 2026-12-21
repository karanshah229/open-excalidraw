#!/usr/bin/env node
/**
 * Operator script, read-only: proves that every board shows the same drawing in the old core (v1,
 * the client on `main` at fcddd8b) and in the new core (v2: `sceneHeads/{id}` + scene object +
 * pending deltas). Run it after `migrate-all.mjs --apply` (rollout.md steps 10 and 14).
 *
 *   node scripts/v2/verify-boards.mjs --project <id> [--board <id> ...] [--out <dir>] [--report <file>]
 *
 * For each board:
 *   1. OLD drawing (scripts/v2/verify/v1-scene.mjs): what the v1 client loaded, ported from
 *      fcddd8b, not from the migration: the committed chunked revision (v1 `loadSceneRevision` +
 *      `assembleScene`), or for a never-chunked board v1's bootstrap merge of the embedded scenes
 *      (`mergeScene`), then the legacy RTDB room the v1 client joined (`mergeDeltaRecordsOntoBase`),
 *      and image bytes from each file's `dataURL` or `storagePath` (v1 `restoreSceneAssets`).
 *      The port is checked against the fcddd8b sources by tests/v2-client/verify-boards.test.ts.
 *      The migration's own reader (functions/src/v2/legacy-reader.ts) is deliberately not used.
 *   2. NEW drawing (scripts/v2/verify/v2-scene.mjs): the client's own `readHeadScene` (head object
 *      + `foldDeltas` + `downloadSceneFiles`), loaded from apps/whiteboard/src with tsx.
 *   3. Compare (scripts/v2/verify/compare.mjs, whose header lists every normalization ignored and
 *      the code that justifies it): elements by content, stacking order, appState fields that
 *      change the drawing, image bytes by sha256.
 *   4. Render (scripts/v2/verify/render.mjs): both drawings to PNG with the app's Excalidraw 0.18.1
 *      and fonts in headless Chrome; pixel diff. PNGs are saved for boards that differ.
 *   5. Report: one line per board, the JSON report (`--report`), exit 1 if any board differs or
 *      fails.
 *
 * Statuses: `same`; `same-at-migration` (the head moved on since the migration, and the drawing the
 * migration wrote is the old drawing); `edited-unverifiable` (moved on, and the migration's object
 * is gone); `differs`; `not-migrated` (old content, no `sceneHeads/{id}`); `v2-only` (no old content);
 * `empty` (nothing on either side); `old-unopenable` (v1 itself refused the stored content, e.g. a
 * corrupt revision: there is no old drawing to keep); `error`.
 *
 * Options:
 *   --project <id>             required (no default project is ever used)
 *   --board <id>               only this board (repeatable)
 *   --limit <n>                stop after n boards
 *   --out <dir>                PNGs and the default report go here (default: <tmp>/verify-boards-<project>)
 *   --report <file>            JSON report (default: <out>/report.json)
 *   --no-render                skip the pixel comparison
 *   --save-all-png             save PNGs for every rendered board, not only differing ones
 *   --max-size <px>            longest side of a rendering (default 4096)
 *   --pixel-tolerance <n>      a pixel differs when its RGBA channel differences sum above n (default 0)
 *   --port <n>                 port of the renderer's Vite server (default 5287)
 *   --bucket <name>            Storage bucket (default as migrate-all.mjs)
 *   --database-url <url>       RTDB URL (default https://<project>-default-rtdb.firebaseio.com)
 *   --i-understand-production  required in addition to --project for the production project
 *
 * Credentials: Application Default Credentials, or the emulators when FIRESTORE_EMULATOR_HOST is
 * set. Prints only board ids, counts, categories and hashes, never board content.
 */
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { NORMALIZATIONS, compareDrawings, describeDifference, sha256 } from './verify/compare.mjs'
import { V1_COMMIT, V1LoadError, loadOldBoard } from './verify/v1-scene.mjs'
import { loadClientModules, loadMigratedSnapshot, loadNewBoard } from './verify/v2-scene.mjs'

export const PRODUCTION_PROJECT = 'open-excalidraw-b2ab4'
const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
/** Statuses that fail the run. */
export const FAILING = new Set(['differs', 'error', 'not-migrated'])

export function parseArgs(argv) {
  const options = {
    boards: [],
    render: true,
    saveAllPng: false,
    iUnderstandProduction: false,
    maxSize: 4096,
    tolerance: 0,
    port: 5287,
  }
  const valueFlags = {
    '--project': 'project',
    '--limit': 'limit',
    '--out': 'out',
    '--report': 'report',
    '--bucket': 'bucket',
    '--database-url': 'databaseUrl',
    '--max-size': 'maxSize',
    '--pixel-tolerance': 'tolerance',
    '--port': 'port',
  }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--no-render') options.render = false
    else if (arg === '--save-all-png') options.saveAllPng = true
    else if (arg === '--i-understand-production') options.iUnderstandProduction = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--board') {
      const value = argv[++index]
      if (value === undefined || value.startsWith('--')) throw new Error('--board needs a value')
      if (!/^[A-Za-z0-9_-]{1,160}$/.test(value)) throw new Error(`invalid board id: ${value}`)
      options.boards.push(value)
    } else if (valueFlags[arg]) {
      const value = argv[++index]
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value`)
      options[valueFlags[arg]] = value
    } else throw new Error(`unknown argument: ${arg}`)
  }
  if (options.help) return options
  if (!options.project) throw new Error('--project <id> is required (no default project is ever used)')
  if (!/^[a-z0-9-]{4,40}$/.test(options.project)) throw new Error(`invalid project id: ${options.project}`)
  if (options.project === PRODUCTION_PROJECT && !options.iUnderstandProduction)
    throw new Error(`refusing to run against production (${PRODUCTION_PROJECT}) without --i-understand-production`)
  for (const [key, min] of [
    ['limit', 1],
    ['maxSize', 64],
    ['tolerance', 0],
    ['port', 1024],
  ]) {
    if (options[key] === undefined) continue
    const number = Number(options[key])
    if (!Number.isSafeInteger(number) || number < min) throw new Error(`--${key} must be an integer >= ${min}`)
    options[key] = number
  }
  return options
}

const usage = () =>
  console.log(`usage: node scripts/v2/verify-boards.mjs --project <id> [--board id ...] [--limit n] [--out dir] [--report file]
       [--no-render] [--save-all-png] [--max-size px] [--pixel-tolerance n] [--port n] [--bucket name]
       [--database-url url] [--i-understand-production]
Read-only. Exit 1 if any board differs, is not migrated, or fails.`)

/** `users/{ownerId}/projects/{projectId}/boards/{boardId}` → owner and project. */
function ownerBoardOf(ref) {
  const project = ref.parent.parent
  const user = project?.parent.parent
  return project && user && ref.parent.id === 'boards' && project.parent.id === 'projects' && user.parent.id === 'users'
    ? { ownerId: user.id, projectId: project.id }
    : null
}

/** Every board id with old or new content, with where it was found (the v1 request binding). */
async function discoverBoards(db) {
  const boards = new Map()
  const note = (id, binding = {}) => boards.set(id, { ...binding, ...boards.get(id) })
  for (const doc of (await db.collection('boardScenes').select('ownerId', 'projectId').get()).docs)
    note(doc.id, { ownerId: doc.get('ownerId') ?? undefined, projectId: doc.get('projectId') ?? undefined })
  for (const doc of (await db.collectionGroup('boards').select().get()).docs) {
    const binding = ownerBoardOf(doc.ref)
    if (binding) note(doc.id, binding)
  }
  for (const doc of (await db.collection('boardShares').select('ownerId', 'projectId').get()).docs)
    note(doc.id, { ownerId: doc.get('ownerId') ?? undefined, projectId: doc.get('projectId') ?? undefined })
  for (const doc of (await db.collection('sceneHeads').select().get()).docs) note(doc.id)
  return [...boards].sort(([a], [b]) => Number(a > b) - Number(a < b))
}

const shownCount = (scene) => (scene?.elements ?? []).filter((element) => element && element.isDeleted !== true).length

/** v1 file records → the client's file shape (`dataURL` from the bytes v1 would have served). */
function oldRenderFiles(old) {
  return Object.fromEntries(
    Object.entries(old.withRoom.files ?? {}).flatMap(([id, record]) => {
      const bytes = old.files[id]
      if (!bytes) return []
      const mimeType = record?.mimeType ?? 'application/octet-stream'
      return [
        [
          id,
          {
            id,
            mimeType,
            created: record?.created ?? 0,
            dataURL: `data:${mimeType};base64,${Buffer.from(bytes).toString('base64')}`,
          },
        ],
      ]
    }),
  )
}

const drawingOf = (scene) => ({ elements: scene.elements, appState: scene.appState ?? {}, files: scene.files ?? {} })

async function savePngs(out, boardId, images) {
  const dir = join(out, 'png')
  await mkdir(dir, { recursive: true })
  const saved = {}
  for (const [name, dataUrl] of Object.entries(images)) {
    if (!dataUrl || !dataUrl.startsWith('data:image/png;base64,')) continue
    const path = join(dir, `${boardId}.${name}.png`)
    await writeFile(path, Buffer.from(dataUrl.slice('data:image/png;base64,'.length), 'base64'))
    saved[name] = path
  }
  return saved
}

/** Checks one board; never throws (failures become `error` entries). */
async function verifyBoard(context, boardId, binding) {
  const { db, rtdb, bucket, client, renderer, options } = context
  const entry = { boardId, status: 'error' }
  try {
    let old
    try {
      old = await loadOldBoard({ db, rtdb, bucket, boardId, discovered: binding })
    } catch (error) {
      if (!(error instanceof V1LoadError)) throw error
      // v1 itself could not open the board: there is no old drawing to compare with.
      return { ...entry, status: 'old-unopenable', error: `old core cannot open this board: ${error.message}` }
    }
    const next = await loadNewBoard({ db, bucket, client, boardId })
    entry.source = old.source
    if (next) entry.head = { revision: next.head.revision, reason: next.head.reason, deltaCount: next.deltaCount }
    if (next?.warnings.length) entry.newWarnings = next.warnings.length
    if (old.source === 'none') {
      entry.status = next && shownCount(next.scene) ? 'v2-only' : 'empty'
      return entry
    }
    entry.old = {
      elements: shownCount(old.withRoom),
      roomChanged: old.roomChangedIds.length,
      files: Object.keys(old.files).length,
    }
    if (!next) {
      entry.status = shownCount(old.withRoom) ? 'not-migrated' : 'empty'
      return entry
    }
    const oldDrawing = { scene: old.withRoom, files: old.files }
    let target = { label: 'head', scene: next.scene, files: next.files }
    let comparison = compareDrawings(oldDrawing, target)
    const edited = next.head.reason !== 'migrate' || next.deltaCount > 0
    if (!comparison.equal && edited) {
      // Later edits explain a difference only if the drawing the migration wrote is the old one.
      entry.headComparison = { categories: comparison.categories, summary: describeDifference(comparison) }
      const snapshot = await loadMigratedSnapshot({ db, bucket, client, boardId, head: next.head })
      if (!snapshot) {
        entry.status = 'edited-unverifiable'
        entry.comparison = comparison
        return entry
      }
      target = { label: 'migrated-object', scene: snapshot.scene, files: snapshot.files }
      comparison = compareDrawings(oldDrawing, target)
    }
    entry.comparedWith = target.label
    entry.comparison = comparison
    if (!comparison.equal && old.roomChangedIds.length) {
      const committed = compareDrawings({ scene: old.committed, files: old.files }, target)
      entry.roomOnly = committed.equal
    }
    entry.status = comparison.equal ? (target.label === 'head' ? 'same' : 'same-at-migration') : 'differs'
    if (renderer) {
      const rendered = await renderer.render(
        { ...drawingOf(old.withRoom), files: oldRenderFiles(old) },
        drawingOf(target.scene),
        { maxSize: options.maxSize, tolerance: options.tolerance, wantImages: options.saveAllPng },
      )
      entry.render = {
        pixels: rendered.pixels,
        width: rendered.width,
        height: rendered.height,
        sizeDiffers: rendered.sizeDiffers,
      }
      if (rendered.fontFailures.length) entry.render.fontFailures = rendered.fontFailures
      if (rendered.emptyCanvas) entry.render.emptyCanvas = rendered.emptyCanvas
      if (rendered.images && (rendered.pixels > 0 || options.saveAllPng))
        entry.render.png = await savePngs(options.out, boardId, rendered.images)
      if (rendered.pixels > 0) {
        entry.status = 'differs'
        if (comparison.equal) entry.pixelOnly = true
      }
    }
    return entry
  } catch (error) {
    return {
      ...entry,
      status: 'error',
      error: String(error?.message ?? error)
        .split('\n')[0]
        .slice(0, 300),
    }
  }
}

function summaryLine(entry) {
  const id = entry.boardId.padEnd(28)
  if (entry.status === 'differs') {
    const extra = [
      entry.comparedWith === 'migrated-object' ? 'at migration' : null,
      entry.roomOnly ? 'old room records only' : null,
      entry.pixelOnly ? 'pixels only' : null,
      entry.render?.pixels === 0 && entry.comparison.categories.join() === 'order'
        ? 'order only; renders identical'
        : null,
      entry.render?.emptyCanvas ? 'Excalidraw drew an empty canvas' : null,
    ]
      .filter(Boolean)
      .join('; ')
    return `differs  ${id} (${describeDifference(entry.comparison, entry.render?.pixels)})${extra ? ` [${extra}]` : ''}`
  }
  if (entry.status === 'error' || entry.status === 'old-unopenable')
    return `${entry.status.padEnd(8)} ${id} ${entry.error}`
  const counts = entry.old ? ` elements=${entry.old.elements}` : ''
  const pixels = entry.render ? ` pixels=${entry.render.pixels}` : ''
  const fonts = entry.render?.fontFailures ? ` fontFailures=${entry.render.fontFailures.join('|')}` : ''
  const warn = entry.comparison?.files.missingBoth.length
    ? ` imagesMissingBoth=${entry.comparison.files.missingBoth.length}`
    : ''
  const wrap = entry.comparison?.nestedArrayWrappers.new
    ? ` nestedArrayWrappers=${entry.comparison.nestedArrayWrappers.new}`
    : ''
  return `${entry.status.padEnd(8)} ${id}${counts}${pixels}${fonts}${warn}${wrap}`
}

async function defaultBucket(require, project) {
  const { defaultBucket: probe } = await import(pathToFileURL(join(repoRoot, 'scripts', 'v2', 'migrate-all.mjs')).href)
  return probe(require, project)
}

export async function main(argv = process.argv.slice(2)) {
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    console.error(`verify-boards: ${error.message}`)
    usage()
    return 2
  }
  if (options.help) {
    usage()
    return 0
  }
  const emulated = Boolean(process.env.FIRESTORE_EMULATOR_HOST)
  options.out = resolve(options.out ?? join(tmpdir(), `verify-boards-${options.project}`))
  options.report = resolve(options.report ?? join(options.out, 'report.json'))
  await mkdir(options.out, { recursive: true })
  console.log(
    `[verify-boards] project=${options.project}${emulated ? ' (emulators)' : ''} old=v1@${V1_COMMIT} out=${options.out}`,
  )

  const require = createRequire(join(repoRoot, 'functions', 'package.json'))
  const { initializeApp, applicationDefault, getApps, deleteApp } = require('firebase-admin/app')
  const storageBucket =
    options.bucket ?? (emulated ? `${options.project}.appspot.com` : await defaultBucket(require, options.project))
  const databaseURL = options.databaseUrl ?? `https://${options.project}-default-rtdb.firebaseio.com`
  const app = initializeApp(
    {
      ...(emulated ? {} : { credential: applicationDefault() }),
      projectId: options.project,
      storageBucket,
      databaseURL,
    },
    'verify-boards',
  )
  const db = require('firebase-admin/firestore').getFirestore(app)
  const rtdb = require('firebase-admin/database').getDatabase(app)
  const bucket = require('firebase-admin/storage').getStorage(app).bucket()
  console.log(`[verify-boards] bucket=${storageBucket}`)

  let renderer = null
  try {
    const client = await loadClientModules(repoRoot)
    if (options.render) {
      const { chromePath } = await import(pathToFileURL(join(repoRoot, 'tests', 'helpers', 'platform.mjs')).href)
      const chrome = chromePath()
      if (!existsSync(chrome)) throw new Error(`Chrome not found at ${chrome}; set CHROME_PATH or pass --no-render`)
      const { startRenderer } = await import('./verify/render.mjs')
      renderer = await startRenderer({ repoRoot, port: options.port, chromePath: chrome })
    }
    const all = options.boards.length ? options.boards.map((id) => [id, {}]) : await discoverBoards(db)
    const boards = options.limit ? all.slice(0, options.limit) : all
    console.log(
      `[verify-boards] boards=${boards.length}${options.boards.length ? '' : ` (discovered ${all.length})`} render=${Boolean(renderer)}`,
    )
    const entries = []
    const counts = {}
    for (const [boardId, binding] of boards) {
      const entry = await verifyBoard({ db, rtdb, bucket, client, renderer, options }, boardId, binding)
      entries.push(entry)
      counts[entry.status] = (counts[entry.status] ?? 0) + 1
      console.log(`[verify-boards] ${summaryLine(entry)}`)
    }
    const report = {
      project: options.project,
      generatedAt: new Date().toISOString(),
      oldCore: `main@${V1_COMMIT} (ported in scripts/v2/verify/v1-scene.mjs)`,
      newCore: 'apps/whiteboard/src/features/board-core readHeadScene (working tree)',
      normalizations: NORMALIZATIONS,
      render: renderer
        ? {
            maxSize: options.maxSize,
            tolerance: options.tolerance,
            blockedOrigins: renderer.blockedOrigins(),
            pageErrors: renderer.pageErrors().length,
          }
        : null,
      counts,
      boards: entries,
    }
    await writeFile(options.report, `${JSON.stringify(report, null, 2)}\n`)
    console.log(`[verify-boards] summary ${JSON.stringify(counts)}`)
    console.log(`[verify-boards] report ${options.report} (sha256 ${sha256(JSON.stringify(entries)).slice(0, 12)})`)
    return entries.some((entry) => FAILING.has(entry.status)) ? 1 : 0
  } finally {
    await renderer?.close()
    await Promise.all(getApps().map((existing) => deleteApp(existing)))
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main()
