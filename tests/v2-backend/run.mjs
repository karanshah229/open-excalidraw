/**
 * v2 backend test runner (Windows-safe). Never touches functions/lib or the repository rules.
 *
 *   node tests/v2-backend/run.mjs            # build, assemble rules, run all phases
 *   node tests/v2-backend/run.mjs --skip-e2e # skip the functions-emulator trigger phase
 *   node tests/v2-backend/run.mjs --only=revocation --skip-e2e  # phase A files whose name matches
 *   node tests/v2-backend/run.mjs --only=migration,verify --skip-e2e  # several, comma-separated
 *
 * 1. Builds functions/src into a temp dir (tsc --outDir), links functions/node_modules into it
 *    and adds a tiny entry that exports every function (lib/index.js: the v2 board-core functions plus
 *    the sharing callables and the policy/metadata triggers that keep storageAccess/* current).
 * 2. Copies the REAL repository rules into the temp dir.
 * 3. Phase A: firestore, database, storage emulators (ports 9500–9599, project demo-v2-backend);
 *    runs tests/v2-backend/*.test.mjs sequentially (they share emulator state).
 * 4. Phase B: same plus auth and the functions emulator; runs trigger.e2e.mjs against the deployed
 *    triggers and callables.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, readdir, rm, rmdir, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { copyRepositoryRules, emulatorTmpDir } from './rules-files.mjs'

/** The default sort order (UTF-16 code units), written out. */
const byCodeUnit = (a, b) => Number(a > b) - Number(a < b)

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const here = fileURLToPath(new URL('.', import.meta.url))
const isWindows = process.platform === 'win32'
const PROJECT = 'demo-v2-backend'
const args = new Set(process.argv.slice(2))

function run(command, commandArgs, options = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(command, commandArgs, { cwd: options.cwd ?? repoRoot, stdio: 'inherit', shell: isWindows, ...options })
    child.on('exit', (code) => resolvePromise(code ?? 1))
  })
}
const quote = (value) => (isWindows ? `"${value}"` : `'${value}'`)
/** One argument of `run`: quoted only on Windows, where it passes through a shell. */
const arg = (value) => (isWindows ? quote(value) : value)

// Short runner-own TMP/TEMP (Windows AF_UNIX limit; Storage emulator blobs live under TMP).
const emulatorTmp = await emulatorTmpDir('v2-backend')
const work = await mkdtemp(join(isWindows ? emulatorTmp : tmpdir(), 'oe-v2-backend-'))
const functionsDir = join(work, 'functions')
const libDir = join(functionsDir, 'lib')
console.log(`[v2] work dir ${work}`)

// 1. Build.
const buildCode = await run('pnpm', ['--filter', '@agentic-whiteboard/functions', 'build', '--outDir', arg(libDir)])
const v2Entries = existsSync(join(libDir, 'v2')) ? await readdir(join(libDir, 'v2')) : []
if (!v2Entries.includes('index.js')) {
  console.error('[v2] build produced no lib/v2/index.js')
  process.exit(1)
}
if (buildCode !== 0)
  console.warn('[v2] tsc reported errors (possibly in files other agents are editing); continuing with emitted output')
await symlink(join(repoRoot, 'functions', 'node_modules'), join(functionsDir, 'node_modules'), 'junction')
await writeFile(
  join(functionsDir, 'package.json'),
  JSON.stringify({ name: 'v2-backend-test-runtime', private: true, type: 'module', main: 'v2-entry.js', engines: { node: '22' } }, null, 2),
)
await writeFile(
  join(functionsDir, 'v2-entry.js'),
  // lib/index.js initializes the Admin app itself.
  "export * from './lib/index.js'\n",
)
await writeFile(
  join(functionsDir, `.env.${PROJECT}`),
  'FIRESTORE_FUNCTION_REGION=us-central1\nSYNC_ACCESS_FUNCTION_REGION=us-central1\nASSET_ENFORCE_APP_CHECK=false\n',
)

