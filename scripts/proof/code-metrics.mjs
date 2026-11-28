#!/usr/bin/env node
// Independent cross-check of SonarQube's size and complexity numbers, with the measure
// harness's own TypeScript-compiler-based counter (scripts/measure/static), split into the
// same scopes as the SonarQube projects (scripts/proof/scopes.mjs). Static only: no
// emulators, no build.
//
// Usage: node scripts/proof/code-metrics.mjs --label old --ref aa5fa0b
//        node scripts/proof/code-metrics.mjs --label new            (working tree)
// Output: docs/rework/metrics/proof-code-<label>-<date>.json
import fs from 'node:fs'
import { parseArgs, selectSource, today, writeProofJson } from './lib/common.mjs'
import { inCore, CORE_PATTERNS } from './scopes.mjs'
import { percentile, median } from '../measure/lib/stats.mjs'

const args = parseArgs(process.argv.slice(2), { label: '', ref: '' })
if (!args.label) throw new Error('--label is required')
const sourceInfo = await selectSource(args.ref || null)
const { functionComplexities } = await import('../measure/static/complexity.mjs')
const { sourceFiles, isTs, rel } = await import('../measure/static/source-files.mjs')

function lineStats(files) {
  let lines = 0
  let code = 0
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8').split(/\r?\n/)
    lines += text.length
    let inBlock = false
    for (const raw of text) {
      const l = raw.trim()
      if (inBlock) {
        if (l.includes('*/')) inBlock = false
        continue
      }
      if (!l || l.startsWith('//')) continue
      if (l.startsWith('/*')) {
        if (!l.includes('*/')) inBlock = true
        continue
      }
      code++
    }
  }
  return { files: files.length, lines, codeLines: code }
}

function scope(files, functions) {
  const scores = functions.map((f) => f.complexity)
  const perFile = {}
  for (const f of functions) perFile[f.file] = (perFile[f.file] ?? 0) + f.complexity
  return {
    ...lineStats(files),
    functions: functions.length,
    cyclomaticTotal: scores.reduce((a, b) => a + b, 0),
    cyclomaticMedian: median(scores),
    cyclomaticP95: percentile(scores, 95),
    cyclomaticMax: scores.length ? Math.max(...scores) : null,
    functionsOver10: scores.filter((s) => s > 10).length,
    functionsOver20: scores.filter((s) => s > 20).length,
    functionsOver50: scores.filter((s) => s > 50).length,
    topFunctions: [...functions].sort((a, b) => b.complexity - a.complexity).slice(0, 20),
    topFiles: Object.entries(perFile)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 15)
      .map(([file, complexity]) => ({ file, complexity })),
  }
}

const files = sourceFiles().filter(isTs)
const functions = functionComplexities()
const coreFiles = files.filter((f) => inCore(rel(f)))
const out = {
  kind: 'proof-code',
  label: args.label,
  date: today(),
  ...sourceInfo,
  method:
    'TypeScript compiler API (scripts/measure/static/complexity.mjs): cyclomatic complexity = 1 + if, ?:, loops, case, catch, &&, ||, ?? per function, nested functions counted separately. Production .ts/.tsx under the four source roots; tests and .d.ts excluded.',
  corePatterns: CORE_PATTERNS,
  whole: scope(files, functions),
  core: scope(
    coreFiles,
    functions.filter((f) => inCore(f.file)),
  ),
  coreFileList: coreFiles.map(rel),
}
const file = await writeProofJson(`proof-code-${args.label}-${out.date}.json`, out)
console.log(
  `whole: ${out.whole.codeLines} code lines, ${out.whole.functions} functions, cyclomatic ${out.whole.cyclomaticTotal}; core: ${out.core.files} files, ${out.core.codeLines} code lines, cyclomatic ${out.core.cyclomaticTotal}, max ${out.core.cyclomaticMax}`,
)
console.log(`Wrote ${file}`)
process.exit(0)
