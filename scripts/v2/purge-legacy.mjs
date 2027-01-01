#!/usr/bin/env node
/**
 * Operator script: permanently deletes the v1 board data that the migration left in place
 * (docs/rework/rollout.md step 14, "Later"). THIS CANNOT BE UNDONE and ends the rollback to v1:
 * take a backup first, and run scripts/v2/verify-boards.mjs just before (it needs the v1 data).
 *
 * Deletes:
 *   - Firestore `boardScenes/{id}/**`, the embedded `scene` field of `boardShares/{id}` and of
 *     `users/{uid}/projects/{pid}/boards/{id}`, `boardShares/{id}/history/**`,
 *     `boardAssetLocations/**`, and the v1 job state `system/boardHistory*`
 *   - Storage `boards/{id}/assets/*` and `users/{uid}/.../boards/{id}/assets/*`
 *   - Realtime Database `boards`, `presence`, `activeSessions`, `system`
 * Never touches v2 data (sceneHeads, scenes/, files/, slideNotes, rooms, access records) or any
 * other collection.
 *
 * A board's v1 content is deleted only when its v2 head exists and the head's scene object can be
 * read. Any other board with v1 content is kept and listed as `kept`, and then the Realtime
 * Database and the other shared v1 state are kept too.
 *
 *   node scripts/v2/purge-legacy.mjs --project <id> --database-url <url>            # dry run (default)
 *   node scripts/v2/purge-legacy.mjs --project <id> --database-url <url> --apply    # delete
 *
 * Options: --bucket <name>, --report <file> (counts and board ids, never content),
 * --i-understand-production (required for the production project). Idempotent: re-run until the dry
 * run reports zeros. Exit code 1: a board was kept or a delete failed.
 */
import { writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { defaultBucket } from './migrate-all.mjs'

export const PRODUCTION_PROJECT = 'open-excalidraw-b2ab4'
const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const RTDB_ROOTS = ['boards', 'presence', 'activeSessions', 'system']
const V1_SYSTEM_DOCS = ['boardHistoryCleanup', 'boardHistoryResourceCleanup', 'boardHistoryRollout']
const VALUE_FLAGS = { '--project': 'project', '--database-url': 'databaseUrl', '--bucket': 'bucket', '--report': 'report' }

export function parseArgs(argv) {
  const options = { apply: false, iUnderstandProduction: false }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--apply') options.apply = true
    else if (arg === '--dry-run') options.apply = false
    else if (arg === '--i-understand-production') options.iUnderstandProduction = true
    else if (VALUE_FLAGS[arg]) {
      const value = argv[++index]
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value`)
      options[VALUE_FLAGS[arg]] = value
    } else throw new Error(`unknown argument: ${arg}`)
  }
  if (!options.project) throw new Error('--project <id> is required (no default project is ever used)')
  if (!/^[a-z0-9-]{4,40}$/.test(options.project)) throw new Error(`invalid project id: ${options.project}`)
  if (!options.databaseUrl) throw new Error('--database-url <url> is required')
  if (!options.databaseUrl.includes(options.project)) throw new Error('--database-url belongs to another project')
  if (options.project === PRODUCTION_PROJECT && !options.iUnderstandProduction)
    throw new Error(`refusing to run against production (${PRODUCTION_PROJECT}) without --i-understand-production`)
  return options
}

/** The board an old image belongs to, or null when `name` is not a v1 image. */
export function legacyAssetBoard(name) {
  return /^(?:users\/[^/]+\/(?:.+\/)?)?boards\/([^/]+)\/assets\/.+$/.exec(name)?.[1] ?? null
}

/** Why the v2 copy of a board cannot replace its v1 content; null when it can. */
async function v2Problem(db, bucket, boardId) {
  const head = (await db.doc(`sceneHeads/${boardId}`).get()).data()
  if (!head) return 'no v2 head'
  if (!String(head.objectPath).startsWith(`boards/${boardId}/scenes/`)) return 'unexpected scene path'
  try {
    const [bytes] = await bucket.file(head.objectPath).download({ decompress: false })
    const json = bytes[0] === 0x1f ? gunzipSync(bytes) : bytes
    return Array.isArray(JSON.parse(json.toString('utf8')).elements) ? null : 'scene object without elements'
  } catch (error) {
    return `scene object unreadable: ${error.message}`
  }
}

/** Every v1 record that belongs to one board, by board id. */
async function inventory(db, bucket) {
  const boards = new Map()
  const of = (id) => {
    if (!boards.has(id)) boards.set(id, { trees: [], scenes: [], assets: [], assetBytes: 0, hasContent: false })
    return boards.get(id)
  }
  for (const reference of await db.collection('boardScenes').listDocuments()) {
    const board = of(reference.id)
    board.trees.push(reference)
    board.hasContent = true
  }
  const shares = (await db.collection('boardShares').get()).docs
  const metadata = (await db.collectionGroup('boards').get()).docs.filter((doc) => doc.ref.path.startsWith('users/'))
  for (const doc of [...shares, ...metadata]) {
    const scene = doc.data().scene
    if (scene === undefined) continue
    const board = of(doc.id)
    board.scenes.push(doc.ref)
    if (scene?.elements?.length) board.hasContent = true
  }
  for (const share of shares) {
    const history = share.ref.collection('history')
    if ((await history.limit(1).get()).empty) continue
    const board = of(share.id)
    board.trees.push(history)
    board.hasContent = true
  }
  for (const prefix of ['boards/', 'users/']) {
    const [files] = await bucket.getFiles({ prefix })
    for (const file of files) {
      const id = legacyAssetBoard(file.name)
      if (!id) continue
      const board = of(id)
      board.assets.push(file)
      board.assetBytes += Number(file.metadata.size ?? 0)
      board.hasContent = true
    }
  }
  return boards
}

async function purgeBoard(db, FieldValue, board) {
  // The scene fields first: an interrupted run then leaves the board listed by its remaining trees.
  for (const reference of board.scenes) await reference.update({ scene: FieldValue.delete() })
  for (const tree of board.trees) await db.recursiveDelete(tree)
  for (const file of board.assets) await file.delete({ ignoreNotFound: true })
}

/** v1 state that belongs to no single board: deleted last, and only when no board was kept. */
async function sharedState(db, rtdb) {
  const documents = (await db.collection('boardAssetLocations').get()).docs.map((doc) => doc.ref)
  for (const id of V1_SYSTEM_DOCS) {
    const doc = await db.doc(`system/${id}`).get()
    if (doc.exists) documents.push(doc.ref)
  }
  const roots = []
  for (const root of RTDB_ROOTS) if ((await rtdb.ref(root).limitToFirst(1).get()).exists()) roots.push(root)
  return { documents, roots }
}

export async function purgeLegacy({ db, bucket, rtdb, FieldValue, apply, log = console.log }) {
  const totals = { boards: 0, purged: 0, kept: 0, failed: 0, sceneTrees: 0, sceneFields: 0, assets: 0, assetBytes: 0 }
  const kept = []
  for (const [boardId, board] of await inventory(db, bucket)) {
    totals.boards++
    const problem = board.hasContent ? await v2Problem(db, bucket, boardId) : null
    if (problem) {
      totals.kept++
      kept.push({ boardId, problem })
      log(`[purge-legacy] kept         ${boardId} ${problem}`)
      continue
    }
    totals.sceneTrees += board.trees.length
    totals.sceneFields += board.scenes.length
    totals.assets += board.assets.length
    totals.assetBytes += board.assetBytes
    const counts = `trees=${board.trees.length} sceneFields=${board.scenes.length} images=${board.assets.length}`
    if (!apply) {
      log(`[purge-legacy] would-purge  ${boardId} ${counts}`)
      continue
    }
    try {
      await purgeBoard(db, FieldValue, board)
      totals.purged++
      log(`[purge-legacy] purged       ${boardId} ${counts}`)
    } catch (error) {
      totals.failed++
      log(`[purge-legacy] failed       ${boardId} ${error.message}`)
    }
  }
  const shared = await sharedState(db, rtdb)
  const state = { documents: shared.documents.map((reference) => reference.path), rtdb: shared.roots }
  const removeShared = apply && !totals.kept && !totals.failed
  if (removeShared) {
    for (const reference of shared.documents) await db.recursiveDelete(reference)
    for (const root of shared.roots) await rtdb.ref(root).remove()
  }
  log(`[purge-legacy] shared state ${removeShared ? 'deleted' : 'found'}: documents=${state.documents.length} rtdb=${state.rtdb.join(',') || 'none'}`)
  log(`[purge-legacy] summary ${JSON.stringify(totals)}`)
  return { totals, kept, shared: state }
}

export async function main(argv = process.argv.slice(2)) {
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    console.error(`purge-legacy: ${error.message}`)
    return 2
  }
  const emulators = ['FIRESTORE_EMULATOR_HOST', 'FIREBASE_STORAGE_EMULATOR_HOST', 'FIREBASE_DATABASE_EMULATOR_HOST']
  const set = emulators.filter((name) => process.env[name]).length
  if (set && set !== emulators.length) {
    console.error('purge-legacy: only some emulators are configured; refusing to mix emulators and a real project')
    return 2
  }
  const emulated = set > 0
  const require = createRequire(join(repoRoot, 'functions', 'package.json'))
  const { initializeApp, applicationDefault, deleteApp } = require('firebase-admin/app')
  const { getFirestore, FieldValue } = require('firebase-admin/firestore')
  const { getStorage } = require('firebase-admin/storage')
  const { getDatabase } = require('firebase-admin/database')
  const storageBucket =
    options.bucket ?? (emulated ? `${options.project}.appspot.com` : await defaultBucket(require, options.project))
  console.log(
    `[purge-legacy] project=${options.project} mode=${options.apply ? 'APPLY' : 'dry-run'}${emulated ? ' (emulators)' : ''} bucket=${storageBucket}`,
  )
  const app = initializeApp({
    ...(emulated ? {} : { credential: applicationDefault() }),
    projectId: options.project,
    databaseURL: options.databaseUrl,
    storageBucket,
  })
  try {
    const result = await purgeLegacy({
      db: getFirestore(app),
      bucket: getStorage(app).bucket(),
      rtdb: getDatabase(app),
      FieldValue,
      apply: options.apply,
    })
    if (options.report)
      await writeFile(options.report, `${JSON.stringify({ project: options.project, apply: options.apply, ...result }, null, 2)}\n`)
    return result.totals.kept || result.totals.failed ? 1 : 0
  } finally {
    await deleteApp(app)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main()