// 2. Rules + config.
await copyRepositoryRules(join(work, 'rules'))
// V2_BACKEND_FIREBASE_CONFIG: another emulator config (e.g. a different port block) with the same layout.
await copyFile(
  process.env.V2_BACKEND_FIREBASE_CONFIG ?? join(repoRoot, 'v2-backend.firebase.json'),
  join(work, 'v2-backend.firebase.json'),
)
const config = join(work, 'v2-backend.firebase.json')

const env = { ...process.env, V2_BUILD_DIR: libDir, GCLOUD_PROJECT: PROJECT }
if (isWindows) {
  env.TMP = emulatorTmp
  env.TEMP = emulatorTmp
}
// firebase-tools 15 needs Java 21+. Prefer V2_JAVA_HOME, else Android Studio's bundled JBR when
// present (this machine's default Java 17 is rejected). The unixdomain tmpdir works around a
// Windows NIO "Unable to establish loopback connection" failure in the Firestore emulator.
const javaHome =
  process.env.V2_JAVA_HOME ??
  (isWindows && existsSync('C:/Program Files/Android/Android Studio/jbr/bin/java.exe')
    ? 'C:/Program Files/Android/Android Studio/jbr'
    : null)
if (javaHome) {
  env.JAVA_HOME = javaHome
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH'
  env[pathKey] = `${join(javaHome, 'bin')}${isWindows ? ';' : ':'}${env[pathKey] ?? ''}`
}
// JAVA_TOOL_OPTIONS is NOT set (Java echoes it on stderr and firebase-tools then treats the Storage
// rules runtime as failed); the short TMP above is enough. V2_JAVA_SOCKET_DIR keeps the old opt-in.
if (isWindows && process.env.V2_JAVA_SOCKET_DIR) {
  await mkdir(process.env.V2_JAVA_SOCKET_DIR, { recursive: true })
  env.JAVA_TOOL_OPTIONS = `-Djdk.net.unixdomain.tmpdir=${process.env.V2_JAVA_SOCKET_DIR}`
} else delete env.JAVA_TOOL_OPTIONS
const firebase = (only, script) =>
  run(arg(join(repoRoot, 'node_modules', '.bin', 'firebase')), ['emulators:exec', '--config', arg(config), '--project', PROJECT, '--only', only, arg(script)], { env, cwd: work })

const onlyFiles = process.argv.find((arg) => arg.startsWith('--only='))?.slice('--only='.length)
const testFiles = (await readdir(here))
  .filter((name) => name.endsWith('.test.mjs') && (!onlyFiles || onlyFiles.split(',').some((part) => name.includes(part))))
  .sort(byCodeUnit)
const nodeTest = `node --test --test-concurrency=1 --test-force-exit ${testFiles.map((name) => quote(join(here, name))).join(' ')}`
let failed = false
console.log('[v2] phase A: rules, checkpoint, cleanup, migration, notes, format')
if ((await firebase('auth,firestore,database,storage', nodeTest)) !== 0) failed = true
if (!args.has('--skip-e2e')) {
  console.log('[v2] phase B: deployed triggers and callables on the functions emulator')
  if ((await firebase('auth,firestore,database,storage,functions', `node ${quote(join(here, 'trigger.e2e.mjs'))}`)) !== 0)
    failed = true
}
if (!args.has('--keep')) {
  // Remove the junction itself first so a recursive delete can never reach functions/node_modules.
  const link = join(functionsDir, 'node_modules')
  if ((await lstat(link).catch(() => null))?.isSymbolicLink()) await unlink(link).catch(() => rmdir(link))
  if (!existsSync(join(link, 'firebase-admin'))) await rm(work, { recursive: true, force: true }).catch(() => {})
}
console.log(failed ? '[v2] FAILED' : '[v2] all phases passed')
process.exit(failed ? 1 : 0)
