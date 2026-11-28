#!/usr/bin/env node
/**
 * Operator script: one-off revocation of Firebase Storage download tokens for every existing board
 * (security finding #11). Tokens minted before the revocation triggers were deployed
 * (functions/src/v2/revoke-download-tokens.ts) keep working until that board's sharing next
 * narrows; this strips them all once. The client never uses token URLs (it reads with the
 * rule-checked getBytes), so revoking is invisible to users who still have access.
 *
 * Walks every object under `boards/` page by page and, for each board that has at least one
 * object with a token, calls revokeBoardDownloadTokens(boardId) from
 * functions/lib/v2/revoke-download-tokens.js (the same code the triggers run). Build functions
 * first: `pnpm --filter @agentic-whiteboard/functions build`. Uses Application Default
 * Credentials (`gcloud auth application-default login`) unless pointed at emulators.
 * Token values are never printed.
 *
 *   node scripts/v2/revoke-all-download-tokens.mjs --project <id>            # dry run (default): counts only
 *   node scripts/v2/revoke-all-download-tokens.mjs --project <id> --apply    # strip the tokens
 *
 * Options:
 *   --project <id>             required; the Firebase project
 *   --apply                    actually revoke (without it nothing is written)
 *   --start-after <boardId>    resume the walk after this board (printed as nextCursor with --limit)
 *   --limit <n>                stop after n boards (boards with or without tokens)
 *   --bucket <name>            Storage bucket (default: <project>.firebasestorage.app or <project>.appspot.com)
 *   --report <file>            write a JSON report (counts and board ids, never tokens)
 *   --i-understand-production  required in addition to --project for the production project
 *
 * Idempotent: a board whose objects carry no token is skipped. Re-run the dry run after --apply:
 * in production it should report tokens=0, apart from tokens minted since by rule-checked reads of
 * people who still have access. (The Storage emulator always leaves one fresh, unknown token per
 * revoked object, so there a re-run reports tokens again; the old ones stay revoked.)
 * Exit code 1 means some boards failed; re-run to retry them.
 *
 * Scope: objects under `boards/` only (v2 scenes and images, and legacy `boards/{id}/assets/*`).
 * Legacy `users/{uid}/assets/*` images are covered by tests/image-token-migration.py until the
 * legacy data purge removes them.
 */
import { writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { defaultBucket } from './migrate-all.mjs'

export const PRODUCTION_PROJECT = 'open-excalidraw-b2ab4'
const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const PREFIX = 'boards/'

export function parseArgs(argv) {
  const options = { apply: false, iUnderstandProduction: false }
  const valueFlags = {
    '--project': 'project',
    '--start-after': 'startAfter',
    '--limit': 'limit',
    '--bucket': 'bucket',
    '--report': 'report',
  }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--apply') options.apply = true
    else if (arg === '--dry-run') options.apply = false
    else if (arg === '--i-understand-production') options.iUnderstandProduction = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else if (valueFlags[arg]) {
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
  if (options.startAfter !== undefined && !/^[\w-]{1,160}$/.test(options.startAfter))
    throw new Error(`invalid --start-after board id: ${options.startAfter}`)
  if (options.limit !== undefined) {
    const limit = Number(options.limit)
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('--limit must be a positive integer')
    options.limit = limit
  }
  return options
}

const usage = () => {
  console.log(`usage: node scripts/v2/revoke-all-download-tokens.mjs --project <id> [--apply] [--start-after boardId]
       [--limit n] [--bucket name] [--report file] [--i-understand-production]
Dry run unless --apply is given.`)
}

const tokenCount = (metadata) =>
  String(metadata?.metadata?.firebaseStorageDownloadTokens ?? '')
    .split(',')
    .map((token) => token.trim())
    .filter(Boolean).length

/**
 * Board-by-board walk over `boards/`. Objects of one board are contiguous in the listing, so a board
 * is complete when the next board id appears (or the listing ends). `limit` stops after n boards.
 */
async function* boardsWithObjects(bucket, { startAfter, limit }) {
  // Every name of board X sorts before `boards/X0` ('/' is 0x2F, '0' is 0x30, nothing in between),
  // and names of later boards sort at or after it.
  const startOffset = startAfter ? `${PREFIX}${startAfter}0` : undefined
  let pageToken
  let current = null
  let yielded = 0
  do {
    const [files, next] = await bucket.getFiles({
      prefix: PREFIX,
      maxResults: 1000,
      autoPaginate: false,
      pageToken,
      ...(startOffset ? { startOffset } : {}),
    })
    for (const file of files) {
      if (startOffset && file.name < startOffset) continue // in case the backend ignores startOffset
      const boardId = file.name.slice(PREFIX.length).split('/')[0]
      if (!boardId || !file.name.slice(PREFIX.length).includes('/')) continue // not a board object
      if (current && current.boardId !== boardId) {
        yield current
        if (limit && ++yielded >= limit) return
        current = null
      }
      current ??= { boardId, objects: 0, objectsWithTokens: 0, tokens: 0 }
      current.objects++
      const tokens = tokenCount(file.metadata)
      if (tokens) {
        current.objectsWithTokens++
        current.tokens += tokens
      }
    }
    pageToken = next?.pageToken
  } while (pageToken)
  if (current) yield current
}

export async function main(argv = process.argv.slice(2)) {
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    console.error(`revoke-all-download-tokens: ${error.message}`)
    usage()
    return 2
  }
  if (options.help) {
    usage()
    return 0
  }
  // V2_BUILD_DIR: the tests/v2-backend runner's fresh build; operators use functions/lib.
  const lib = join(process.env.V2_BUILD_DIR ?? join(repoRoot, 'functions', 'lib'), 'v2', 'revoke-download-tokens.js')
  if (!existsSync(lib)) {
    console.error(
      'revoke-all-download-tokens: functions/lib is not built; run `pnpm --filter @agentic-whiteboard/functions build`',
    )
    return 2
  }
  const emulated = Boolean(process.env.FIREBASE_STORAGE_EMULATOR_HOST)
  console.log(
    `[revoke-tokens] project=${options.project} mode=${options.apply ? 'APPLY' : 'dry-run'}${emulated ? ' (emulators)' : ''}` +
      (options.limit ? ` limit=${options.limit}` : '') +
      (options.startAfter ? ` startAfter=${options.startAfter}` : ''),
  )
  // firebase-functions params (region) are read at module load by the shared code.
  process.env.GCLOUD_PROJECT = options.project
  process.env.FIRESTORE_FUNCTION_REGION ??= 'us-central1'
  process.env.SYNC_ACCESS_FUNCTION_REGION ??= 'us-central1'
  process.env.ASSET_ENFORCE_APP_CHECK ??= 'false'

  const require = createRequire(join(repoRoot, 'functions', 'package.json'))
  const { initializeApp, applicationDefault, getApps, deleteApp } = require('firebase-admin/app')
  const { getStorage } = require('firebase-admin/storage')
  const storageBucket =
    options.bucket ?? (emulated ? `${options.project}.appspot.com` : await defaultBucket(require, options.project))
  console.log(`[revoke-tokens] bucket=${storageBucket} prefix=${PREFIX}`)
  initializeApp({
    ...(emulated ? {} : { credential: applicationDefault() }),
    projectId: options.project,
    storageBucket,
  })
  const { revokeBoardDownloadTokens } = await import(pathToFileURL(lib).href)

  const totals = {
    boards: 0,
    boardsWithTokens: 0,
    objects: 0,
    objectsWithTokens: 0,
    tokens: 0,
    revokedTokens: 0,
    failed: 0,
  }
  const report = { revoked: [], failed: [] }
  let lastBoard = null
  try {
    for await (const board of boardsWithObjects(getStorage().bucket(), options)) {
      lastBoard = board.boardId
      totals.boards++
      totals.objects += board.objects
      totals.objectsWithTokens += board.objectsWithTokens
      totals.tokens += board.tokens
      if (!board.tokens) continue
      totals.boardsWithTokens++
      if (!options.apply) {
        console.log(
          `[revoke-tokens] would-revoke ${board.boardId} objects=${board.objectsWithTokens}/${board.objects} tokens=${board.tokens}`,
        )
        continue
      }
      try {
        // Re-lists the board's objects and strips every token (the triggers' code path).
        const result = await revokeBoardDownloadTokens(board.boardId)
        totals.revokedTokens += result.tokens
        report.revoked.push({ boardId: board.boardId, objects: result.objects, tokens: result.tokens })
        console.log(`[revoke-tokens] revoked      ${board.boardId} objects=${result.objects} tokens=${result.tokens}`)
      } catch (error) {
        totals.failed++
        report.failed.push({ boardId: board.boardId, error: String(error?.message ?? error) })
        console.log(`[revoke-tokens] failed       ${board.boardId} ${error?.message ?? error}`)
      }
    }
    const nextCursor = options.limit && totals.boards >= options.limit ? lastBoard : null
    console.log(`[revoke-tokens] summary ${JSON.stringify(totals)}${nextCursor ? ` nextCursor=${nextCursor}` : ''}`)
    if (options.report)
      await writeFile(
        options.report,
        `${JSON.stringify({ project: options.project, apply: options.apply, bucket: storageBucket, totals, nextCursor, ...report }, null, 2)}\n`,
      )
    return totals.failed ? 1 : 0
  } finally {
    await Promise.all(getApps().map((app) => deleteApp(app)))
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main()
