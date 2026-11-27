#!/usr/bin/env node
/**
 * Operator script: batch-migrate legacy boards to the v2 board core (ADR 008 §3 "Batch").
 * Wraps migrateAllBoardsToV2() from functions/lib/v2/migrate-all-admin.js (build functions first:
 * `pnpm --filter @agentic-whiteboard/functions build`). Uses Application Default Credentials
 * (`gcloud auth application-default login`) unless pointed at emulators.
 *
 *   node scripts/v2/migrate-all.mjs --project <id>                 # dry run (default): report only
 *   node scripts/v2/migrate-all.mjs --project <id> --apply         # write v2 heads, versions, files
 *
 * Options:
 *   --project <id>             required; the Firebase project to migrate
 *   --apply                    actually migrate (without it nothing is written)
 *   --limit <n>                stop after n boards
 *   --start-after <boardId>    resume the boardScenes walk after this id (printed as nextCursor)
 *   --include-embedded         also migrate never-chunked boards found via users/*\/projects/*\/boards
 *   --bucket <name>            Storage bucket (default: the project's <project>.firebasestorage.app or <project>.appspot.com, whichever exists)
 *   --report <file>            write the full JSON report to this file
 *   --i-understand-production  required in addition to --project for the production project
 *
 * The migration is idempotent: boards that already have sceneHeads/{id} are reported as
 * `already-v2`. One failing board never
 * stops the batch; re-run the script to retry failures.
 */
import { writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join } from 'node:path'

export const PRODUCTION_PROJECT = 'open-excalidraw-b2ab4'
const repoRoot = fileURLToPath(new URL('../..', import.meta.url))

/**
 * The project's default Storage bucket. Projects created since late 2024 (including dev and
 * production here) use `<project>.firebasestorage.app`; older ones `<project>.appspot.com`.
 */
export async function defaultBucket(require, project) {
  const { initializeApp, applicationDefault, deleteApp } = require('firebase-admin/app')
  const { getStorage } = require('firebase-admin/storage')
  const probe = initializeApp({ credential: applicationDefault(), projectId: project }, 'bucket-probe')
  try {
    for (const name of [`${project}.firebasestorage.app`, `${project}.appspot.com`]) {
      const [exists] = await getStorage(probe).bucket(name).exists()
      if (exists) return name
    }
  } finally {
    await deleteApp(probe)
  }
  throw new Error(`No default Storage bucket found for ${project}; pass --bucket <name>.`)
}

export function parseArgs(argv) {
  const options = { apply: false, includeEmbedded: false, iUnderstandProduction: false }
  const valueFlags = {
    '--project': 'project',
    '--limit': 'limit',
    '--start-after': 'startAfter',
    '--bucket': 'bucket',
    '--report': 'report',
  }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--apply') options.apply = true
    else if (arg === '--dry-run') options.apply = false
    else if (arg === '--include-embedded') options.includeEmbedded = true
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
  if (options.limit !== undefined) {
    const limit = Number(options.limit)
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('--limit must be a positive integer')
    options.limit = limit
  }
  return options
}

const usage = () => {
  console.log(`usage: node scripts/v2/migrate-all.mjs --project <id> [--apply] [--limit n] [--start-after id]
       [--include-embedded] [--bucket name] [--report file] [--i-understand-production]
Dry run unless --apply is given.`)
}

export async function main(argv = process.argv.slice(2)) {
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    console.error(`migrate-all: ${error.message}`)
    usage()
    return 2
  }
  if (options.help) {
    usage()
    return 0
  }
  const lib = join(repoRoot, 'functions', 'lib', 'v2', 'migrate-all-admin.js')
  if (!existsSync(lib)) {
    console.error('migrate-all: functions/lib is not built; run `pnpm --filter @agentic-whiteboard/functions build`')
    return 2
  }
  const emulated = Boolean(process.env.FIRESTORE_EMULATOR_HOST)
  console.log(
    `[migrate-all] project=${options.project} mode=${options.apply ? 'APPLY' : 'dry-run'}${emulated ? ' (emulators)' : ''}` +
      (options.limit ? ` limit=${options.limit}` : '') +
      (options.startAfter ? ` startAfter=${options.startAfter}` : ''),
  )
  // firebase-functions params (region, App Check) are read at module load by the shared code.
  process.env.GCLOUD_PROJECT = options.project
  process.env.FIRESTORE_FUNCTION_REGION ??= 'us-central1'
  process.env.SYNC_ACCESS_FUNCTION_REGION ??= 'us-central1'
  process.env.ASSET_ENFORCE_APP_CHECK ??= 'false'

  const require = createRequire(join(repoRoot, 'functions', 'package.json'))
  const { initializeApp, applicationDefault, getApps, deleteApp } = require('firebase-admin/app')
  const storageBucket = options.bucket ?? (emulated ? `${options.project}.appspot.com` : await defaultBucket(require, options.project))
  console.log(`[migrate-all] bucket=${storageBucket}`)
  initializeApp({
    ...(emulated ? {} : { credential: applicationDefault() }),
    projectId: options.project,
    storageBucket,
  })
  const { migrateAllBoardsToV2 } = await import(pathToFileURL(lib).href)
  const counts = {}
  try {
    const result = await migrateAllBoardsToV2({
      dryRun: !options.apply,
      limit: options.limit,
      startAfter: options.startAfter,
      includeEmbeddedBoards: options.includeEmbedded,
      onProgress: (entry) => {
        counts[entry.status] = (counts[entry.status] ?? 0) + 1
        const detail =
          entry.status === 'failed'
            ? ` ${entry.error}`
            : entry.result?.migrated
              ? ` revision=${entry.result.head.revision} versions=${entry.result.versionsMigrated ?? 0}` +
                ` failedVersions=${entry.result.versionsFailed ?? 0} files=${entry.result.files?.copied.length ?? 0}` +
                ` missingFiles=${entry.result.files?.missing.length ?? 0}`
              : ''
        console.log(`[migrate-all] ${entry.status.padEnd(13)} ${entry.boardId}${detail}`)
      },
    })
    console.log(`[migrate-all] summary ${JSON.stringify(counts)}${result.nextCursor ? ` nextCursor=${result.nextCursor}` : ''}`)
    if (options.report)
      await writeFile(options.report, `${JSON.stringify({ project: options.project, apply: options.apply, counts, ...result }, null, 2)}\n`)
    return counts.failed ? 1 : 0
  } finally {
    await Promise.all(getApps().map((app) => deleteApp(app)))
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main()
