#!/usr/bin/env node
// Collects the old-vs-new comparison rows from the proof result files into one JSON, so every
// number in docs/rework/proof-report.md points at a file and a JSON path.
//
// Usage: node scripts/proof/summarize.mjs --old old --new new [--new-dev new-dev] [--out proof-summary]
// Reads the newest docs/rework/metrics/proof-{sonar,code,vitals,stability}-<label>-<date>.json
// for each label, plus the measure harness files given with --old-measure / --new-measure.
import fs from 'node:fs'
import { resolve, basename } from 'node:path'
import { parseArgs, today, writeProofJson, METRICS_DIR } from './lib/common.mjs'

const args = parseArgs(process.argv.slice(2), {
  old: 'old',
  new: 'new',
  newDev: '',
  oldMeasure: '',
  newMeasure: '',
  out: 'proof-summary',
})

function newest(kind, label) {
  if (!label) return null
  const re = new RegExp(`^proof-${kind}-${label.replace(/[.]/g, '\\.')}-(\\d{4}-\\d{2}-\\d{2})\\.json$`)
  const files = fs
    .readdirSync(METRICS_DIR)
    .filter((f) => re.test(f))
    .sort()
  return files.length ? resolve(METRICS_DIR, files.at(-1)) : null
}
const load = (file) => (file ? JSON.parse(fs.readFileSync(file, 'utf8')) : null)
const get = (obj, path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj)

const rows = []
const missing = []
function row(group, metric, files, path, { better = 'lower', pathNew = path, unit = '' } = {}) {
  const [fo, fn] = files
  const o = get(load(fo), path)
  const n = get(load(fn), pathNew)
  if (o === undefined && n === undefined) return missing.push(`${group}/${metric}`)
  const change =
    typeof o === 'number' && typeof n === 'number' && o !== 0 ? Number((((n - o) / o) * 100).toFixed(1)) : null
  const verdict =
    typeof o === 'number' && typeof n === 'number'
      ? o === n
        ? 'same'
        : (better === 'lower') === n < o
          ? 'better'
          : 'worse'
      : 'n/a'
  rows.push({
    group,
    metric,
    unit,
    old: o ?? null,
    new: n ?? null,
    changePct: change,
    better,
    verdict,
    source: { old: fo && basename(fo), new: fn && basename(fn), path, ...(pathNew !== path && { pathNew }) },
  })
}

// --- SonarQube --------------------------------------------------------------------------------
const sonar = [newest('sonar', args.old), newest('sonar', args.new)]
const SONAR_METRICS = [
  ['ncloc', 'Lines of code', 'lower'],
  ['files', 'Files', 'lower'],
  ['functions', 'Functions', 'lower'],
  ['complexity', 'Cyclomatic complexity (total)', 'lower'],
  ['cognitive_complexity', 'Cognitive complexity (total)', 'lower'],
  ['duplicated_lines_density', 'Duplicated lines (%)', 'lower'],
  ['duplicated_blocks', 'Duplicated blocks', 'lower'],
  ['bugs', 'Bugs', 'lower'],
  ['vulnerabilities', 'Vulnerabilities', 'lower'],
  ['security_hotspots', 'Security hotspots', 'lower'],
  ['code_smells', 'Code smells', 'lower'],
  ['sqale_index', 'Technical debt (minutes)', 'lower'],
  ['sqale_debt_ratio', 'Technical debt ratio (%)', 'lower'],
  ['sqale_rating', 'Maintainability rating (1=A … 5=E)', 'lower'],
  ['reliability_rating', 'Reliability rating (1=A … 5=E)', 'lower'],
  ['security_rating', 'Security rating (1=A … 5=E)', 'lower'],
  ['security_review_rating', 'Security review rating (1=A … 5=E)', 'lower'],
  ['software_quality_maintainability_issues', 'Maintainability issues (MQR)', 'lower'],
  ['software_quality_reliability_issues', 'Reliability issues (MQR)', 'lower'],
  ['software_quality_security_issues', 'Security issues (MQR)', 'lower'],
  ['software_quality_maintainability_rating', 'Maintainability rating, MQR (1=A … 5=E)', 'lower'],
  ['software_quality_reliability_rating', 'Reliability rating, MQR (1=A … 5=E)', 'lower'],
  ['software_quality_security_rating', 'Security rating, MQR (1=A … 5=E)', 'lower'],
  ['software_quality_maintainability_remediation_effort', 'Maintainability remediation effort, MQR (minutes)', 'lower'],
]
// Project key suffix per quality profile (scripts/proof/sonar.mjs): "-ext" = Sonar way extended
// (primary, closest to the classic Sonar way), "" = Sonar way core (the server default).
for (const [suffix, profile] of [
  ['-ext', 'extended'],
  ['', 'default'],
])
  for (const scope of ['whole', 'core', 'tests']) {
    const p = (label) => `projects.proof-${label}-${scope}${suffix}`
    for (const [key, label, better] of SONAR_METRICS)
      row(`sonar-${profile}-${scope}`, label, sonar, `${p(args.old)}.measures.${key}`, {
        better,
        pathNew: `${p(args.new)}.measures.${key}`,
      })
    row(
      `sonar-${profile}-${scope}`,
      'Functions over cognitive complexity 15 (rule S3776)',
      sonar,
      `${p(args.old)}.issues.cognitiveHotspots.count`,
      {
        pathNew: `${p(args.new)}.issues.cognitiveHotspots.count`,
      },
    )
    row(`sonar-${profile}-${scope}`, 'Open issues', sonar, `${p(args.old)}.issues.total`, {
      pathNew: `${p(args.new)}.issues.total`,
    })
  }

