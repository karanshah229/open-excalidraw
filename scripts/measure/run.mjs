#!/usr/bin/env node
// Measurement harness: static metrics (A), runtime scenarios on Firebase emulators (B)
// and round-trip correctness (C). Writes docs/rework/metrics/<label>-<YYYY-MM-DD>.json
// plus a markdown summary next to it. See docs/rework/baseline-metrics.md.
//
// Usage: node scripts/measure/run.mjs [options]
//   --label <name>        output label (default: baseline)
//   --only static|runtime run one category (default: both)
//   --scenarios a,b       runtime scenario ids (s1_create,s2_open,s3_single_edit,s4_burst,
//                         s5_large,s6_history,s7_collab); default: all
//   --repeats <n>         repeats per timing scenario (default: 3)
//   --large-repeats <n>   repeats per large-board size (default: --repeats)
//   --large-sizes a,b     element counts for s5 (default: 2000,5000)
//   --ref <commit>        measure a committed tree (git archive snapshot) instead of the
//                         working tree
//   --no-warmup           skip the unmeasured warm-up pass
//   --merge <file.json>   re-run only the selected parts and merge them into an existing
//                         metrics file (e.g. after one scenario was disturbed)
//   --core v1|v2          board core compiled into the measured app (VITE_BOARD_CORE);
//                         default v1. `--mode v2` is accepted as an alias. The app is still
//                         built in the `measure` Vite mode, so ports and project stay the same.
import fs from 'node:fs/promises'
import os from 'node:os'
import { resolve } from 'node:path'
import { METRICS_DIR, WORK_DIR, setSourceRoot, CHROME_PATH } from './lib/paths.mjs'
import { run } from './lib/proc.mjs'
import { prepareSnapshot } from './lib/snapshot.mjs'
import { markdownSummary } from './lib/report.mjs'
import { setBoardCore } from './lib/vite-build.mjs'
import { measureStatic } from './static/index.mjs'
import { measureRuntime, storageGrowth } from './runtime/index.mjs'
import { findJava21 } from './runtime/emulators.mjs'

function parseArgs(argv) {
  const args = {
    label: 'baseline',
    only: null,
    scenarios: null,
    repeats: 3,
    largeRepeats: null,
    largeSizes: [2000, 5000],
    ref: null,
    warmup: true,
    merge: null,
    core: 'v1',
  }
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split('=')
    const value = () => inline ?? argv[++i]
    if (flag === '--label') args.label = value()
    else if (flag === '--only') args.only = value()
    else if (flag === '--scenarios') args.scenarios = value().split(',')
    else if (flag === '--repeats') args.repeats = Number(value())
    else if (flag === '--large-repeats') args.largeRepeats = Number(value())
    else if (flag === '--large-sizes') args.largeSizes = value().split(',').map(Number)
    else if (flag === '--ref') args.ref = value()
    else if (flag === '--no-warmup') args.warmup = false
    else if (flag === '--merge') args.merge = value()
    else if (flag === '--core' || flag === '--mode') args.core = value()
    else throw new Error(`Unknown option ${flag}`)
  }
  if (!/^[\w.-]+$/.test(args.label)) throw new Error('--label may only contain letters, digits, ".", "_" and "-"')
  if (!['v1', 'v2'].includes(args.core)) throw new Error('--core (or --mode) must be v1 or v2')
  args.largeRepeats ??= args.repeats
  return args
}

async function describeEnvironment() {
  const git = async (...a) => (await run('git', a, { shell: false, allowFail: true })).stdout.trim()
  const status = await git('status', '--porcelain')
  const chrome = await run(CHROME_PATH, ['--version'], { shell: false, allowFail: true })
    .then((r) => r.stdout.trim())
    .catch(() => 'unknown')
  const firebase = await run('pnpm', ['exec', 'firebase', '--version'], { allowFail: true }).then((r) =>
    r.stdout.trim().split('\n').pop(),
  )
  let java
  try {
    const j = findJava21()
    java = `${j.major} (${j.exe})`
  } catch (error) {
    java = error.message
  }
  return {
    git: {
      sha: await git('rev-parse', '--short', 'HEAD'),
      branch: await git('rev-parse', '--abbrev-ref', 'HEAD'),
      dirtyFiles: status ? status.split('\n').length : 0,
    },
    machine: {
      platform: `${os.platform()} ${os.release()}`,
      cpu: os.cpus()[0]?.model,
      cores: os.cpus().length,
      memoryGb: Math.round(os.totalmem() / 2 ** 30),
      node: process.version,
      chrome: chrome.replace(/\r?\n/g, ' ') || 'unknown',
      firebaseTools: firebase,
      java,
    },
  }
}

const args = parseArgs(process.argv.slice(2))
const date = new Date().toISOString().slice(0, 10)
const log = (...m) => console.log(...m)
await fs.mkdir(WORK_DIR, { recursive: true })
await fs.mkdir(METRICS_DIR, { recursive: true })

const env = await describeEnvironment()
let source = 'working tree'
if (args.ref) {
  const snap = await prepareSnapshot(args.ref)
  setSourceRoot(snap.dir)
  source = `git snapshot ${snap.sha}`
  env.git.measuredSha = snap.sha
  log(`[measure] source: ${source} (${snap.dir})`)
}

setBoardCore(args.core)
log(`[measure] board core: ${args.core}`)
const data = { label: args.label, date, source, harnessVersion: 1, boardCore: args.core, options: { ...args }, ...env }
const started = Date.now()
if (args.only !== 'runtime') data.static = await measureStatic({ log })
if (args.only !== 'static')
  data.runtime = await measureRuntime({
    log,
    repeats: args.repeats,
    largeRepeats: args.largeRepeats,
    largeSizes: args.largeSizes,
    only: args.scenarios,
    warmup: args.warmup,
  })
data.durationMs = Date.now() - started

let output = data
let base = resolve(METRICS_DIR, `${args.label}-${date}`)
if (args.merge) {
  // Replace only what this invocation measured; keep everything else from the file.
  output = JSON.parse(await fs.readFile(args.merge, 'utf8'))
  if (data.static) output.static = data.static
  if (data.runtime) {
    output.runtime ??= { results: {} }
    Object.assign(output.runtime.results, data.runtime.results)
    output.runtime.results.s8_storage_growth = storageGrowth(output.runtime.results)
  }
  output.merges = [
    ...(output.merges ?? []),
    { date, options: data.options, git: data.git, durationMs: data.durationMs },
  ]
  base = resolve(args.merge).replace(/\.json$/, '')
}
await fs.writeFile(`${base}.json`, JSON.stringify(output, null, 2) + '\n')
const summary = markdownSummary(output)
await fs.writeFile(`${base}.md`, summary + '\n')
// Keep generated files in the repository's formatting so `pnpm format:check` stays green.
await run('pnpm', ['exec', 'prettier', '--write', `${base}.json`, `${base}.md`], { allowFail: true })
console.log('\n' + summary)
console.log(`\nWrote ${base}.json (${Math.round(data.durationMs / 1000)} s)`)
process.exit(0)
