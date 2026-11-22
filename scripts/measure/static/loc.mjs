// Source lines by area: total lines, and code lines (non-blank, non-comment-only).
import fs from 'node:fs'
import path from 'node:path'
import { sourceFiles, areaOf, rel } from './source-files.mjs'

const COUNTED = /\.(ts|tsx|css|js|mjs)$/

function countLines(text) {
  const lines = text.split(/\r?\n/)
  if (lines.at(-1) === '') lines.pop()
  let code = 0
  let inBlock = false
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    if (inBlock) {
      if (line.includes('*/')) inBlock = false
      continue
    }
    if (line.startsWith('//')) continue
    if (line.startsWith('/*')) {
      if (!line.includes('*/')) inBlock = true
      continue
    }
    code++
  }
  return { lines: lines.length, code }
}

export function measureLoc() {
  const areas = {}
  const byExt = {}
  const largest = []
  let files = 0
  for (const file of sourceFiles()) {
    if (!COUNTED.test(file) || file.endsWith('.d.ts')) continue
    const { lines, code } = countLines(fs.readFileSync(file, 'utf8'))
    const area = areaOf(file)
    const ext = path.extname(file).slice(1)
    areas[area] ??= { files: 0, lines: 0, code: 0 }
    areas[area].files++
    areas[area].lines += lines
    areas[area].code += code
    byExt[ext] ??= { files: 0, lines: 0 }
    byExt[ext].files++
    byExt[ext].lines += lines
    largest.push({ file: rel(file), lines })
    files++
  }
  const sorted = Object.fromEntries(Object.entries(areas).sort((a, b) => b[1].lines - a[1].lines))
  const total = Object.values(areas).reduce(
    (t, a) => ({ files: t.files + a.files, lines: t.lines + a.lines, code: t.code + a.code }),
    { files: 0, lines: 0, code: 0 },
  )
  return {
    total,
    byArea: sorted,
    byExtension: byExt,
    largestFiles: largest.sort((a, b) => b.lines - a.lines).slice(0, 15),
    filesCounted: files,
  }
}
