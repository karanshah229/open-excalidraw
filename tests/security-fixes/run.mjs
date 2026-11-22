// Runs the security-fix tests: C1 (MCP bridge), C2 (share policies/views), C3 (project
// management) and the check that the deleted v1 RTDB paths (C4 epochs, C5 lobby) stay closed.
// Emulators only (demo-security-fixes, ports 9400-9499).
//   node tests/security-fixes/run.mjs            # MCP bridge + backend (rules/functions)
//   node tests/security-fixes/run.mjs --mcp      # MCP bridge only (no emulators)
//   node tests/security-fixes/run.mjs --backend  # backend only
// The backend suite imports functions/lib: run `pnpm --filter @agentic-whiteboard/functions build` first.
// firebase-tools needs Java 21+ (tests/helpers/platform.mjs emulatorEnv picks it). The runner
// uses its own short TMP/TEMP (.system_generated/tmp-security-fixes); never JAVA_TOOL_OPTIONS.
import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { emulatorEnv } from '../helpers/platform.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const only = process.argv.find((arg) => arg === '--mcp' || arg === '--backend')
const tmp = fileURLToPath(new URL('../../.system_generated/tmp-security-fixes', import.meta.url))
mkdirSync(tmp, { recursive: true })
const env = emulatorEnv({ ...process.env, TMP: process.env.OE_EMULATOR_TMP ?? tmp, TEMP: process.env.OE_EMULATOR_TMP ?? tmp })
const step = (label, command, args, options = {}) => {
  console.log(`\n=== ${label} ===`)
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', env, ...options })
  if (result.status !== 0) {
    console.error(`${label} failed (exit ${result.status ?? result.signal})`)
    process.exit(result.status || 1)
  }
}

if (only !== '--backend')
  step('C1 MCP bridge', process.execPath, [
    'packages/mcp/node_modules/tsx/dist/cli.mjs',
    '--test',
    'tests/security-fixes/mcp-bridge.test.ts',
  ])
if (only !== '--mcp')
  step(
    'C2-C3 rules and functions, closed v1 RTDB paths (emulators)',
    'pnpm',
    [
      'exec',
      'firebase',
      'emulators:exec',
      '--only',
      'auth,firestore,database',
      '--project',
      'demo-security-fixes',
      '--config',
      'security-fixes.firebase.json',
      '"node --test tests/security-fixes/backend.test.mjs"',
    ],
    // A shell resolves pnpm(.cmd) and keeps the quoted script as one argument.
    { shell: true },
  )
