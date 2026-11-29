// Runs every pure unit test (no browser, no emulators) sequentially.
// Needs functions/lib (pnpm --filter @agentic-whiteboard/functions build) for the
// image-access-policy and node --test suites. Logs: .system_generated/unit/.
import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { repoRoot as root } from './helpers/platform.mjs'

const tsx = 'packages/mcp/node_modules/tsx/dist/cli.mjs'
const suites = [
  ['board-history-model', [tsx, 'tests/board-history-model.test.ts']],
  ['collab-load-simulation', [tsx, 'tests/collab-load-simulation.test.ts']],
  ['mcp-tools-suite', [tsx, 'tests/mcp-tools-suite.test.ts']],
  ['slides-model', [tsx, 'tests/slides-model.test.ts']],
  ['storage-scene-merge', [tsx, 'tests/storage-scene-merge.test.ts']],
  ['mcp-dispatch', [tsx, 'tests/editor/m2-mcp-dispatch.test.ts']],
  ['image-access-policy', ['tests/image-access-policy.test.mjs']],
  [
    'v2-client',
    [
      tsx,
      '--test',
      // A stuck test fails with its name instead of stalling the whole run.
      '--test-timeout=60000',
      'tests/v2-client/cloud-scene-store.test.ts',
      'tests/v2-client/merge.test.ts',
      'tests/v2-client/parity.test.ts',
      'tests/v2-client/v2-board-session.test.ts',
      'tests/v2-client/fast-create.test.ts',
      'tests/v2-client/object-cache.test.ts',
      'tests/v2-client/deltas.test.ts',
      'tests/v2-client/delta-saves.test.ts',
      'tests/v2-client/compaction-adopt.test.ts',
      'tests/v2-client/scene-readers.test.ts',
      'tests/v2-client/device-writes.test.ts',
    ],
  ],
  ['v2-wire', [tsx, '--test', '--test-timeout=60000', 'tests/v2-wire/scene-adapter.test.ts', 'tests/v2-wire/boundary.test.ts']],
]
const only = process.env.UNIT_TESTS?.split(',')
const output = resolve(root, '.system_generated/unit')
await mkdir(output, { recursive: true })
const results = []
for (const [name, args] of suites) {
  if (only && !only.includes(name)) continue
  const logPath = resolve(output, `${name}.log`)
  const log = createWriteStream(logPath)
  const start = Date.now()
  const exitCode = await new Promise((done) => {
    const child = spawn(process.execPath, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
    child.stdout.pipe(log, { end: false })
    child.stderr.pipe(log, { end: false })
    child.on('error', (error) => {
      log.write(`${error.message}\n`)
      done(1)
    })
    child.on('close', (code) => done(code ?? 1))
  })
  await new Promise((done) => log.end(done))
  const durationMs = Date.now() - start
  results.push({ name, exitCode, durationMs, logPath })
  console.log(`${exitCode === 0 ? 'PASS' : 'FAIL'} ${name} (${(durationMs / 1000).toFixed(1)} s)`)
}
await writeFile(resolve(output, 'results.json'), JSON.stringify({ results }, null, 2) + '\n')
const failures = results.filter((result) => result.exitCode !== 0)
console.log(`\n${results.length - failures.length}/${results.length} unit suites passed.`)
if (failures.length) {
  console.error('Failed: ' + failures.map((result) => result.name).join(', '))
  process.exitCode = 1
}
