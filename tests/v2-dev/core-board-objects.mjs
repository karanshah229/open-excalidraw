// Read-only: head revision, versions and scene objects of TEST boards (orphan check).
import * as L from './core-lib.mjs'
for (const boardId of process.argv.slice(2)) {
  const head = await L.adminHead(boardId)
  const versions = await L.adminVersions(boardId)
  const objects = await L.adminObjects(boardId)
  const referenced = new Set([head.objectPath, ...versions.map((v) => v.objectPath)])
  const orphans = objects.filter((o) => !referenced.has(o.name))
  console.log(boardId.slice(0, 8), JSON.stringify({ head: head.revision, versions: versions.map((v) => `${v.id}:${v.keptBecause}`), objects: objects.length, orphans: orphans.map((o) => `${o.name.split('/').pop().slice(0, 12)} ${L.kb(o.size)}KB ${o.created.slice(11, 19)}`) }))
}
process.exit(0)
