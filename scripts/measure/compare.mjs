#!/usr/bin/env node
// Side-by-side runtime table for several metrics files (same rows as the per-file summary).
// Usage: node scripts/measure/compare.mjs <a.json> <b.json> [...] [--titles "A,B,..."]
import fs from 'node:fs/promises'
import { basename } from 'node:path'
import { RUNTIME_ROWS, formatValue, lookup } from './lib/report.mjs'

const argv = process.argv.slice(2)
const t = argv.indexOf('--titles')
const titles = t >= 0 ? argv.splice(t, 2)[1].split(',') : null
const files = await Promise.all(argv.map(async (f) => JSON.parse(await fs.readFile(f, 'utf8'))))
const heads = titles ?? argv.map((f) => basename(f, '.json'))
const lines = [`| Metric | ${heads.join(' | ')} |`, `|---|${heads.map(() => '---').join('|')}|`]
for (const [label, path, unit] of RUNTIME_ROWS)
  lines.push(`| ${label} | ${files.map((d) => formatValue(lookup(d, path), unit)).join(' | ')} |`)
console.log(lines.join('\n'))
