// Turns a metrics JSON into a short markdown summary (printed and saved next to the JSON).
// The same table definitions are used for every label, so old/new files line up row by row.

export const formatValue = (v, unit) => {
  if (v === undefined || v === null) return 'n/a'
  if (typeof v !== 'number') return String(v)
  if (unit === 'bytes')
    return v >= 1048576
      ? `${(v / 1048576).toFixed(2)} MB`
      : v >= 1024
        ? `${(v / 1024).toFixed(1)} KB`
        : `${Math.round(v)} B`
  if (unit === 'ms') return v >= 10000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`
  return Number.isInteger(v) ? String(v) : v.toFixed(2)
}

export const STATIC_ROWS = [
  ['Source lines (TS/TSX/CSS/JS, production)', 'static.loc.total.lines'],
  ['Code lines (non-blank, non-comment)', 'static.loc.total.code'],
  ['Cloud Functions exported', 'static.functions.exported'],
  ['firestore.rules', 'static.rules.firestore\\.rules.bytes', 'bytes'],
  ['database.rules.json', 'static.rules.database\\.rules\\.json.bytes', 'bytes'],
  ['storage.rules', 'static.rules.storage\\.rules.bytes', 'bytes'],
  ['Functions measured (complexity)', 'static.complexity.functions'],
  ['Cyclomatic complexity: total', 'static.complexity.total'],
  ['Cyclomatic complexity: p95', 'static.complexity.p95'],
  ['Cyclomatic complexity: max', 'static.complexity.max'],
  ['Functions with complexity > 20', 'static.complexity.over20'],
  ['`any` occurrences', 'static.any.total'],
  ['Bundle JS (gzip)', 'static.bundle.totals.js.gzip', 'bytes'],
  ['Bundle JS (raw)', 'static.bundle.totals.js.bytes', 'bytes'],
  ['Initial load JS+CSS (gzip)', 'static.bundle.totals.initialLoad.gzip', 'bytes'],
  ['Third-party packages in bundle', 'static.bundle.bundledPackages'],
  ['Declared dependencies (all workspaces)', 'static.deps.totals.dependencies'],
  ['Declared devDependencies (all workspaces)', 'static.deps.totals.devDependencies'],
  ['Lockfile packages', 'static.deps.lockfilePackages'],
]

const R = 'runtime.results'
export const RUNTIME_ROWS = [
  ['S1 create -> canvas ready', `${R}.s1_create.median.createToCanvasMs`, 'ms'],
  ['S1 first edit -> Synced', `${R}.s1_create.median.firstEditToSyncedMs`, 'ms'],
  ['S1 callables (whole flow)', `${R}.s1_create.median.network.backend.callables`],
  ['S2 cold open (300 el.)', `${R}.s2_open.median.coldOpenMs`, 'ms'],
  ['S2 cold open backend bytes down', `${R}.s2_open.median.coldNetwork.backend.bytesDown`, 'bytes'],
  ['S2 warm reload', `${R}.s2_open.median.warmReloadMs`, 'ms'],
  ['S3 single edit -> Synced', `${R}.s3_single_edit.median.timeToSyncedMs`, 'ms'],
  ['S3 single edit -> settled', `${R}.s3_single_edit.median.timeToSettledMs`, 'ms'],
  ['S3 callables per edit', `${R}.s3_single_edit.median.network.backend.callables`],
  ['S3 backend bytes up per edit', `${R}.s3_single_edit.median.network.backend.bytesUp`, 'bytes'],
  ['S4 burst: callables (50 edits)', `${R}.s4_burst.median.network.backend.callables`],
  ['S4 burst: backend bytes up', `${R}.s4_burst.median.network.backend.bytesUp`, 'bytes'],
  ['S4 burst: last edit -> Synced', `${R}.s4_burst.median.timeToSyncedMs`, 'ms'],
  ['S5 2k: save -> Synced', `${R}.s5_large.elements_2000.median.save.timeToSyncedMs`, 'ms'],
  ['S5 2k: save bytes up', `${R}.s5_large.elements_2000.median.save.network.backend.bytesUp`, 'bytes'],
  ['S5 2k: cold open', `${R}.s5_large.elements_2000.median.open.openMs`, 'ms'],
  ['S5 2k: open bytes down', `${R}.s5_large.elements_2000.median.open.network.backend.bytesDown`, 'bytes'],
  ['S5 5k: save -> Synced', `${R}.s5_large.elements_5000.median.save.timeToSyncedMs`, 'ms'],
  ['S5 5k: save bytes up', `${R}.s5_large.elements_5000.median.save.network.backend.bytesUp`, 'bytes'],
  ['S5 5k: cold open', `${R}.s5_large.elements_5000.median.open.openMs`, 'ms'],
  ['S5 5k: open bytes down', `${R}.s5_large.elements_5000.median.open.network.backend.bytesDown`, 'bytes'],
  ['S6 history: open dialog', `${R}.s6_history.median.openMs`, 'ms'],
  ['S6 history: preview newest', `${R}.s6_history.median.previewNewestMs`, 'ms'],
  ['S6 history: preview older', `${R}.s6_history.median.previewOlderMs`, 'ms'],
  ['S6 history: restore', `${R}.s6_history.median.restoreMs`, 'ms'],
  ['S7 collab latency p50', `${R}.s7_collab.latencyMs.p50`, 'ms'],
  ['S7 collab latency p95', `${R}.s7_collab.latencyMs.p95`, 'ms'],
  ['S7 RTDB bytes sent per edit', `${R}.s7_collab.rtdbBytesSentPerEdit`, 'bytes'],
  ['S8 Firestore docs created per single edit', `${R}.s8_storage_growth.singleEdit_perSave.firestoreDocsCreated`],
  ['S8 Firestore docs created per 50-edit burst', `${R}.s8_storage_growth.burst50_total.firestoreDocsCreated`],
  ['S8 Firestore docs created per 2k save', `${R}.s8_storage_growth.large_elements_2000_save.firestoreDocsCreated`],
  ['S8 Storage objects created per 2k save', `${R}.s8_storage_growth.large_elements_2000_save.storageObjectsCreated`],
]

/** Dotted-path lookup where `\.` escapes a literal dot inside a key (e.g. "firestore.rules"). */
export const lookup = (obj, path) =>
  path
    .replace(/\\\./g, '§')
    .split('.')
    .map((k) => k.replace(/§/g, '.'))
    .reduce((o, k) => (o == null ? undefined : o[k]), obj)

export function markdownSummary(data) {
  const row = ([label, path, unit]) => `| ${label} | ${formatValue(lookup(data, path), unit)} |`
  const lines = [
    `# Metrics: ${data.label} (${data.date})`,
    '',
    data.git?.measuredSha
      ? `Measured tree: committed snapshot \`${data.git.measuredSha}\` (harness run from \`${data.git.sha}\`).`
      : `Measured tree: working tree at \`${data.git?.sha}\`${data.git?.dirtyFiles ? ` + ${data.git.dirtyFiles} uncommitted files` : ''}.`,
    '',
  ]
  if (data.static) lines.push('## Static', '', '| Metric | Value |', '|---|---|', ...STATIC_ROWS.map(row), '')
  if (data.runtime) {
    lines.push(
      `## Runtime (medians, ${data.target === 'dev' ? 'real dev Firebase' : 'emulators'})`,
      '',
      '| Metric | Value |',
      '|---|---|',
      ...RUNTIME_ROWS.map(row),
      '',
    )
    lines.push('## Correctness (round trip in a fresh context)', '', '| Scenario | Result |', '|---|---|')
    for (const [id, r] of Object.entries(data.runtime.results))
      if (r && r.correctness)
        lines.push(`| ${id} | ${r.correctness}${r.status === 'failed' ? ` (scenario failed: ${r.error})` : ''} |`)
    lines.push('')
  }
  return lines.join('\n')
}
