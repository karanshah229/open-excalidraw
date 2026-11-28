#!/usr/bin/env node
// Prints the markdown tables for docs/rework/proof-report.md from a proof-summary JSON, so the
// numbers in the report are copied by a program, not by hand.
// Usage: node scripts/proof/report-tables.mjs docs/rework/metrics/proof-summary-<date>.json [group-regex]
import fs from 'node:fs'

const [file, filter = '.'] = process.argv.slice(2)
const summary = JSON.parse(fs.readFileSync(file, 'utf8'))
const re = new RegExp(filter)

const fmt = (v, unit) => {
  if (v === null || v === undefined) return '—'
  if (typeof v !== 'number') return String(v)
  if (unit === 'bytes') return v >= 1048576 ? `${(v / 1048576).toFixed(2)} MB` : `${Math.round(v / 1024)} KB`
  if (unit === 'ms') return v >= 10000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v).toLocaleString('en-US')} ms`
  if (Math.abs(v) < 1 && v !== 0) return v.toFixed(3)
  if (!Number.isInteger(v)) return v.toFixed(1)
  return v.toLocaleString('en-US') + (unit && unit !== '' ? ` ${unit}` : '')
}
const change = (r) => {
  if (r.verdict === 'same') return 'same'
  if (r.changePct === null) return r.old === r.new ? 'same' : '—'
  const s = `${r.changePct > 0 ? '+' : ''}${r.changePct.toFixed(0)} %`
  return r.verdict === 'better' ? `${s} (better)` : r.verdict === 'worse' ? `${s} (**worse**)` : s
}

const groups = [...new Set(summary.rows.map((r) => r.group))].filter((g) => re.test(g))
for (const g of groups) {
  const rows = summary.rows.filter((r) => r.group === g)
  console.log(`\n#### ${g}\n`)
  console.log(`Source: \`${rows[0].source.old}\` vs \`${rows[0].source.new}\`\n`)
  console.log('| Measure | Old core | New core | Change |')
  console.log('|---|---|---|---|')
  for (const r of rows) console.log(`| ${r.metric} | ${fmt(r.old, r.unit)} | ${fmt(r.new, r.unit)} | ${change(r)} |`)
}
