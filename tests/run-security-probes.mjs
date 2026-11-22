// Runs the historical security probes against the current tree (local demo emulators only):
//   1. tests/security-local-repro.mjs  - Vite on 15173 with Firebase disabled (IndexedDB isolation)
//   2. tests/security-e2e.mjs          - emulators of security-e2e.firebase.json + Vite 15174
//   3. tests/security-audit-repro.mjs  - rules/functions reproductions on the same emulators
// Each probe prints FIXED / REPRODUCED per finding and fails when a verdict differs from the
// recorded expectation. Needs functions/lib (pnpm --filter @agentic-whiteboard/functions build).
//   node tests/run-security-probes.mjs [--only=local,e2e,audit]
import { spawn } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { emulatorEnv, importFile, isWindows, killTree, linkDir, repoRoot as root, spawnTool } from './helpers/platform.mjs'

const only = process.argv.find((arg) => arg.startsWith('--only='))?.slice(7).split(',')
const want = (name) => !only || only.includes(name)
const tmp = resolve(root, '.system_generated/tmp-p3security')
await mkdir(tmp, { recursive: true })
const env = emulatorEnv({ ...process.env, TMP: process.env.OE_EMULATOR_TMP ?? tmp, TEMP: process.env.OE_EMULATOR_TMP ?? tmp })

function node(script, extraEnv = {}) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [resolve(root, script)], { cwd: root, env: { ...env, ...extraEnv }, stdio: 'inherit' })
    child.on('error', () => done(1))
    child.on('exit', (code) => done(code ?? 1))
  })
}
async function waitHttp(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fetch(url).then(() => true, () => false)) return
    await new Promise((r) => setTimeout(r, 500))
  }
  throw new Error(`${url} did not start within ${timeoutMs} ms`)
}

const failures = []
if (process.argv.includes('--inside')) {
  if (process.env.GCLOUD_PROJECT !== 'demo-whiteboard-security' || !process.env.FIRESTORE_EMULATOR_HOST)
    throw new Error('Security probes require the local demo-whiteboard-security emulators')
  if (want('e2e')) {
    const server = spawn(process.execPath, [resolve(root, 'tests/security-dev-server.mjs')], {
      cwd: root,
      env,
      detached: !isWindows,
      stdio: ['ignore', 'inherit', 'inherit'],
    })
    try {
      await waitHttp('http://127.0.0.1:15174/', 120_000)
      if ((await node('tests/security-e2e.mjs')) !== 0) failures.push('security-e2e')
    } finally {
      killTree(server)
    }
  }
  if (want('audit') && (await node('tests/security-audit-repro.mjs')) !== 0) failures.push('security-audit-repro')
} else {
  if (want('local')) {
    const require = createRequire(resolve(root, 'apps/whiteboard/package.json'))
    const { createServer } = await importFile(require.resolve('vite'))
    process.env.VITE_FIREBASE_API_KEY = ''
    const server = await createServer({
      root: resolve(root, 'apps/whiteboard'),
      cacheDir: resolve(root, '.system_generated/security-probes/vite-cache-local'),
      server: { host: '127.0.0.1', port: 15173, strictPort: true, hmr: false },
      logLevel: 'error',
    })
    await server.listen()
    try {
      if ((await node('tests/security-local-repro.mjs')) !== 0) failures.push('security-local-repro')
    } finally {
      await server.close()
    }
  }
  if (want('e2e') || want('audit')) {
    // An isolated compiled Functions source: a developer's functions/.env.* can never apply.
    await mkdir(resolve(root, '.system_generated'), { recursive: true })
    const runtime = await mkdtemp(resolve(root, '.system_generated/security-probes-runtime-'))
    try {
      const functions = resolve(runtime, 'functions')
      await mkdir(functions)
      await cp(resolve(root, 'functions/lib'), resolve(functions, 'lib'), { recursive: true })
      await cp(resolve(root, 'functions/package.json'), resolve(functions, 'package.json'))
      await linkDir(resolve(root, 'functions/node_modules'), resolve(functions, 'node_modules'))
      await writeFile(
        resolve(functions, '.env.demo-whiteboard-security'),
        'FIRESTORE_FUNCTION_REGION=us-central1\nSYNC_ACCESS_FUNCTION_REGION=us-central1\nASSET_ENFORCE_APP_CHECK=false\n',
      )
      const config = JSON.parse(await readFile(resolve(root, 'security-e2e.firebase.json'), 'utf8'))
      config.functions.source = 'functions'
      // Pin the helper emulators too, so they never take the default ports of other suites.
      config.emulators.eventarc ??= { host: '127.0.0.1', port: 14600 }
      config.emulators.tasks ??= { host: '127.0.0.1', port: 14700 }
      for (const service of ['firestore', 'database', 'storage']) config[service].rules = resolve(root, config[service].rules)
      const configPath = resolve(runtime, 'firebase.json')
      await writeFile(configPath, JSON.stringify(config, null, 2))
      const args = ['emulators:exec', '--only', 'auth,firestore,database,storage,functions', '--project', 'demo-whiteboard-security',
        '--config', configPath, `node tests/run-security-probes.mjs --inside${only ? ` --only=${only.join(',')}` : ''}`]
      const code = await new Promise((done) => {
        const child = spawnTool('firebase', args, { cwd: root, env, stdio: 'inherit' })
        child.on('error', () => done(1))
        child.on('exit', (status) => done(status ?? 1))
      })
      if (code !== 0) failures.push('emulator probes (security-e2e / security-audit-repro)')
    } finally {
      await rm(runtime, { recursive: true, force: true })
    }
  }
}
if (failures.length) {
  console.error(`Security probes failed: ${failures.join(', ')}`)
  process.exitCode = 1
} else console.log('Security probes: every finding matched its expected verdict.')
