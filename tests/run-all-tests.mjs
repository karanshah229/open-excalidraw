import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { linkDir, printLogTail, spawnTool } from './helpers/platform.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const output = resolve(root, '.system_generated/all-tests')
await mkdir(output, { recursive: true })
const results = []
const imageCloud = process.argv.includes('--image-cloud')
// The --image-cloud re-entry inherits E2E_TEST_STAGES; the outer run already
// selected `images-cloud`, so run every cloud sub-stage there.
const selectedStages = imageCloud ? undefined : process.env.E2E_TEST_STAGES?.split(',')

async function run(name, command, args, env = process.env) {
  if (selectedStages && !selectedStages.includes(name)) return true
  const start = Date.now()
  const logPath = resolve(output, `${name}.log`)
  const log = createWriteStream(logPath)
  console.log(`START ${name} (log: ${logPath})`)
  const exitCode = await new Promise((done) => {
    const options = { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] }
    const child = command === process.execPath ? spawn(command, args, options) : spawnTool(command, args, options)
    child.stdout.pipe(log, { end: false })
    child.stderr.pipe(log, { end: false })
    child.on('error', (error) => {
      log.write(`${error.message}\n`)
      done(1)
    })
    child.on('close', (code) => done(code ?? 1))
  })
  await new Promise((done) => log.end(done))
  results.push({ name, exitCode, durationMs: Date.now() - start, logPath })
  await writeFile(
    resolve(output, imageCloud ? 'cloud-results.json' : 'results.json'),
    JSON.stringify({ startedBy: 'npm test', results }, null, 2) + '\n',
  )
  console.log(`${exitCode === 0 ? 'PASS' : 'FAIL'} ${name}`)
  if (exitCode !== 0) await printLogTail(logPath)
  return exitCode === 0
}

