#!/usr/bin/env node
// Repeatable stability runs on the emulators, identical for every ref:
//
//   s7      the measure harness's two-tab collaboration scenario (owner + anonymous guest via
//           "anyone with the link can edit", 3 warm-up + 20 timed owner edits), run N times, each on
//           a new board. Pass = both tabs show the same elements and a fresh context loads them.
//           This is the scenario in which the old core's guest tab dropped elements (4 of 5 runs
//           while the harness was built, docs/rework/baseline-metrics.md).
//   converge three people edit the same board AT THE SAME TIME: the owner and two anonymous guests
//           each draw K rectangles with random pauses. Pass = every created element is present in
//           all three tabs, the tabs agree, and a fresh context loads exactly that scene.
//
// Usage: node scripts/proof/stability.mjs --label old --ref aa5fa0b [--s7-runs 10] [--converge-runs 10]
// Output: docs/rework/metrics/proof-stability-<label>-<date>.json
import { sleep } from '../measure/lib/proc.mjs'
import { summarize } from '../measure/lib/stats.mjs'
import {
  parseArgs,
  acquireLock,
  selectSource,
  startLoadSampler,
  cpuBusyOver,
  describeMachine,
  today,
  writeProofJson,
} from './lib/common.mjs'

const args = parseArgs(process.argv.slice(2), {
  label: '',
  ref: '',
  s7Runs: 10,
  convergeRuns: 10,
  users: 3,
  editsPerUser: 15,
  skipBuild: false,
})
if (!args.label) throw new Error('--label is required')
const log = (...m) => console.log(...m)

const started = Date.now()
const sourceInfo = await selectSource(args.ref || null, log)
const { startEnvironment } = await import('../measure/runtime/environment.mjs')
const { createEmulatorUser } = await import('../measure/runtime/adapters/auth.mjs')
const { openSession } = await import('../measure/runtime/session.mjs')
const editor = await import('../measure/runtime/adapters/editor.mjs')
const { verifyRoundTrip, waitSettledSynced } = await import('../measure/runtime/observe.mjs')
const { ownerOnNewBoard } = await import('../measure/runtime/scenarios/helpers.mjs')
const s7 = await import('../measure/runtime/scenarios/s7-collab.mjs')

/**
 * Like editor.drawRectangle, but returns the id of THIS tab's new element (the editor selects a
 * shape right after it is drawn). "Last element in the scene" is not reliable here because the
 * other tabs add elements at the same time.
 */
async function drawOwnRectangle(page, i) {
  const { DRAW_AREA } = editor
  const w = DRAW_AREA.x1 - DRAW_AREA.x0 - 80
  const h = DRAW_AREA.y1 - DRAW_AREA.y0 - 60
  const x = DRAW_AREA.x0 + ((i * 97) % w)
  const y = DRAW_AREA.y0 + ((i * 53) % h)
  await page.keyboard.press('Escape')
  await page.keyboard.press('r')
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + 50, y + 35, { steps: 3 })
  await page.mouse.up()
  const id = await page.evaluate(() => {
    const api = window.__excalidrawAPI
    const selected = Object.keys(api.getAppState().selectedElementIds ?? {})
    if (selected.length !== 1) return null
    const el = api.getSceneElements().find((e) => e.id === selected[0])
    return el && el.type === 'rectangle' ? el.id : null
  })
  await page.keyboard.press('Escape')
  return { id }
}

async function convergeRun(ctx, index) {
  const { session: owner, boardId } = await ownerOnNewBoard(ctx, `Proof converge ${index}`)
  const guests = []
  try {
    await editor.shareAnyoneCanEdit(owner.page)
    for (let k = 1; k < args.users; k++) {
      const g = await openSession(ctx.env, { label: `guest${k}` })
      await g.page.goto(editor.boardUrl(ctx.env.appUrl, boardId), { waitUntil: 'domcontentloaded' })
      await editor.waitCanvasReady(g.page, { minElements: 1 })
      guests.push(g)
    }
    await sleep(3000) // room admission
    const tabs = [owner, ...guests]
    const initialCount = (await editor.sceneSnapshot(owner.page)).ids.length
    const created = tabs.map(() => [])
    const notCreated = tabs.map(() => 0)
    const t0 = Date.now()
    await Promise.all(
      tabs.map(async (tab, u) => {
        await sleep(u * 137)
        for (let i = 0; i < args.editsPerUser; i++) {
          const { id } = await drawOwnRectangle(tab.page, 1000 + u * 211 + i * 7)
          if (id) created[u].push(id)
          else notCreated[u]++
          await sleep(150 + Math.round(Math.random() * 350))
        }
      }),
    )
    const editingMs = Date.now() - t0
    await waitSettledSynced(owner, Date.now(), { graceMs: 2000, timeout: 30_000 }).catch(() => null)
    const all = new Set(created.flat())
    // Convergence window: up to 30 s for every tab to hold the same set.
    const tConv = Date.now()
    let snaps
    for (;;) {
      snaps = await Promise.all(tabs.map((t) => editor.sceneSnapshot(t.page)))
      const same = snaps.every((s) => s.ids.join() === snaps[0].ids.join())
      const complete = snaps.every((s) => [...all].every((id) => s.ids.includes(id)))
      if ((same && complete) || Date.now() - tConv > 30_000) break
      await sleep(250)
    }
    const convergeMs = Date.now() - tConv
    const perTab = snaps.map((s, u) => ({
      tab: u === 0 ? 'owner' : `guest${u}`,
      elements: s.ids.length,
      missingCreated: [...all].filter((id) => !s.ids.includes(id)).length,
    }))
    const tabsAgree = snaps.every((s) => s.ids.join() === snaps[0].ids.join())
    const roundTrip = await verifyRoundTrip(ctx.env, { boardId, user: ctx.owner, expected: snaps[0] })
    const freshMissingCreated = roundTrip.pass ? 0 : null
    // Every own-id must be distinct (one id per drawn shape) and every shape must survive.
    const duplicateIds = created.flat().length - all.size
    const pass = tabsAgree && perTab.every((t) => t.missingCreated === 0) && roundTrip.pass && duplicateIds === 0
    return {
      pass,
      created: all.size,
      duplicateIds,
      elementsBeforeEditing: initialCount,
      expectedElements: initialCount + all.size,
      notCreated: notCreated.reduce((a, b) => a + b, 0),
      editingMs,
      convergeMs,
      tabsAgree,
      perTab,
      roundTrip,
      freshMissingCreated,
      errors: tabs.reduce((t, s) => t + s.errors.length, 0),
    }
  } finally {
    for (const g of guests) await g.close()
    await owner.close()
  }
}

