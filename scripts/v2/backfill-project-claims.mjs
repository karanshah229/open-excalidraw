#!/usr/bin/env node
/**
 * Operator script: creates projectClaims/{projectId} for every existing project id
 * (functions/src/v2/project-claims.ts). The claim goes to the owner whose private project document
 * was created first; existing claims are never changed; contested ids (more than one account has
 * a private project with the id) are listed for review. Idempotent.
 *
 * Run it with --apply BEFORE deploying the functions that enforce claims (so no lazy claim is
 * made for a legacy id first), and once more right after the deploy (projects created in between).
 * Uses Application Default Credentials unless pointed at emulators. Build functions first:
 * `pnpm --filter @agentic-whiteboard/functions build`.
 *
 *   node scripts/v2/backfill-project-claims.mjs --project <id>            # dry run (default)
 *   node scripts/v2/backfill-project-claims.mjs --project <id> --apply    # write the claims
 *
 * Options:
 *   --project <id>             required; the Firebase project
 *   --apply                    write claims (without it nothing is written)
 *   --project-id <projectId>   only this project id (repeatable)
 *   --i-understand-production  required in addition to --project for the production project
 */
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join } from 'node:path'

export const PRODUCTION_PROJECT = 'open-excalidraw-b2ab4'
const repoRoot = fileURLToPath(new URL('../..', import.meta.url))

export function parseArgs(argv) {
  const options = { apply: false, iUnderstandProduction: false, projectIds: [] }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--apply') options.apply = true
    else if (arg === '--dry-run') options.apply = false
    else if (arg === '--i-understand-production') options.iUnderstandProduction = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--project' || arg === '--project-id') {
      const value = argv[++index]
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value`)
      if (arg === '--project') options.project = value
      else if (!/^[\w-]{1,100}$/.test(value)) throw new Error(`invalid project id: ${value}`)
      else options.projectIds.push(value)
    } else throw new Error(`unknown argument: ${arg}`)
  }
  if (options.help) return options
  if (!options.project) throw new Error('--project <id> is required (no default project is ever used)')
  if (!/^[a-z0-9-]{4,40}$/.test(options.project)) throw new Error(`invalid Firebase project: ${options.project}`)
  if (options.project === PRODUCTION_PROJECT && !options.iUnderstandProduction)
    throw new Error(`refusing to run against production (${PRODUCTION_PROJECT}) without --i-understand-production`)
  return options
}

const usage = () =>
  console.log(`usage: node scripts/v2/backfill-project-claims.mjs --project <id> [--apply] [--project-id id ...]
       [--i-understand-production]
Dry run unless --apply is given.`)

export async function main(argv = process.argv.slice(2)) {
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    console.error(`backfill-project-claims: ${error.message}`)
    usage()
    return 2
  }
  if (options.help) {
    usage()
    return 0
  }
  // V2_BUILD_DIR: the test runner's temp build; operators use functions/lib.
  const lib = join(process.env.V2_BUILD_DIR ?? join(repoRoot, 'functions', 'lib'), 'v2', 'project-claims.js')
  if (!existsSync(lib)) {
    console.error('backfill-project-claims: functions/lib is not built; run `pnpm --filter @agentic-whiteboard/functions build`')
    return 2
  }
  const emulated = Boolean(process.env.FIRESTORE_EMULATOR_HOST)
  console.log(
    `[backfill-project-claims] project=${options.project} mode=${options.apply ? 'APPLY' : 'dry-run'}${emulated ? ' (emulators)' : ''}` +
      (options.projectIds.length ? ` projectIds=${options.projectIds.length}` : ''),
  )
  // firebase-functions params are read at module load by the shared code.
  process.env.GCLOUD_PROJECT = options.project
  process.env.FIRESTORE_FUNCTION_REGION ??= 'us-central1'
  process.env.SYNC_ACCESS_FUNCTION_REGION ??= 'us-central1'
  const require = createRequire(join(repoRoot, 'functions', 'package.json'))
  const { initializeApp, applicationDefault, getApps, deleteApp } = require('firebase-admin/app')
  initializeApp({ ...(emulated ? {} : { credential: applicationDefault() }), projectId: options.project })
  try {
    const { backfillProjectClaims } = await import(pathToFileURL(lib).href)
    const result = await backfillProjectClaims({
      apply: options.apply,
      projectIds: options.projectIds,
      onEntry: (entry) => {
        // Ids and statuses only; owner uids are printed for contested ids, which need review.
        const owner = entry.ownerId ? ` owner=${entry.ownerId}` : ''
        const contested = entry.contested ? ` CONTESTED owners=${entry.owners.join(',')}` : ''
        if (entry.status !== 'already-claimed' || entry.contested)
          console.log(`${entry.status.padEnd(16)} ${entry.projectId}${owner}${contested}${entry.error ? ` error=${entry.error}` : ''}`)
      },
    })
    const { entries: _entries, ...totals } = result
    console.log(`[backfill-project-claims] ${JSON.stringify(totals)}`)
    return result.failed ? 1 : 0
  } finally {
    await Promise.all(getApps().map((app) => deleteApp(app)))
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main()
