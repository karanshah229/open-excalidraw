// Dependency counts: declared per workspace package, and resolved packages in the lockfile.
import fs from 'node:fs'
import { src } from '../lib/paths.mjs'

const MANIFESTS = [
  'package.json',
  'apps/whiteboard/package.json',
  'functions/package.json',
  'packages/storage/package.json',
  'packages/mcp/package.json',
]

export function measureDeps() {
  const declared = {}
  for (const file of MANIFESTS) {
    const path = src(file)
    if (!fs.existsSync(path)) continue
    const pkg = JSON.parse(fs.readFileSync(path, 'utf8'))
    declared[pkg.name || file] = {
      dependencies: Object.keys(pkg.dependencies || {}).length,
      devDependencies: Object.keys(pkg.devDependencies || {}).length,
    }
  }
  // pnpm-lock.yaml: every resolved package version is a two-space-indented key under `packages:`.
  let lockfilePackages = 'n/a'
  const lockPath = src('pnpm-lock.yaml')
  if (fs.existsSync(lockPath)) {
    // git archive on Windows may check files out with CRLF line endings.
    const lock = fs.readFileSync(lockPath, 'utf8').replace(/\r\n/g, '\n')
    const start = lock.indexOf('\npackages:\n')
    const end = lock.indexOf('\nsnapshots:\n')
    if (start >= 0) {
      const section = lock.slice(start, end > start ? end : undefined)
      lockfilePackages = section.split('\n').filter((l) => /^ {2}\S.*:$/.test(l)).length
    }
  }
  const totals = Object.values(declared).reduce(
    (t, d) => ({
      dependencies: t.dependencies + d.dependencies,
      devDependencies: t.devDependencies + d.devDependencies,
    }),
    { dependencies: 0, devDependencies: 0 },
  )
  return { declared, totals, lockfilePackages }
}
