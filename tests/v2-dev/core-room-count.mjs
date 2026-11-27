// Read-only: room record counts and sizes for TEST boards (shallow REST read + sessions).
import * as L from './core-lib.mjs'
import { devAdmin } from './dev-env.mjs'
for (const boardId of process.argv.slice(2)) {
  await L.adminHead(boardId) // refuses non-test boards
  const rtdb = devAdmin().rtdb
  const sessions = (await rtdb.ref(`rooms/${boardId}/sessions`).get()).val() ?? {}
  const presence = (await rtdb.ref(`rooms/${boardId}/presence`).get()).val() ?? {}
  const elements = (await rtdb.ref(`rooms/${boardId}/elements`).get()).val() ?? {}
  const chars = Object.values(elements).reduce((t, r) => t + (r.data?.length ?? 0), 0)
  console.log(boardId, JSON.stringify({ sessions: Object.keys(sessions).length, presence: Object.keys(presence).length, elementRecords: Object.keys(elements).length, dataMB: L.mb(chars) }))
}
process.exit(0)
