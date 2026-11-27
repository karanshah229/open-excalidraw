// Read-only: version distribution of elements in a TEST board's head (re-versioning check).
import * as L from './core-lib.mjs'
const boardId = process.argv[2]
const { object } = await L.adminHeadScene(boardId)
const groups = {}
for (const e of object.elements) {
  const g = `${e.id.startsWith('shared') ? 'shared' : 'created'}-${e.type}`
  ;(groups[g] ??= []).push(e.version)
}
for (const [g, v] of Object.entries(groups)) {
  v.sort((a, b) => a - b)
  console.log(g, JSON.stringify({ n: v.length, min: v[0], p50: v[v.length >> 1], p90: v[Math.floor(v.length * 0.9)], max: v.at(-1) }))
}
process.exit(0)