if (imageCloud) {
  if (process.env.GCLOUD_PROJECT !== 'demo-image-persistence' || !process.env.FIRESTORE_EMULATOR_HOST)
    throw new Error('Cloud image tests require local demo-image-persistence emulators.')
  await run('images-cloud-persistence', process.execPath, ['tests/image-persistence.test.mjs', '--cloud'])
  await run('images-cloud-formats', process.execPath, ['tests/image-formats.test.mjs', '--cloud'])
  await run('presentation-access', process.execPath, ['tests/presentation-access.test.mjs'])
  await run('slide-notes-access', process.execPath, ['tests/slide-notes-access.test.mjs'])
  await run('deleted-project-sync', process.execPath, ['tests/deleted-project-sync.test.mjs'])
} else {
  console.log(
    'Running automated local/emulator tests. Live-account checks and historical security exploit probes are separate.',
  )
  // The production build needs Firebase's Vite settings, while browser tests
  // deliberately assert Firebase-free bundles. Scope development settings to
  // the build child instead of leaking them into every later test process.
  const buildEnv = { ...process.env }
  // The file is git-ignored: fresh clones and CI build without it.
  const developmentEnv = await readFile(resolve(root, 'apps/whiteboard/.env.development'), 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return ''
    throw error
  })
  for (const line of developmentEnv.split(/\r?\n/)) {
    const match = line.match(/^\s*(VITE_FIREBASE_[A-Z0-9_]+)\s*=\s*(.*)\s*$/)
    if (!match) continue
    const value = match[2].replace(/^(['"])(.*)\1$/, '$2')
    if (!buildEnv[match[1]]) buildEnv[match[1]] = value
  }
  // Without .env.development (fresh clone, CI) the production build refuses to
  // start. Inert demo values satisfy it; they reach only the build child.
  for (const [name, value] of Object.entries({
    VITE_FIREBASE_API_KEY: 'ci-placeholder',
    VITE_FIREBASE_AUTH_DOMAIN: 'demo-ci.firebaseapp.com',
    VITE_FIREBASE_PROJECT_ID: 'demo-ci',
    VITE_FIREBASE_APP_ID: 'ci-placeholder',
  }))
    if (!buildEnv[name]) buildEnv[name] = value
  if (!(await run('build', 'pnpm', ['build'], buildEnv))) process.exit(1)
  await run('typecheck', 'pnpm', ['check'])
  await run('lint', 'pnpm', ['lint'])
  // Every pure unit suite, including the v2 board-core suites (tests/run-unit-tests.mjs).
  await run('unit', process.execPath, ['tests/run-unit-tests.mjs'])
  await run('history-local', process.execPath, ['tests/board-history-local.test.mjs'])
  await run('slides-browser', process.execPath, ['tests/run-slides-tests.mjs'])
  // This fixture asserts a Firebase-free local production build. Build it in
  // e2e mode here instead of reusing the configured production bundle above.
  await run('slides-production', 'pnpm', ['test:slides:prod'])
  // Fonts: dev server (e2e mode, Vite 5199) and a Firebase-free production bundle built into a temp dir.
  await run('fonts', process.execPath, ['tests/fonts.test.mjs'])

  // Firebase's .env.local overrides demo parameters. Use an isolated compiled
  // Functions source so a developer's live settings cannot change test policy.
  const runtime = await mkdtemp(resolve(output, 'runtime-'))
  try {
    const functions = resolve(runtime, 'functions')
    await mkdir(functions)
    await cp(resolve(root, 'functions/lib'), resolve(functions, 'lib'), { recursive: true })
    await cp(resolve(root, 'functions/package.json'), resolve(functions, 'package.json'))
    await linkDir(resolve(root, 'functions/node_modules'), resolve(functions, 'node_modules'))
    for (const project of ['demo-projects', 'demo-image-persistence']) {
      await writeFile(
        resolve(functions, `.env.${project}`),
        'FIRESTORE_FUNCTION_REGION=us-central1\nSYNC_ACCESS_FUNCTION_REGION=us-central1\nASSET_ENFORCE_APP_CHECK=false\n',
      )
    }
    async function config(source, destination) {
      const value = JSON.parse(await readFile(resolve(root, source), 'utf8'))
      value.functions.source = 'functions'
      value.emulators.firestore.websocketPort = source.startsWith('projects') ? 29500 : 19500
      for (const service of ['firestore', 'database', 'storage'])
        value[service].rules = resolve(root, value[service].rules)
      const path = resolve(runtime, destination)
      await writeFile(path, JSON.stringify(value, null, 2))
      return path
    }
    const projectsConfig = await config('projects.firebase.json', 'projects.firebase.json')
    await run('projects-e2e', process.execPath, ['tests/run-projects-e2e.mjs', `--config=${projectsConfig}`])
    await run('images-local-persistence', process.execPath, ['tests/image-persistence.test.mjs'])
    await run('images-local-formats', process.execPath, ['tests/image-formats.test.mjs'])
    await run('images-production-bundle-formats', process.execPath, [
      'tests/image-formats.test.mjs',
      '--production-bundle',
    ])
    const imagesConfig = await config('image-persistence.firebase.json', 'images.firebase.json')
    await run('images-cloud', 'firebase', [
      'emulators:exec',
      '--only',
      'auth,firestore,storage,database,functions',
      '--project',
      'demo-image-persistence',
      '--config',
      imagesConfig,
      'node tests/run-all-tests.mjs --image-cloud',
    ])
  } finally {
    await rm(runtime, { recursive: true, force: true })
  }
  await run('older-browser-regression', process.execPath, ['tests/run-regression-tests.mjs'])
  // v2 board core: backend (rules, trigger, migration; ports 9500-9599), the security-fix
  // suites (9400-9499), the editor E2E (9900-9999 + Vite 5190), the editor smoke test
  // (9700-9799 + Vite 9780) and the security probes (14400-19199 + Vite 15173/15174).
  await run('v2-backend', process.execPath, ['tests/v2-backend/run.mjs'])
  await run('v2-client-emulators', process.execPath, ['tests/v2-client/run-emulator-tests.mjs'])
  await run('security-fixes', process.execPath, ['tests/security-fixes/run.mjs'])
  await run('v2-wire-e2e', process.execPath, ['tests/v2-wire/run-e2e.mjs'])
  await run('editor-smoke', process.execPath, ['tests/editor/run-smoke.mjs'])
  await run('security-probes', process.execPath, ['tests/run-security-probes.mjs'])
}
const failures = results.filter((result) => result.exitCode !== 0)
console.log(`\n${results.length - failures.length}/${results.length} test stages passed.`)
if (failures.length) {
  console.error('Failed stages: ' + failures.map((result) => result.name).join(', '))
  process.exitCode = 1
}
