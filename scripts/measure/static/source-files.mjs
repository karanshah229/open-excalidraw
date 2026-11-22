// Shared source-file discovery for the static metrics. Discovery is directory-based
// (not a fixed file list) so the same code measures the tree before and after the rework.
import fs from 'node:fs'
import path from 'node:path'
import { src } from '../lib/paths.mjs'

/** Production TypeScript roots. Tests and generated output are excluded. */
export const SOURCE_ROOTS = ['apps/whiteboard/src', 'functions/src', 'packages/storage/src', 'packages/mcp/src']

export const rel = (p) => path.relative(src(), p).split(path.sep).join('/')

function walk(dir) {
  if (!fs.existsSync(dir)) return []
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '__tests__') continue
      out.push(...walk(full))
    } else out.push(full)
  }
  return out
}

/** All files under the source roots (any extension), as absolute paths. */
export function sourceFiles() {
  return SOURCE_ROOTS.flatMap((r) => walk(src(r))).sort()
}

export const isTs = (f) => /\.(ts|tsx)$/.test(f) && !f.endsWith('.d.ts') && !/\.(test|spec)\.tsx?$/.test(f)

/**
 * Area of a file: the second path level below each root, e.g.
 *   apps/whiteboard/src/features/collaboration/x.ts -> app/features/collaboration
 *   apps/whiteboard/src/routes/board-editor.tsx     -> app/routes
 *   functions/src/board-scenes.ts                   -> functions
 */
export function areaOf(file) {
  const r = rel(file)
  if (r.startsWith('apps/whiteboard/src/')) {
    const parts = r.slice('apps/whiteboard/src/'.length).split('/')
    if (parts[0] === 'features' && parts.length > 2) return `app/features/${parts[1]}`
    return parts.length > 1 ? `app/${parts[0]}` : 'app/(root)'
  }
  if (r.startsWith('functions/src/')) return 'functions'
  if (r.startsWith('packages/')) return `packages/${r.split('/')[1]}`
  return 'other'
}