const idleBeforePct = await cpuBusyOver(5000)
const load = startLoadSampler()
const release = await acquireLock('emulators', { log })
const out = {
  kind: 'proof-stability',
  label: args.label,
  date: today(),
  target: 'emulators',
  ...sourceInfo,
  options: args,
  machine: await describeMachine(),
  machineCpuBusyPctBeforeRun: idleBeforePct,
}
let env
try {
  env = await startEnvironment({ log, skipBuild: args.skipBuild })
  const owner = await createEmulatorUser(env.authUrl, {
    email: `proof-stab-${Date.now()}@example.com`,
    displayName: 'Proof Owner',
  })
  const ctx = { env, owner, log: () => {}, repeats: 1 }
  // Warm-up (unmeasured): cold function workers.
  log('[stability] warm-up (unmeasured)')
  await s7.run(ctx).catch((e) => log(`  warm-up failed: ${e.message.split('\n')[0]}`))

  const s7Runs = []
  for (let i = 0; i < args.s7Runs; i++) {
    const t = Date.now()
    try {
      const r = await s7.run(ctx)
      const rt = r.roundTrip
      s7Runs.push({
        pass: rt.pass,
        tabsConverged: rt.tabsConverged,
        freshContextPass: rt.missing === 0 && rt.extra === 0 && !rt.error,
        guestElements: rt.guestElements,
        expectedElements: rt.expectedElements,
        onlyInOwnerTab: rt.onlyInOwnerTab,
        seenThenLost: rt.seenThenLost,
        onlyInGuestTab: rt.onlyInGuestTab,
        latencyMedianMs: r.latencyMs.median,
        latencyP95Ms: r.latencyMs.p95,
        errors: r.errors,
        durationMs: Date.now() - t,
        machineLoad: load.summary(t),
      })
      log(
        `[stability] s7 #${i + 1}: ${rt.pass ? 'pass' : `FAIL (guest missing ${rt.onlyInOwnerTab}, seen then lost ${rt.seenThenLost})`}`,
      )
    } catch (error) {
      s7Runs.push({ pass: false, crashed: true, error: error.message.split('\n')[0], durationMs: Date.now() - t })
      log(`[stability] s7 #${i + 1}: CRASH ${error.message.split('\n')[0]}`)
    }
  }
  const convergeRuns = []
  for (let i = 0; i < args.convergeRuns; i++) {
    const t = Date.now()
    try {
      const r = await convergeRun(ctx, i + 1)
      r.durationMs = Date.now() - t
      r.machineLoad = load.summary(t)
      convergeRuns.push(r)
      log(
        `[stability] converge #${i + 1}: ${r.pass ? 'pass' : 'FAIL'} (created ${r.created}, not created ${r.notCreated}, tabs ${r.perTab.map((x) => `${x.tab}:${x.elements}/-${x.missingCreated}`).join(' ')}, fresh ${r.roundTrip.pass ? 'ok' : 'mismatch'})`,
      )
    } catch (error) {
      convergeRuns.push({ pass: false, crashed: true, error: error.message.split('\n')[0], durationMs: Date.now() - t })
      log(`[stability] converge #${i + 1}: CRASH ${error.message.split('\n')[0]}`)
    }
  }
  const rate = (runs) => ({
    runs: runs.length,
    passed: runs.filter((r) => r.pass).length,
    failed: runs.filter((r) => !r.pass && !r.crashed).length,
    crashed: runs.filter((r) => r.crashed).length,
    failureRatePct: runs.length ? Math.round((100 * runs.filter((r) => !r.pass).length) / runs.length) : null,
  })
  out.s7 = {
    summary: {
      ...rate(s7Runs),
      latencyMedianMs: summarize(s7Runs.map((r) => r.latencyMedianMs)),
      elementsLostInGuestTotal: s7Runs.reduce((t, r) => t + (r.onlyInOwnerTab ?? 0), 0),
    },
    runs: s7Runs,
  }
  out.converge = {
    summary: {
      ...rate(convergeRuns),
      createdTotal: convergeRuns.reduce((t, r) => t + (r.created ?? 0), 0),
      notCreatedTotal: convergeRuns.reduce((t, r) => t + (r.notCreated ?? 0), 0),
      missingInSomeTabTotal: convergeRuns.reduce(
        (t, r) => t + (r.perTab ?? []).reduce((a, x) => a + x.missingCreated, 0),
        0,
      ),
      convergeMs: summarize(convergeRuns.map((r) => r.convergeMs)),
    },
    runs: convergeRuns,
  }
} finally {
  await env?.stop().catch(() => {})
  await release()
  load.stop()
}
out.machineLoad = load.summary(started)
out.durationMs = Date.now() - started
const file = await writeProofJson(`proof-stability-${args.label}-${out.date}.json`, out)
log(`Wrote ${file} (${Math.round(out.durationMs / 1000)} s)`)
process.exit(0)
