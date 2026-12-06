#!/usr/bin/env node
/**
 * One command for the real-Firebase core suites (dev project only). No LLM involved: it starts
 * what is needed, runs the suites, prints a summary, removes the test data and exits non-zero if
 * anything failed.
 *
 *   pnpm test:dev                       # browser E2E + security matrix + server checks (~10-12 min, parallel)
 *   pnpm test:dev -- --suites=e2e       # a subset: e2e, security, server
 *   pnpm test:dev -- --with-metrics     # + runtime metrics (docs/rework/metrics/dev-<date>.*, ~25 min, after the others)
 *   pnpm test:dev -- --with-stress      # + a short stress pass (sizes 1k/5k, 2 and 5 editors for 30 s)
 *   pnpm test:dev -- --serial           # one suite at a time (slower, less CPU contention)
 *   pnpm test:dev -- --keep-data        # keep the coretest- users and boards for inspection
 *
 * Needs: gcloud Application Default Credentials for the dev project
 * (`gcloud auth application-default login`), the operator's account with
 * roles/iam.serviceAccountTokenCreator on firebase-adminsdk-fbsvc@open-excalidraw-dev-2 (test users
 * sign in with custom tokens), Chrome, and functions/lib built. The Vite dev server on
 * http://localhost:5173 (dev mode, wired to dev) is reused when running, otherwise started and
 * stopped by this script. Logs and JSON results: .system_generated/v2-dev-runs/<timestamp>/.
 *
 * Cleanup deletes EVERY `coretest-` user and their data (tests/v2-dev/dev-env.mjs cleanup), so do
 * not run two copies at once.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createWriteStream, mkdirSync, openSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { taskkillExe } from '../helpers/platform.mjs'
import { assertDevProject, base, cleanupDevTestData, createTestUser, devAdmin, devWebConfig, repoRoot } from './dev-env.mjs'

const args = process.argv.slice(2)
const flag = (name) => args.includes(`--${name}`)
const value = (name) => args.find((arg) => arg.startsWith(`--${name}=`))?.split('=')[1]
const suitesWanted = (value('suites') ?? 'e2e,security,server').split(',').filter(Boolean)
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
const runDir = join(repoRoot, '.system_generated', 'v2-dev-runs', stamp)
mkdirSync(runDir, { recursive: true })

const SUITES = {
  e2e: {
    label: 'Browser E2E (20 scenarios)',
    command: ['node', 'tests/v2-wire/run-e2e.mjs', '--dev'],
    summary: /(\d+)\/(\d+) scenarios passed/,
  },
  security: {
    label: 'Security matrix (rules + callables)',
    command: ['node', 'tests/v2-dev/security-dev.mjs'],
    summary: /== security-dev: (\d+)\/(\d+) as expected/,
  },
  server: {
    label: 'Server (functions, triggers, migration)',
    command: ['node', 'tests/v2-dev/server-dev.mjs'],
    summary: /== server-dev: (\d+)\/(\d+) as expected/,
  },
  metrics: {
    label: 'Runtime metrics',
    command: ['node', 'scripts/measure/run.mjs', '--target', 'dev', '--only', 'runtime', '--label', 'dev'],
    summary: null,
  },
  stress: {
    label: 'Stress (short)',
    command: ['node', 'tests/v2-dev/core-stress.mjs', '--only=preflight,size,concurrency,versions,live', '--sizes=1000,5000', '--conc=2,5', '--conc-secs=30'],
    summary: null,
  },
}

const log = (line) => console.log(`[test:dev ${new Date().toISOString().slice(11, 19)}] ${line}`)
const minutes = (ms) => `${(ms / 60000).toFixed(1)} min`

async function reachable(url) {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(3000) })).ok
  } catch {
    return false
  }
}

async function preflight() {
  assertDevProject()
  log(`project ${devWebConfig().projectId}; results in ${runDir}`)
  // ADC + custom-token sign-in (the Token Creator role) in one probe.
  const user = await createTestUser('preflight')
  try {
    const response = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${devWebConfig().apiKey}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: await user.token(), returnSecureToken: true }),
      },
    )
    if (!response.ok) throw new Error(`custom-token sign-in failed (${response.status})`)
  } catch (error) {
    throw new Error(
      `${error.message}. Test users sign in with custom tokens: your gcloud account needs ` +
        'roles/iam.serviceAccountTokenCreator on firebase-adminsdk-fbsvc@open-excalidraw-dev-2.iam.gserviceaccount.com',
      { cause: error },
    )
  } finally {
    await devAdmin().auth.deleteUser(user.uid).catch(() => {})
  }
  log('credentials and test sign-in OK')
}

let devServer = null
async function ensureDevServer() {
  if (await reachable(base)) return log(`reusing the dev server at ${base}`)
  if (base !== 'http://localhost:5173') throw new Error(`${base} is not reachable`)
  log('starting the Vite dev server on :5173 (dev mode)')
  devServer = spawn('pnpm', ['dev:whiteboard', '--', '--port', '5173', '--strictPort'], {
    cwd: repoRoot,
    shell: process.platform === 'win32',
    stdio: ['ignore', openSync(join(runDir, 'vite.log'), 'a'), openSync(join(runDir, 'vite.log'), 'a')],
  })
  const started = Date.now()
  while (!(await reachable(base))) {
    if (Date.now() - started > 120_000) throw new Error('the dev server did not start within 2 minutes (see vite.log)')
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  log('dev server ready')
}

function stopDevServer() {
  if (!devServer) return
  // Synchronous: the runner exits right after, which would abandon an async taskkill.
  if (process.platform === 'win32') spawnSync(taskkillExe, ['/pid', String(devServer.pid), '/t', '/f'], { stdio: 'ignore' })
  else devServer.kill('SIGTERM')
}

function runSuite(name) {
  const suite = SUITES[name]
  const file = join(runDir, `${name}.log`)
  const out = createWriteStream(file)
  const started = Date.now()
  log(`start  ${suite.label}`)
  return new Promise((resolve) => {
    const [command, ...rest] = suite.command
    const child = spawn(command, rest, {
      cwd: repoRoot,
      env: { ...process.env, V2_DEV_RESULTS: runDir, V2_DEV_BASE: base },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let text = ''
    const collect = (chunk) => {
      out.write(chunk)
      text += chunk.toString()
      if (text.length > 2_000_000) text = text.slice(-1_000_000)
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    child.on('exit', (code) => {
      out.end()
      const match = suite.summary ? text.match(suite.summary) : null
      // The stress suite measures and always exits 0: fail it on lost or resurrected elements.
      const broken = name === 'stress' && /"(lostCount|resurrectedCount)":[1-9]/.test(text)
      const result = {
        name,
        label: suite.label,
        ok: code === 0 && !broken,
        exitCode: code,
        detail: match
          ? `${match[1]}/${match[2]}`
          : broken
            ? 'lost or resurrected elements'
            : name === 'stress'
              ? '0 lost, 0 resurrected'
              : code === 0
                ? 'done'
                : 'failed',
        failures: text
          .split('\n')
          .filter((line) => /^FAIL |UNEXPECTED-|^ {3}(OTHER|FAIL)/.test(line))
          .slice(0, 15),
        ms: Date.now() - started,
        log: file,
      }
      log(`${result.ok ? 'PASS ' : 'FAIL '} ${suite.label}: ${result.detail} in ${minutes(result.ms)}`)
      resolve(result)
    })
  })
}

const results = []
let exitCode = 1
try {
  for (const name of [...suitesWanted, ...(flag('with-metrics') ? ['metrics'] : []), ...(flag('with-stress') ? ['stress'] : [])])
    if (!SUITES[name]) throw new Error(`unknown suite ${name} (known: ${Object.keys(SUITES).join(', ')})`)
  await preflight()
  await ensureDevServer()
  const main = suitesWanted.filter((name) => SUITES[name])
  if (flag('serial')) for (const name of main) results.push(await runSuite(name))
  else results.push(...(await Promise.all(main.map(runSuite))))
  // Timing-sensitive or heavy suites run alone, after the others.
  if (flag('with-metrics')) results.push(await runSuite('metrics'))
  if (flag('with-stress')) results.push(await runSuite('stress'))
  exitCode = results.every((result) => result.ok) ? 0 : 1
} catch (error) {
  log(`ERROR ${error.message}`)
} finally {
  stopDevServer()
  if (!flag('keep-data')) {
    try {
      const removed = await cleanupDevTestData({ log: () => {} })
      log(`cleanup: removed ${removed.users} test users, ${removed.boards} boards, ${removed.projects} projects`)
    } catch (error) {
      log(`cleanup failed: ${error.message} (run: node tests/v2-dev/dev-env.mjs cleanup)`)
    }
  }
}

const table = [
  '| Suite | Result | Detail | Time |',
  '|---|---|---|---|',
  ...results.map((r) => `| ${r.label} | ${r.ok ? 'PASS' : 'FAIL'} | ${r.detail} | ${minutes(r.ms)} |`),
].join('\n')
const failures = results.flatMap((r) => (r.failures.length ? [`\n${r.label}:`, ...r.failures.map((line) => `  ${line.trim()}`)] : []))
writeFileSync(join(runDir, 'summary.md'), `# test:dev ${stamp}\n\n${table}\n${failures.length ? `\n## Failures\n${failures.join('\n')}\n` : ''}`)
writeFileSync(join(runDir, 'summary.json'), JSON.stringify({ stamp, results }, null, 2))
console.log(`\n${table}`)
if (failures.length) console.log(failures.join('\n'))
console.log(`\nLogs: ${runDir}`)
process.exit(exitCode)
