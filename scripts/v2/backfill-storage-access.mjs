#!/usr/bin/env node
/**
 * Operator script: writes storageAccess/{boardId} for every existing board (heads and board
 * metadata), which storage.rules needs to authorize any scene or image read or upload. Run once
 * per project after deploying the functions that maintain it (they keep it current afterwards).
 * Idempotent. Uses Application Default Credentials. Build functions first.
 *
 *   node scripts/v2/backfill-storage-access.mjs --project <id> [--i-understand-production]
 */
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join } from 'node:path'

const PRODUCTION_PROJECT = 'open-excalidraw-b2ab4'
const repoRoot = fileURLToPath(new URL('../..', import.meta.url))

const argv = process.argv.slice(2)
const project = argv[argv.indexOf('--project') + 1]
if (!argv.includes('--project') || !project || !/^[a-z0-9-]{4,40}$/.test(project)) {
  console.error('usage: node scripts/v2/backfill-storage-access.mjs --project <id> [--i-understand-production]')
  process.exit(2)
}
if (project === PRODUCTION_PROJECT && !argv.includes('--i-understand-production')) {
  console.error(`refusing to run against production (${PRODUCTION_PROJECT}) without --i-understand-production`)
  process.exit(2)
}
const lib = join(repoRoot, 'functions', 'lib', 'v2', 'storage-access.js')
if (!existsSync(lib)) {
  console.error('functions/lib is not built; run `pnpm --filter @agentic-whiteboard/functions build`')
  process.exit(2)
}
const emulated = Boolean(process.env.FIRESTORE_EMULATOR_HOST)
process.env.GCLOUD_PROJECT = project
const require = createRequire(join(repoRoot, 'functions', 'package.json'))
const { initializeApp, applicationDefault, getApps, deleteApp } = require('firebase-admin/app')
initializeApp({ ...(emulated ? {} : { credential: applicationDefault() }), projectId: project })
const { backfillStorageAccess } = await import(pathToFileURL(lib).href)
const counts = { live: 0, notLive: 0, removed: 0 }
try {
  const result = await backfillStorageAccess({
    onProgress: (_boardId, access) => {
      if (!access) counts.removed++
      else if (access.live) counts.live++
      else counts.notLive++
    },
  })
  console.log(`[backfill-storage-access] project=${project} boards=${result.boards} failed=${result.failed} ${JSON.stringify(counts)}`)
  process.exitCode = result.failed ? 1 : 0
} finally {
  await Promise.all(getApps().map((app) => deleteApp(app)))
}
