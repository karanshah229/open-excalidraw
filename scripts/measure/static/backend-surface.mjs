// Backend surface: exported Cloud Functions (by trigger type) and security-rules sizes.
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { src, PROJECT_ID } from '../lib/paths.mjs'
import { run } from '../lib/proc.mjs'

const RULES = ['firestore.rules', 'database.rules.json', 'storage.rules']

export async function measureFunctions() {
  const entry = src('functions/lib/index.js')
  if (!fs.existsSync(entry))
    return { exported: 'n/a', reason: 'functions/lib/index.js not found (run the functions build)' }
  const child = fileURLToPath(new URL('./list-functions.child.mjs', import.meta.url))
  const { stdout } = await run(process.execPath, [child, entry], {
    cwd: src('functions'),
    shell: false,
    env: { ...process.env, GCLOUD_PROJECT: PROJECT_ID, FIREBASE_CONFIG: JSON.stringify({ projectId: PROJECT_ID }) },
  })
  const endpoints = JSON.parse(stdout.slice(stdout.indexOf('[')))
  const byTrigger = {}
  for (const e of endpoints) byTrigger[e.trigger] = (byTrigger[e.trigger] || 0) + 1
  return { exported: endpoints.length, byTrigger, names: endpoints.map((e) => `${e.name} (${e.trigger})`) }
}

export function measureRules() {
  return Object.fromEntries(
    RULES.map((file) => {
      const path = src(file)
      if (!fs.existsSync(path)) return [file, null]
      const text = fs.readFileSync(path, 'utf8')
      return [file, { bytes: Buffer.byteLength(text), lines: text.split(/\r?\n/).length }]
    }),
  )
}
