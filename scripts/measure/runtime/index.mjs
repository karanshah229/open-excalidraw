// Categories B (runtime) and C (correctness): run the scenarios against the emulators.
import os from 'node:os'
import { startEnvironment } from './environment.mjs'
import { startDevEnvironment } from './dev-target.mjs'
import { createEmulatorUser } from './adapters/auth.mjs'
import { medianObject } from '../lib/stats.mjs'
import * as s1 from './scenarios/s1-create.mjs'
import * as s2 from './scenarios/s2-open.mjs'
import * as s3 from './scenarios/s3-edit.mjs'
import * as s4 from './scenarios/s4-burst.mjs'
import * as s5 from './scenarios/s5-large.mjs'
import * as s6 from './scenarios/s6-history.mjs'
import * as s7 from './scenarios/s7-collab.mjs'

export const SCENARIOS = [s1, s2, s3, s4, s5, s6, s7]

/** Median across successful runs; failed runs are counted, not averaged. */
function withMedian(runs) {
  const ok = runs.filter((r) => !r.failed)
  return { median: medianObject(ok), runsOk: ok.length, runsFailed: runs.length - ok.length, runs }
}

/** First roundTrip verdict anywhere inside a run record (e.g. run.open.roundTrip). */
function findRoundTrip(node) {
  if (!node || typeof node !== 'object') return undefined
  if (node.roundTrip) return node.roundTrip.pass
  for (const v of Object.values(node)) {
    const found = v && typeof v === 'object' ? findRoundTrip(v) : undefined
    if (found !== undefined) return found
  }
  return undefined
}

/** Collapse { runs } (or { variant: { runs } }) into medians and a correctness verdict. */
function summarizeScenario(raw) {
  const out = { ...raw }
  const verdicts = []
  const visit = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node.runs)) {
      Object.assign(node, withMedian(node.runs))
      for (const r of node.runs) verdicts.push(r.failed ? false : findRoundTrip(r))
    }
    if (node.roundTrip) verdicts.push(node.roundTrip.pass)
    for (const [k, v] of Object.entries(node))
      if (k !== 'runs' && k !== 'median' && v && typeof v === 'object') visit(v)
  }
  visit(out)
  const known = verdicts.filter((v) => v !== undefined)
  out.correctness = known.length ? (known.every(Boolean) ? 'pass' : 'fail') : 'n/a'
  return out
}

/** Category B.8: documents/objects created per save, from the scenario inventories. */
export function storageGrowth(results) {
  const one = (inv, divisor) => ({
    firestoreDocsCreated: inv.firestore.docsCreated / divisor,
    firestoreBytesCreated: Math.round(inv.firestore.bytesCreated / divisor),
    firestoreDocsDeleted: inv.firestore.docsDeleted / divisor,
    storageObjectsCreated: inv.storage.objectsCreated / divisor,
    ...(inv.storage.objectsDeleted !== undefined && { storageObjectsDeleted: inv.storage.objectsDeleted / divisor }),
    storageBytesCreated: Math.round(inv.storage.bytesCreated / divisor),
    byCollection: inv.firestore.byCollection,
  })
  const per = (save, divisor = 1) =>
    save?.storage && {
      ...one(save.storage, divisor),
      // Real Firebase only: the same diff taken again after the checkpoint trigger had time to run.
      ...(save.storageAfterTrigger && { afterTrigger: one(save.storageAfterTrigger, divisor) }),
    }
  const growth = {}
  if (results.s3_single_edit?.median) growth.singleEdit_perSave = per(results.s3_single_edit.median)
  if (results.s4_burst?.median) {
    growth.burst50_total = per(results.s4_burst.median)
    growth.burst50_perEdit = per(results.s4_burst.median, results.s4_burst.edits || 50)
  }
  for (const [key, variant] of Object.entries(results.s5_large ?? {}))
    if (variant?.median?.save) growth[`large_${key}_save`] = per(variant.median.save)
  return Object.keys(growth).length ? growth : { value: 'n/a', reason: 'no save scenarios completed' }
}

export async function measureRuntime({
  log = console.log,
  repeats = 3,
  largeRepeats = repeats,
  largeSizes = [2000, 5000],
  only = null,
  warmup = true,
  skipBuild = false,
  env: given = null,
  target = 'emulators',
} = {}) {
  const env =
    given ??
    (target === 'dev' ? await startDevEnvironment({ log, skipBuild }) : await startEnvironment({ log, skipBuild }))
  const results = {}
  const started = Date.now()
  try {
    const owner = env.createOwner
      ? await env.createOwner()
      : await createEmulatorUser(env.authUrl, {
          email: `measure-owner-${Date.now()}@example.com`,
          displayName: 'Measure Owner',
        })
    const ctx = { env, owner, log, repeats, largeRepeats, largeSizes }
    const selected = SCENARIOS.filter((s) => !only || only.includes(s.id))
    if (warmup) {
      // Unmeasured pass: the functions emulator starts one worker per function on first
      // use (seconds each on Windows). Warm the paths every scenario hits.
      log('[runtime] warm-up (unmeasured)')
      const warm = { ...ctx, repeats: 1, log: () => {} }
      for (const s of [s1, s6, s7])
        await s.run(warm).catch((e) => log(`  warm-up ${s.id} failed: ${e.message.split('\n')[0]}`))
    }
    for (const scenario of selected) {
      const t = Date.now()
      const cpu0 = cpuTimes()
      log(`[runtime] ${scenario.id}: ${scenario.title}`)
      try {
        results[scenario.id] = summarizeScenario(await scenario.run(ctx))
        // Machine-wide CPU busy share while the scenario ran (other agents share this machine).
        results[scenario.id].machineCpuBusyPct = cpuBusyPct(cpu0, cpuTimes())
        log(`  done in ${Math.round((Date.now() - t) / 1000)} s (correctness: ${results[scenario.id].correctness})`)
      } catch (error) {
        log(`  FAILED: ${error.message.split('\n')[0]}`)
        results[scenario.id] = {
          status: 'failed',
          error: error.message.split('\n').slice(0, 3).join(' | '),
          correctness: 'n/a',
        }
      }
    }
    results.s8_storage_growth = storageGrowth(results)
  } finally {
    if (!given) await env.stop()
  }
  return { durationMs: Date.now() - started, repeats, target, results }
}

const cpuTimes = () =>
  os.cpus().reduce(
    (t, c) => {
      const all = Object.values(c.times).reduce((a, b) => a + b, 0)
      return { busy: t.busy + all - c.times.idle, all: t.all + all }
    },
    { busy: 0, all: 0 },
  )
const cpuBusyPct = (a, b) => (b.all > a.all ? Math.round((100 * (b.busy - a.busy)) / (b.all - a.all)) : null)
