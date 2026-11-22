// Runs the v2 client emulator suites against v2-client.firebase.json (ports 9600–9699, demo-v2-client).
// Rules: the real repository rules (legacy + v2), copied to .system_generated/v2-client/rules/.
//   node tests/v2-client/run-emulator-tests.mjs [emulator-sync|emulator-room]
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))
const rulesDir = join(root, '.system_generated', 'v2-client', 'rules')
const suites = ['emulator-sync', 'emulator-room'].filter(
  (name) => !process.argv[2] || process.argv[2].split(',').includes(name),
)

const { copyRepositoryRules, emulatorTmpDir } = await import(
  pathToFileURL(join(root, 'tests', 'v2-backend', 'rules-files.mjs')).href
)
await copyRepositoryRules(rulesDir)
const rulesSource = 'repository rules (firestore.rules, storage.rules, database.rules.json)'
console.log(`[v2-client] rules: ${rulesSource}`)

const env = { ...process.env, V2_CLIENT_RULES: rulesSource }
// firebase-tools 15 needs Java 21+; use Android Studio's JBR when present (see docs/rework/security-fixes.md).
const jbr = 'C:/Program Files/Android/Android Studio/jbr'
if (process.platform === 'win32' && existsSync(jbr)) {
  env.JAVA_HOME = jbr
  env.PATH = `${jbr}/bin;${env.PATH ?? env.Path ?? ''}`
  delete env.Path
  // A short, runner-own TMP/TEMP avoids the Windows AF_UNIX path limit in the Java emulators and
  // keeps Storage emulator blobs apart from other emulators. Do not set JAVA_TOOL_OPTIONS: Java
  // echoes it on stderr and firebase-tools then treats the Storage rules runtime as failed.
  const tmp = await emulatorTmpDir('v2-client')
  env.TMP = tmp
  env.TEMP = tmp
  delete env.JAVA_TOOL_OPTIONS
}

const files = suites.map((name) => `tests/v2-client/${name}.test.mjs`).join(' ')
const inner = `node packages/mcp/node_modules/tsx/dist/cli.mjs --test --test-force-exit --test-concurrency=1 ${files}`
const args = [
  'exec',
  'firebase',
  'emulators:exec',
  '--only',
  'auth,firestore,database,storage',
  '--project',
  'demo-v2-client',
  '--config',
  'v2-client.firebase.json',
  JSON.stringify(inner),
]
const child = spawn('pnpm', args, { cwd: root, env, stdio: 'inherit', shell: true })
child.on('close', (code) => {
  console.log(`[v2-client] rules used: ${rulesSource}`)
  process.exit(code ?? 1)
})
