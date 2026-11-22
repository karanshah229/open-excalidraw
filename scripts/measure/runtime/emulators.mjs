// Starts the Firebase emulators (auth, firestore, database, storage, functions) for
// the measurement run, using the CURRENT compiled functions in functions/lib.
//
// Like tests/run-regression-tests.mjs, functions are copied into a throwaway runtime
// directory so the emulator never writes into the repo. Windows-safe differences:
// pnpm/firebase run with a shell, node_modules is linked with a directory junction
// (no symlink privilege needed), and the tree is stopped with taskkill.
import fs from 'node:fs/promises'
import { createWriteStream } from 'node:fs'
import { resolve, dirname, delimiter } from 'node:path'
import { existsSync, readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { ROOT, WORK_DIR, EMULATOR_CONFIG, PROJECT_ID, src } from '../lib/paths.mjs'
import { spawnCmd, killTree, waitFor, fatal } from '../lib/proc.mjs'

/** Functions runtime parameters (same values the regression runner uses). */
const FUNCTIONS_ENV = {
  FIRESTORE_FUNCTION_REGION: 'us-central1',
  SYNC_ACCESS_FUNCTION_REGION: 'us-central1',
  ASSET_ENFORCE_APP_CHECK: 'false',
}
/**
 * Parameters of the deleted v1 backend. Written only when the measured tree still declares
 * them (`--ref aa5fa0b` and other pre-Phase-3 commits), so old commits stay measurable.
 */
const LEGACY_FUNCTIONS_ENV = {
  RTDB_FUNCTION_REGION: 'us-central1',
  SCENE_TOMBSTONE_COMPACTION_ENABLED: 'false',
  SCENE_COMPACTION_TEST_HOLD_MS: '0',
}

async function functionsEnv(libDir) {
  const env = { ...FUNCTIONS_ENV }
  const sources = []
  for (const entry of await fs.readdir(libDir, { recursive: true }))
    if (String(entry).endsWith('.js')) sources.push(await fs.readFile(resolve(libDir, String(entry)), 'utf8'))
  const text = sources.join('\n')
  for (const [key, value] of Object.entries(LEGACY_FUNCTIONS_ENV)) if (text.includes(key)) env[key] = value
  return env
}

/** Major version of a java executable (`java -version` prints to stderr), or 0. */
function javaVersionOf(javaExe) {
  const result = spawnSync(javaExe, ['-version'], { encoding: 'utf8' })
  return Number(((result.stderr || '') + (result.stdout || '')).match(/version "(\d+)/)?.[1] || 0)
}

/**
 * firebase-tools 15 refuses Java < 21. Use MEASURE_JAVA_HOME, else the java on PATH if new
 * enough, else the first Java 21+ found in common install folders (e.g. a JRE bundled with
 * another app). Only the emulator child's PATH/JAVA_HOME are changed, never the system.
 */
export function findJava21() {
  const exe = process.platform === 'win32' ? 'java.exe' : 'java'
  const candidates = []
  if (process.env.MEASURE_JAVA_HOME) candidates.push(resolve(process.env.MEASURE_JAVA_HOME, 'bin', exe))
  candidates.push('java')
  if (process.platform === 'win32') {
    // Android Studio's bundled JBR is the documented choice on this machine (docs/rework/security-fixes.md).
    candidates.push(resolve('C:/Program Files/Android/Android Studio/jbr/bin', exe))
    for (const base of [
      'C:/Program Files/Java',
      'C:/Program Files/Eclipse Adoptium',
      'C:/Program Files/Microsoft',
      'C:/Program Files/Zulu',
    ]) {
      if (!existsSync(base)) continue
      for (const dir of readdirSync(base)) candidates.push(resolve(base, dir, 'bin', exe))
    }
    candidates.push(resolve('C:/Program Files/DBeaver/jre/bin', exe))
  }
  for (const candidate of candidates) {
    if (candidate !== 'java' && !existsSync(candidate)) continue
    const major = javaVersionOf(candidate)
    if (major >= 21) return { exe: candidate, major, home: candidate === 'java' ? null : dirname(dirname(candidate)) }
  }
  throw new Error('Java 21+ is required by firebase-tools 15. Set MEASURE_JAVA_HOME to a JDK/JRE 21+ folder.')
}

export async function readEmulatorConfig() {
  return JSON.parse(await fs.readFile(EMULATOR_CONFIG, 'utf8'))
}

/** host:port URL for one emulator from measure.firebase.json. */
export const emulatorUrl = (config, name) => `http://${config.emulators[name].host}:${config.emulators[name].port}`

async function prepareRuntime(config) {
  const runtime = resolve(WORK_DIR, 'emulator-runtime')
  await fs.rm(runtime, { recursive: true, force: true })
  const functionsDir = resolve(runtime, 'functions')
  await fs.mkdir(functionsDir, { recursive: true })
  await fs.cp(src('functions/lib'), resolve(functionsDir, 'lib'), { recursive: true })
  await fs.cp(src('functions/package.json'), resolve(functionsDir, 'package.json'))
  await fs.symlink(
    resolve(ROOT, 'functions/node_modules'),
    resolve(functionsDir, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir',
  )
  await fs.writeFile(
    resolve(functionsDir, `.env.${PROJECT_ID}`),
    Object.entries(await functionsEnv(resolve(functionsDir, 'lib')))
      .map(([k, v]) => `${k}=${v}`)
      .join('\n') + '\n',
  )
  const runtimeConfig = structuredClone(config)
  runtimeConfig.functions.source = 'functions'
  for (const service of ['firestore', 'database', 'storage']) runtimeConfig[service].rules = src(config[service].rules)
  const configPath = resolve(runtime, 'firebase.json')
  await fs.writeFile(configPath, JSON.stringify(runtimeConfig, null, 2))
  return { runtime, configPath }
}

/** Start emulators; resolves once all are ready. Returns { config, stop }. */
export async function startEmulators({ log = console.log } = {}) {
  const config = await readEmulatorConfig()
  const { runtime, configPath } = await prepareRuntime(config)
  const logPath = resolve(WORK_DIR, 'emulators.log')
  const logStream = createWriteStream(logPath)
  const java = findJava21()
  const env = { ...process.env, FORCE_COLOR: '0' }
  // Own TEMP folder on the repo drive, for two reasons:
  // - Newer JDKs on Windows open NIO selectors over AF_UNIX sockets created in TEMP; under
  //   C:\Users\...\AppData\Local\Temp that fails ("Unable to establish loopback connection")
  //   and kills the Firestore emulator.
  // - The Storage emulator keeps upload blobs in <TEMP>/firebase/storage and wipes that
  //   folder on start/stop, so emulators of other agents sharing TEMP break our uploads.
  // Do not use JAVA_TOOL_OPTIONS for this: Java echoes it on stderr, which firebase-tools
  // reports as a Storage rules-runtime error (uploads then fail with HTTP 500).
  delete env.JAVA_TOOL_OPTIONS
  const tmp = resolve(ROOT, '.system_generated/tmp-measure') // one TEMP per agent (orchestrator convention)
  await fs.rm(tmp, { recursive: true, force: true })
  await fs.mkdir(tmp, { recursive: true })
  Object.assign(env, { TEMP: tmp, TMP: tmp, TMPDIR: tmp })
  if (java.home) {
    env.JAVA_HOME = java.home
    env.PATH = resolve(java.home, 'bin') + delimiter + (process.env.PATH || process.env.Path || '')
    delete env.Path
  }
  log(`[emulators] starting with Java ${java.major} (${java.exe}); log: ${logPath}`)
  // Run from the runtime folder so emulator debug logs land there, not in the repo root.
  const firebaseBin = resolve(ROOT, 'node_modules/.bin', process.platform === 'win32' ? 'firebase.cmd' : 'firebase')
  const child = spawnCmd(
    firebaseBin,
    [
      'emulators:start',
      '--only',
      'auth,firestore,database,storage,functions',
      '--project',
      PROJECT_ID,
      '--config',
      configPath,
    ],
    { cwd: runtime, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' },
  )
  let output = ''
  const onData = (d) => {
    output += d
    logStream.write(d)
  }
  child.stdout.on('data', onData)
  child.stderr.on('data', onData)
  const stop = async () => {
    killTree(child)
    logStream.end()
    await new Promise((r) => setTimeout(r, 1500))
    await fs.rm(runtime, { recursive: true, force: true }).catch(() => {})
  }
  try {
    await waitFor(
      () => {
        if (child.exitCode !== null) throw fatal(`emulators exited early:\n${output.slice(-3000)}`)
        return /All emulators ready/.test(output)
      },
      { timeout: 180_000, interval: 500, label: 'emulators to be ready' },
    )
    if (/Failed to load function definition|Error: /.test(output) && !/Loaded functions definitions/.test(output))
      throw new Error(`functions failed to load:\n${output.slice(-3000)}`)
    await installDatabaseRules(config)
    log('[emulators] ready')
    return { config, stop, logPath }
  } catch (error) {
    await stop()
    throw error
  }
}

/**
 * The app talks to the RTDB namespace `demo-measure`; the emulator applies config
 * rules only to its default namespace, so install the repository rules explicitly.
 */
async function installDatabaseRules(config) {
  const rules = await fs.readFile(src(config.database.rules), 'utf8')
  const response = await fetch(`${emulatorUrl(config, 'database')}/.settings/rules.json?ns=${PROJECT_ID}`, {
    method: 'PUT',
    headers: { Authorization: 'Bearer owner' },
    body: rules,
  })
  if (!response.ok) throw new Error(`Could not install RTDB rules: ${response.status} ${await response.text()}`)
}
