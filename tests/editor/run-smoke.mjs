#!/usr/bin/env node
// One-shot runner for the editor browser smoke test (tests/editor/browser-smoke.mjs): starts the
// emulators from phase1.firebase.json (ports 9700-9799, project demo-phase1) with a throwaway
// copy of functions/lib, a Vite dev server in `--mode phase1` on 9780 (apps/whiteboard/.env.phase1),
// runs the smoke test (its fake MCP bridge listens on 9799), then stops everything.
//
//   node tests/editor/run-smoke.mjs [--keep]
//
// Java 21+ via tests/helpers/platform.mjs emulatorEnv; private TMP .system_generated/tmp-phase1.
import { spawn } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, rmdir, unlink, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { emulatorEnv, isWindows, killTree, linkDir, repoRoot as root } from '../helpers/platform.mjs'

const keep = process.argv.includes('--keep')
const tmp = resolve(root, '.system_generated/tmp-phase1')
await mkdir(tmp, { recursive: true })
const env = emulatorEnv({ ...process.env, TMP: tmp, TEMP: tmp })

// Functions runtime outside the repository: functions/lib copied, node_modules linked, demo params.
await mkdir(resolve(root, '.system_generated'), { recursive: true })
const runtime = await mkdtemp(resolve(root, '.system_generated/smoke-runtime-'))
const functions = resolve(runtime, 'functions')
await mkdir(functions)
await cp(resolve(root, 'functions/lib'), resolve(functions, 'lib'), { recursive: true })
await cp(resolve(root, 'functions/package.json'), resolve(functions, 'package.json'))
await linkDir(resolve(root, 'functions/node_modules'), resolve(functions, 'node_modules'))
await writeFile(
  resolve(functions, '.env.demo-phase1'),
  'FIRESTORE_FUNCTION_REGION=us-central1\nSYNC_ACCESS_FUNCTION_REGION=us-central1\nASSET_ENFORCE_APP_CHECK=false\n',
)
const config = JSON.parse(await readFile(resolve(root, 'phase1.firebase.json'), 'utf8'))
config.functions.source = 'functions'
for (const service of ['firestore', 'database', 'storage']) config[service].rules = resolve(root, config[service].rules)
const configPath = resolve(runtime, 'firebase.json')
await writeFile(configPath, JSON.stringify(config, null, 2))

const children = []
function start(name, command, cwd = root) {
  const child = spawn(command, { cwd, env, shell: true, detached: !isWindows, stdio: ['ignore', 'pipe', 'pipe'] })
  const echo = (chunk) => process.env.SMOKE_RUNNER_VERBOSE && process.stdout.write(`[${name}] ${chunk}`)
  child.stdout.on('data', echo)
  child.stderr.on('data', echo)
  children.push(child)
  return child
}
async function waitHttp(url, timeoutMs, label, ready = () => true) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fetch(url).then(ready).catch(() => false)) return
    await new Promise((r) => setTimeout(r, 500))
  }
  throw new Error(`${label} did not start within ${timeoutMs} ms (${url})`)
}
const stopAll = () => children.forEach((child) => killTree(child, 'SIGTERM'))
process.on('SIGINT', () => {
  stopAll()
  process.exit(130)
})

let code = 1
try {
  const firebase = resolve(root, 'node_modules/.bin', isWindows ? 'firebase.cmd' : 'firebase')
  start(
    'emulators',
    `"${firebase}" emulators:start --config "${configPath}" --project demo-phase1 --only auth,firestore,database,storage,functions`,
    runtime,
  )
  start('vite', 'pnpm --filter @agentic-whiteboard/whiteboard exec vite --mode phase1 --host 127.0.0.1 --port 9780 --strictPort')
  await waitHttp('http://127.0.0.1:9720/', 180_000, 'Firestore emulator')
  await waitHttp('http://127.0.0.1:9710/', 180_000, 'Auth emulator')
  await waitHttp('http://127.0.0.1:9740/', 180_000, 'Storage emulator')
  await waitHttp(
    'http://127.0.0.1:9750/demo-phase1/us-central1/migrateBoardToV2',
    180_000,
    'Functions emulator',
    (response) => response.status !== 404,
  )
  await waitHttp('http://127.0.0.1:9780/', 120_000, 'Vite (phase1)')
  code = await new Promise((done) => {
    const child = spawn(process.execPath, [resolve(root, 'tests/editor/browser-smoke.mjs')], {
      cwd: root,
      env,
      stdio: 'inherit',
    })
    child.on('error', () => done(1))
    child.on('exit', (status) => done(status ?? 1))
  })
} catch (error) {
  console.error(error)
} finally {
  if (!keep) {
    stopAll()
    await new Promise((r) => setTimeout(r, 1500))
    // Remove the node_modules link itself first so the recursive delete never reaches functions/node_modules.
    const link = resolve(functions, 'node_modules')
    await unlink(link).catch(() => rmdir(link)).catch(() => {})
    await rm(runtime, { recursive: true, force: true }).catch(() => {})
  }
}
process.exit(code)
