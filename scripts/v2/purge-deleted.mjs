#!/usr/bin/env node
/**
 * Operator script: purge the content of deleted boards and projects (finding F3). Wraps
 * runDeletedPurge() from functions/lib/v2/purge-deleted.js, the same code the daily
 * `purgeDeletedV2Boards` function runs (build functions first:
 * `pnpm --filter @agentic-whiteboard/functions build`). Uses Application Default Credentials
 * (`gcloud auth application-default login`) unless pointed at emulators.
 *
 *   node scripts/v2/purge-deleted.mjs --project <id>                        # dry run (default)
 *   node scripts/v2/purge-deleted.mjs --project <id> --apply                # purge
 *   node scripts/v2/purge-deleted.mjs --project <id> --board <id> --older-than-days 0 --apply
 *
 * Options:
 *   --project <id>             required; the Firebase project
 *   --apply                    actually delete (without it nothing is written)
 *   --older-than-days <n>      grace period in days (default 30, the version retention); 0 purges
 *                              any deleted board, however recent
 *   --board <id>               only this board (repeatable); no collection walk
 *   --deleted-project <id>     only this deleted project and its boards (repeatable)
 *   --limit <n>                stop after purging n boards (default 500)
 *   --bucket <name>            Storage bucket (default: <project>.firebasestorage.app or <project>.appspot.com)
 *   --database-url <url>       RTDB URL (default https://<project>-default-rtdb.firebaseio.com)
 *   --report <file>            write the full JSON report to this file
 *   --i-understand-production  required in addition to --project for the production project
 *
 * A board is purged only if, when the script reaches it, its authoritative documents still say it
 * is deleted (a restored board or project is left alone), and only after its deletion is older than
 * the grace period. Re-running is safe: purged boards are reported as `already-purged`.
 */
import { writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { defaultBucket, PRODUCTION_PROJECT } from './migrate-all.mjs'

export { PRODUCTION_PROJECT }
const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const ID = /^[\w-]{1,160}$/

export function parseArgs(argv) {
  const options = { apply: false, iUnderstandProduction: false, olderThanDays: 30, boards: [], projects: [] }
  const valueFlags = {
    '--project': 'project',
    '--older-than-days': 'olderThanDays',
    '--limit': 'limit',
    '--bucket': 'bucket',
    '--database-url': 'databaseUrl',
    '--report': 'report',
  }
  const listFlags = { '--board': 'boards', '--deleted-project': 'projects' }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--apply') options.apply = true
    else if (arg === '--dry-run') options.apply = false
    else if (arg === '--i-understand-production') options.iUnderstandProduction = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else if (valueFlags[arg] || listFlags[arg]) {
      const value = argv[++index]
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value`)
      if (listFlags[arg]) {
        if (!ID.test(value)) throw new Error(`invalid id for ${arg}: ${value}`)
        options[listFlags[arg]].push(value)
      } else options[valueFlags[arg]] = value
    } else throw new Error(`unknown argument: ${arg}`)
  }
  if (options.help) return options
  if (!options.project) throw new Error('--project <id> is required (no default project is ever used)')
  if (!/^[a-z0-9-]{4,40}$/.test(options.project)) throw new Error(`invalid project id: ${options.project}`)
  if (options.project === PRODUCTION_PROJECT && !options.iUnderstandProduction)
    throw new Error(`refusing to run against production (${PRODUCTION_PROJECT}) without --i-understand-production`)
  const days = Number(options.olderThanDays)
  if (!Number.isFinite(days) || days < 0 || String(options.olderThanDays).trim() === '')
    throw new Error('--older-than-days must be a number >= 0')
  options.olderThanDays = days
  if (options.limit !== undefined) {
    const limit = Number(options.limit)
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('--limit must be a positive integer')
    options.limit = limit
  }
  return options
}

const usage = () => {
  console.log(`usage: node scripts/v2/purge-deleted.mjs --project <id> [--apply] [--older-than-days n]
       [--board id]... [--deleted-project id]... [--limit n] [--bucket name] [--database-url url]
       [--report file] [--i-understand-production]
Dry run unless --apply is given.`)
}

export async function main(argv = process.argv.slice(2)) {
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    console.error(`purge-deleted: ${error.message}`)
    usage()
    return 2
  }
  if (options.help) {
    usage()
    return 0
  }
  const lib = join(repoRoot, 'functions', 'lib', 'v2', 'purge-deleted.js')
  if (!existsSync(lib)) {
    console.error('purge-deleted: functions/lib is not built; run `pnpm --filter @agentic-whiteboard/functions build`')
    return 2
  }
  const emulated = Boolean(process.env.FIRESTORE_EMULATOR_HOST)
  console.log(
    `[purge] project=${options.project} mode=${options.apply ? 'APPLY' : 'dry-run'}${emulated ? ' (emulators)' : ''}` +
      ` olderThanDays=${options.olderThanDays}` +
      (options.boards.length ? ` boards=${options.boards.join(',')}` : '') +
      (options.projects.length ? ` deletedProjects=${options.projects.join(',')}` : '') +
      (options.limit ? ` limit=${options.limit}` : ''),
  )
  if (options.olderThanDays < 30) console.log('[purge] note: shorter than the 30-day grace period; recent deletions cannot be restored afterwards')
  // firebase-functions params are read at module load by the shared code.
  process.env.GCLOUD_PROJECT = options.project
  process.env.FIRESTORE_FUNCTION_REGION ??= 'us-central1'
  process.env.SYNC_ACCESS_FUNCTION_REGION ??= 'us-central1'
  process.env.ASSET_ENFORCE_APP_CHECK ??= 'false'

  const require = createRequire(join(repoRoot, 'functions', 'package.json'))
  const { initializeApp, applicationDefault, getApps, deleteApp } = require('firebase-admin/app')
  const storageBucket = options.bucket ?? (emulated ? `${options.project}.appspot.com` : await defaultBucket(require, options.project))
  const databaseURL = options.databaseUrl ?? `https://${options.project}-default-rtdb.firebaseio.com`
  console.log(`[purge] bucket=${storageBucket}`)
  initializeApp({ ...(emulated ? {} : { credential: applicationDefault() }), projectId: options.project, storageBucket, databaseURL })
  const { runDeletedPurge } = await import(pathToFileURL(lib).href)
  try {
    const scoped = options.boards.length || options.projects.length
    const summary = await runDeletedPurge({
      apply: options.apply,
      graceMs: options.olderThanDays * 24 * 60 * 60 * 1000,
      maxBoards: options.limit,
      // An operator run may take as long as it needs.
      timeBudgetMs: Number.MAX_SAFE_INTEGER,
      ...(scoped ? { boardIds: options.boards, projectIds: options.projects } : {}),
      onBoard: (board) => {
        const detail =
          board.status === 'purged' || board.status === 'partial'
            ? ` objects=${board.objectsDeleted} versions=${board.versionsDeleted} notes=${board.notesDeleted} room=${board.roomRemoved}`
            : ''
        console.log(
          `[purge] ${board.status.padEnd(21)} ${board.boardId}` +
            (board.scope ? ` scope=${board.scope}` : '') +
            (board.deletedAt ? ` deletedAt=${board.deletedAt}` : '') +
            (board.reason ? ` reason=${board.reason}` : '') +
            detail,
        )
      },
      onProject: (project) =>
        console.log(`[purge] project ${project.status.padEnd(13)} ${project.projectId} boards=${project.boards.length}${project.reason ? ` reason=${project.reason}` : ''}`),
    })
    const { failures, ...counts } = summary
    console.log(`[purge] summary ${JSON.stringify(counts)}`)
    for (const failure of failures) console.log(`[purge] failed ${failure.id}: ${failure.error}`)
    if (options.report) await writeFile(options.report, `${JSON.stringify({ project: options.project, ...summary }, null, 2)}\n`)
    return failures.length ? 1 : 0
  } finally {
    await Promise.all(getApps().map((app) => deleteApp(app)))
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main()