// --- Code (TypeScript compiler cross-check) -----------------------------------------------------
const code = [newest('code', args.old), newest('code', args.new)]
for (const scope of ['whole', 'core'])
  for (const [key, label] of [
    ['files', 'Files'],
    ['codeLines', 'Code lines'],
    ['functions', 'Functions'],
    ['cyclomaticTotal', 'Cyclomatic complexity, total'],
    ['cyclomaticP95', 'Cyclomatic complexity, 95th percentile per function'],
    ['cyclomaticMax', 'Cyclomatic complexity, highest function'],
    ['functionsOver10', 'Functions with complexity > 10'],
    ['functionsOver20', 'Functions with complexity > 20'],
    ['functionsOver50', 'Functions with complexity > 50'],
  ])
    row(`code-${scope}`, label, code, `${scope}.${key}`)

// --- Web vitals and Lighthouse ------------------------------------------------------------------
const vitals = [newest('vitals', args.old), newest('vitals', args.new)]
for (const page of ['workspace', 'board']) {
  for (const [key, label, unit] of [
    ['ttfbMs', 'TTFB', 'ms'],
    ['fcpMs', 'FCP', 'ms'],
    ['lcpMs', 'LCP', 'ms'],
    ['clsFinal', 'CLS (after interactions)', ''],
    ['inpMs', 'INP (real interactions)', 'ms'],
    ['tbtLoadMs', 'Total Blocking Time during load', 'ms'],
    ['longTasksLoad', 'Long tasks during load', ''],
    ['longestTaskMsLoad', 'Longest task during load', 'ms'],
    ['tbtInteractMs', 'Blocking time during interactions', 'ms'],
    ['readyMs', 'Navigation to ready', 'ms'],
    ['jsHeapUsedAfterGcMbLoad', 'JS heap after load (after GC)', 'MB'],
    ['jsHeapUsedAfterGcMbInteract', 'JS heap after interactions (after GC)', 'MB'],
    ['domNodesLoad', 'DOM nodes after load', ''],
    ['appKbDown', 'App assets downloaded', 'KB'],
    ['backendKbDown', 'Backend data downloaded during load', 'KB'],
    ['backendRequests', 'Backend requests during load', ''],
  ])
    row(`vitals-${page}`, label, vitals, `vitals.${page}.median.${key}.median`, { unit })
  const kinds =
    page === 'board' ? ['draw', 'select', 'type', 'shareDialog', 'historyDialog'] : ['search', 'newBoardDialog']
  for (const k of kinds)
    row(
      `vitals-${page}`,
      `Worst interaction latency: ${k}`,
      vitals,
      `vitals.${page}.median.interactionWorstMsByKind.${k}.median`,
      {
        unit: 'ms',
      },
    )
}
for (const key of ['workspace-desktop', 'board-desktop', 'workspace-mobile', 'board-mobile']) {
  row(`lighthouse-${key}`, 'Performance score', vitals, `lighthouse.${key}.median.score`, { better: 'higher' })
  for (const [a, label, unit] of [
    ['first-contentful-paint', 'FCP', 'ms'],
    ['largest-contentful-paint', 'LCP', 'ms'],
    ['total-blocking-time', 'TBT', 'ms'],
    ['cumulative-layout-shift', 'CLS', ''],
    ['speed-index', 'Speed Index', 'ms'],
    ['interactive', 'Time to Interactive', 'ms'],
    ['server-response-time', 'Server response time', 'ms'],
    ['bootup-time', 'JS boot-up time', 'ms'],
    ['mainthread-work-breakdown', 'Main-thread work', 'ms'],
    ['total-byte-weight', 'Total byte weight', 'bytes'],
    ['unused-javascript', 'Unused JavaScript', 'bytes'],
    ['dom-size', 'DOM size', 'elements'],
  ])
    row(`lighthouse-${key}`, label, vitals, `lighthouse.${key}.median.audits.${a}`, { unit })
}

