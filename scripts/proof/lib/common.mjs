// Shared helpers for the proof runners (scripts/proof/*.mjs): argument parsing, the
// emulator / dev-port locks every track uses, measuring a committed tree through the
// measure harness's `git archive` snapshot, machine-load sampling and output paths.
import fs from 'node:fs/promises'
import { rmSync } from 'node:fs'
import os from 'node:os'
import { resolve } from 'node:path'
import { ROOT, METRICS_DIR, setSourceRoot, CHROME_PATH } from '../../measure/lib/paths.mjs'
import { prepareSnapshot } from '../../measure/lib/snapshot.mjs'
import { run, sleep } from '../../measure/lib/proc.mjs'

export { ROOT, METRICS_DIR }
export const PROOF_WORK = resolve(ROOT, '.system_generated/proof')
export const LOCKS = resolve(ROOT, '.system_generated/locks')

/** --flag value / --flag=value / --bool parsing against a defaults object. */
export function parseArgs(argv, defaults) {
  const args = { ...defaults }
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split('=')
    if (!flag.startsWith('--')) throw new Error(`Unexpected argument ${argv[i]}`)
    const key = flag.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())
    if (!(key in defaults)) throw new Error(`Unknown option ${flag}`)
    if (typeof defaults[key] === 'boolean') args[key] = inline === undefined ? true : inline !== 'false'
    else {
      const value = inline ?? argv[++i]
      args[key] = typeof defaults[key] === 'number' ? Number(value) : value
    }
  }
  if (args.label && !/^[\w.-]+$/.test(args.label)) throw new Error('--label: letters, digits, ".", "_", "-" only')
  return args
}

/**
 * Take a cross-agent lock (a directory under .system_generated/locks). mkdir succeeds only if
 * the directory is absent; otherwise wait and retry every 30 s. Returns release().
 */
export async function acquireLock(name, { log = console.log, retryMs = 30_000, maxWaitMs = 4 * 3600_000 } = {}) {
  const dir = resolve(LOCKS, name)
  await fs.mkdir(LOCKS, { recursive: true })
  const started = Date.now()
  for (;;) {
    try {
      await fs.mkdir(dir)
      break
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      if (Date.now() - started > maxWaitMs)
        throw new Error(`lock ${name} still held after ${maxWaitMs} ms`, { cause: error })
      log(`[lock] ${name} is held by someone else; retrying in ${retryMs / 1000} s`)
      await sleep(retryMs)
    }
  }
  log(`[lock] took ${name}`)
  let released = false
  const release = async () => {
    if (released) return
    released = true
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
    log(`[lock] released ${name}`)
  }
  const onSignal = () => {
    // Synchronous best effort on Ctrl+C / kill.
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
    process.exit(130)
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
  return release
}

/** Point the measure harness at a committed tree (or leave it on the working tree). */
export async function selectSource(ref, log = console.log) {
  if (!ref) {
    const sha = (await run('git', ['rev-parse', '--short', 'HEAD'], { shell: false })).stdout.trim()
    const dirty = (await run('git', ['status', '--porcelain'], { shell: false })).stdout.trim()
    return { source: 'working tree', sha, dirtyFiles: dirty ? dirty.split('\n').length : 0 }
  }
  const snap = await prepareSnapshot(ref)
  setSourceRoot(snap.dir)
  log(`[proof] source: git snapshot ${snap.sha} (${snap.dir})`)
  return { source: `git snapshot ${snap.sha}`, sha: snap.sha, dir: snap.dir }
}

const cpuTimes = () =>
  os.cpus().reduce(
    (t, c) => {
      const all = Object.values(c.times).reduce((a, b) => a + b, 0)
      return { busy: t.busy + all - c.times.idle, all: t.all + all }
    },
    { busy: 0, all: 0 },
  )

/**
 * Machine-load sampler: CPU busy share of the whole machine (all processes, not only ours)
 * every `intervalMs`, plus free memory. Other agents share this machine, so every result
 * file records the load it was measured under.
 */
export function startLoadSampler(intervalMs = 5000) {
  const samples = []
  let last = cpuTimes()
  const timer = setInterval(() => {
    const now = cpuTimes()
    samples.push({
      t: Date.now(),
      cpuBusyPct: now.all > last.all ? Math.round((100 * (now.busy - last.busy)) / (now.all - last.all)) : null,
      freeMemGb: Number((os.freemem() / 2 ** 30).toFixed(1)),
    })
    last = now
  }, intervalMs)
  timer.unref()
  const summary = (from = 0, to = Infinity) => {
    const list = samples.filter((s) => s.t >= from && s.t <= to && s.cpuBusyPct !== null)
    if (!list.length) return { samples: 0 }
    const cpu = list.map((s) => s.cpuBusyPct).sort((a, b) => a - b)
    return {
      samples: list.length,
      cpuBusyPctMedian: cpu[Math.floor(cpu.length / 2)],
      cpuBusyPctMax: cpu.at(-1),
      freeMemGbMin: Math.min(...list.map((s) => s.freeMemGb)),
    }
  }
  return { summary, stop: () => clearInterval(timer), samples }
}

/** Idle-machine check before a run: CPU busy share over `ms`. */
export async function cpuBusyOver(ms = 5000) {
  const a = cpuTimes()
  await sleep(ms)
  const b = cpuTimes()
  return Math.round((100 * (b.busy - a.busy)) / (b.all - a.all))
}

export async function describeMachine() {
  const chrome = await run(CHROME_PATH, ['--version'], { shell: false, allowFail: true })
    .then((r) => r.stdout.trim())
    .catch(() => 'unknown')
  return {
    platform: `${os.platform()} ${os.release()}`,
    cpu: os.cpus()[0]?.model,
    cores: os.cpus().length,
    memoryGb: Math.round(os.totalmem() / 2 ** 30),
    node: process.version,
    chrome: chrome || 'unknown',
  }
}

export const today = () => new Date().toISOString().slice(0, 10)

/** Write a proof JSON file under docs/rework/metrics and keep it prettier-formatted. */
export async function writeProofJson(name, data) {
  await fs.mkdir(METRICS_DIR, { recursive: true })
  const file = resolve(METRICS_DIR, name)
  await fs.writeFile(file, JSON.stringify(data, null, 2) + '\n')
  await run('pnpm', ['exec', 'prettier', '--write', file], { allowFail: true })
  return file
}
