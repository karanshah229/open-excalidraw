// Runs the C1-C5 security-fix tests. Emulators only (demo-security-fixes, ports 9400-9499).
//   node tests/security-fixes/run.mjs            # MCP bridge + backend (rules/functions)
//   node tests/security-fixes/run.mjs --mcp      # MCP bridge only (no emulators)
//   node tests/security-fixes/run.mjs --backend  # backend only
// The backend suite imports functions/lib: run `pnpm --filter @agentic-whiteboard/functions build` first.
// firebase-tools needs Java 21+; set JAVA_HOME / PATH accordingly. On Windows a JDK whose
// NIO selector fails with "Unable to establish loopback connection" needs
// JAVA_TOOL_OPTIONS=-Djdk.net.unixdomain.tmpdir=<a short writable directory>.
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const only = process.argv.find((arg) => arg === '--mcp' || arg === '--backend')
const step = (label, command, args, options = {}) => {
  console.log(`\n=== ${label} ===`)
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', ...options })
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
    'C2-C5 rules and functions (emulators)',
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
