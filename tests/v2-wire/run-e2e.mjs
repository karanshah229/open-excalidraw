#!/usr/bin/env node
// One-shot runner for the v2 wiring E2E: starts the emulators (v2.firebase.json, ports
// 9900-9999, real rules + functions/lib), a v2 Vite dev server (5190) and a v1 Vite dev server
// on the same emulators (5191, for the legacy-migration scenario), runs tests/v2-wire/e2e.mjs,
// then stops everything. Extra arguments are passed to e2e.mjs (e.g. --only=create,live).
//
//   node tests/v2-wire/run-e2e.mjs [--only=...] [--keep]   (--keep leaves the stack running)
//
// Windows: Android Studio's JBR (Java 21+), JAVA_TOOL_OPTIONS unset, private TMP.
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('.', import.meta.url)), '../..')
const tmp = resolve(root, '.system_generated/tmp-wire')
mkdirSync(tmp, { recursive: true })
const keep = process.argv.includes('--keep')
const e2eArgs = process.argv.slice(2).filter((arg) => arg !== '--keep')

const javaHome = process.env.V2_JAVA_HOME ?? 'C:/Program Files/Android/Android Studio/jbr'
const env = { ...process.env, TMP: tmp, TEMP: tmp, JAVA_HOME: javaHome }
delete env.JAVA_TOOL_OPTIONS
env.PATH = `${resolve(javaHome, 'bin')}${process.platform === 'win32' ? ';' : ':'}${env.PATH ?? env.Path ?? ''}`
delete env.Path

const children = []
function start(name, command, extraEnv = {}) {
  const child = spawn(command, {
    cwd: root,
    env: { ...env, ...extraEnv },
    shell: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (chunk) => process.env.V2_RUNNER_VERBOSE && process.stdout.write(`[${name}] ${chunk}`))
  child.stderr.on('data', (chunk) => process.env.V2_RUNNER_VERBOSE && process.stderr.write(`[${name}] ${chunk}`))
  children.push(child)
  return child
}
function stopAll() {
  for (const child of children) {
    if (process.platform === 'win32')
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    else child.kill('SIGTERM')
  }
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
  start(
    'vite-v1',
    'pnpm --filter @agentic-whiteboard/whiteboard exec vite --mode v2 --host 127.0.0.1 --port 5191 --strictPort',
    { VITE_BOARD_CORE: 'v1' },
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
  await waitHttp('http://127.0.0.1:5191/', 120_000, 'Vite v1')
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