// --- Stability ----------------------------------------------------------------------------------
const stab = [newest('stability', args.old), newest('stability', args.new)]
for (const [path, label] of [
  ['s7.summary.failureRatePct', 's7 two-tab collaboration: failure rate (%)'],
  ['s7.summary.passed', 's7: runs passed'],
  ['s7.summary.runs', 's7: runs'],
  ['s7.summary.elementsLostInGuestTotal', 's7: elements missing in the guest tab (all runs)'],
  ['converge.summary.failureRatePct', 'Three-person concurrent editing: failure rate (%)'],
  ['converge.summary.passed', 'Three-person: runs passed'],
  ['converge.summary.runs', 'Three-person: runs'],
  ['converge.summary.missingInSomeTabTotal', 'Three-person: created elements missing in some tab (all runs)'],
  ['converge.summary.notCreatedTotal', 'Three-person: drags that created no element'],
])
  row('stability', label, stab, path, {
    better: /passed|runs$/.test(path) && !/failure/.test(path) ? 'higher' : 'lower',
  })

// --- Measure harness scenarios (scripts/measure) -----------------------------------------------
if (args.oldMeasure && args.newMeasure) {
  const m = [resolve(args.oldMeasure), resolve(args.newMeasure)]
  const R = 'runtime.results'
  for (const [path, label, unit] of [
    [`${R}.s1_create.median.createToCanvasMs`, 'S1 create → canvas ready', 'ms'],
    [`${R}.s1_create.median.firstEditToSyncedMs`, 'S1 first edit → saved', 'ms'],
    [`${R}.s2_open.median.coldOpenMs`, 'S2 cold open (300 elements)', 'ms'],
    [`${R}.s2_open.median.warmReloadMs`, 'S2 warm reload', 'ms'],
    [`${R}.s3_single_edit.median.timeToSyncedMs`, 'S3 single edit → saved', 'ms'],
    [`${R}.s3_single_edit.median.network.backend.callables`, 'S3 Cloud Function calls per edit', ''],
    [`${R}.s3_single_edit.median.network.backend.bytesUp`, 'S3 upload per edit', 'bytes'],
    [`${R}.s4_burst.median.timeToSyncedMs`, 'S4 50-edit burst → saved', 'ms'],
    ['static.bundle.totals.initialLoad.gzip', 'Initial page load (gzip)', 'bytes'],
    ['static.bundle.totals.js.gzip', 'All JavaScript (gzip)', 'bytes'],
  ])
    row('scenarios', label, m, path, { unit })
}

const out = {
  kind: 'proof-summary',
  date: today(),
  labels: { old: args.old, new: args.new },
  inputs: {
    sonar: sonar.map((f) => f && basename(f)),
    code: code.map((f) => f && basename(f)),
    vitals: vitals.map((f) => f && basename(f)),
    stability: stab.map((f) => f && basename(f)),
  },
  rows,
  missing,
}
const file = await writeProofJson(`${args.out}-${out.date}.json`, out)
console.log(`${rows.length} rows (${missing.length} missing) -> ${file}`)
process.exit(0)
