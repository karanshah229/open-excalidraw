#!/usr/bin/env node
// One-shot runner for the v2 wiring E2E: starts the emulators (v2.firebase.json, ports
// 9900-9999, real rules + functions/lib), a Vite dev server (5190), runs
// tests/v2-wire/e2e.mjs, then stops everything. Extra arguments are passed to e2e.mjs
// (e.g. --only=create,live).
//
//   node tests/v2-wire/run-e2e.mjs [--only=...] [--keep]   (--keep leaves the stack running)
//   node tests/v2-wire/run-e2e.mjs --dev [--only=...]       (real dev Firebase, see below)
//
// --dev (or V2_TARGET=dev): starts nothing. Runs e2e.mjs with V2_TARGET=dev against the already
// running Vite dev server (V2_DEV_BASE, default http://localhost:5173) wired to the dev project;
// the Admin SDK uses the operator's ADC. Fails fast when the dev server is not reachable.
//
// Java 21+: V2_JAVA_HOME, else Android Studio's JBR on Windows, else JAVA_HOME / PATH
// (tests/helpers/platform.mjs emulatorEnv). JAVA_TOOL_OPTIONS unset, private TMP.
import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { emulatorEnv, isWindows, killTree } from '../helpers/platform.mjs'

const root = resolve(fileURLToPath(new URL('.', import.meta.url)), '../..')
const tmp = resolve(root, '.system_generated/tmp-wire')
mkdirSync(tmp, { recursive: true })
const keep = process.argv.includes('--keep')
const devTarget = process.argv.includes('--dev') || process.env.V2_TARGET === 'dev'
const e2eArgs = process.argv.slice(2).filter((arg) => arg !== '--keep' && arg !== '--dev')

if (devTarget) {
  const devBase = process.env.V2_DEV_BASE ?? 'http://localhost:5173'
  const up = await fetch(devBase).then((response) => response.ok).catch(() => false)
  if (!up) {
    console.error(`dev target: no Vite dev server at ${devBase}; start it (it is not started here)`)
    process.exit(1)
  }
  const child = spawn(process.execPath, [fileURLToPath(new URL('./e2e.mjs', import.meta.url)), ...e2eArgs], {
    env: { ...process.env, V2_TARGET: 'dev' },
    stdio: 'inherit',
  })
  process.exit(await new Promise((done) => child.on('exit', (status) => done(status ?? 1))))
}

const env = emulatorEnv({ ...process.env, TMP: tmp, TEMP: tmp })

const children = []
function start(name, command) {
  const child = spawn(command, {
    cwd: root,
    env,
    shell: true,
    // POSIX: own process group, so stopAll() also stops the emulators' Java children.
    detached: !isWindows,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (chunk) => process.env.V2_RUNNER_VERBOSE && process.stdout.write(`[${name}] ${chunk}`))
  child.stderr.on('data', (chunk) => process.env.V2_RUNNER_VERBOSE && process.stderr.write(`[${name}] ${chunk}`))
  children.push(child)
  return child
}
function stopAll() {
  for (const child of children) killTree(child, 'SIGTERM')
}
async function waitHttp(url, timeoutMs, label, ready = () => true) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (
      await fetch(url)
        .then((response) => ready(response)) // by default any HTTP answer means the server is listening
        .catch(() => false)
    )
      return
    await new Promise((r) => setTimeout(r, 500))
  }
  throw new Error(`${label} did not start within ${timeoutMs} ms (${url})`)
}

process.on('SIGINT', () => {
  stopAll()
  process.exit(130)
})

let code = 1
try {
  start(
    'emulators',
    'pnpm exec firebase emulators:start --config v2.firebase.json --project demo-image-persistence --only auth,firestore,database,storage,functions',
  )
  start(
    'vite-v2',
    'pnpm --filter @agentic-whiteboard/whiteboard exec vite --mode v2 --host 127.0.0.1 --port 5190 --strictPort',
  )
  await waitHttp('http://127.0.0.1:9920/', 180_000, 'Firestore emulator')
  await waitHttp('http://127.0.0.1:9910/', 180_000, 'Auth emulator')
  await waitHttp('http://127.0.0.1:9930/.json?ns=demo-image-persistence', 180_000, 'RTDB emulator')
  await waitHttp('http://127.0.0.1:9940/', 180_000, 'Storage emulator')
  await waitHttp(
    'http://127.0.0.1:9950/demo-image-persistence/us-central1/migrateBoardToV2',
    180_000,
    'Functions emulator',
    // The emulator answers 404 until it has loaded the function definitions.
    (response) => response.status !== 404,
  )
  await waitHttp('http://127.0.0.1:5190/', 120_000, 'Vite v2')
  // Asynchronous on purpose: a blocking spawnSync stops this process from draining the children's
  // stdout pipes, and on Windows pipe writes are synchronous, so the Firebase CLI (with the auth
  // emulator inside it) froze once its log filled the pipe buffer during long runs.
  code = await new Promise((done) => {
    const child = spawn(process.execPath, [resolve(root, 'tests/v2-wire/e2e.mjs'), ...e2eArgs], {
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
  if (!keep) stopAll()
}
process.exit(code)
