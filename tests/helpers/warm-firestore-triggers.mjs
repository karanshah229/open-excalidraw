// Boots one functions-emulator worker for every Firestore trigger before a suite starts.
//
// Why: the Firestore emulator (cloud-firestore-emulator 1.22) publishes trigger events from a
// ThreadPoolExecutor(core 0, max 4, unbounded queue), which only ever runs one thread, and each
// publish waits for the function to finish (20 s read timeout). The functions emulator starts a
// separate Node worker per trigger the first time it fires, about 3 s each on Windows. So the
// first write that fans out into several triggers queues their cold starts one after another:
// the projects E2E's first board alone queued ~7 of them (~25 s), and a later step's 10 s wait
// for a trigger effect ran out while its events were still waiting their turn. Workers are kept
// for the whole emulator run, so warming each trigger once makes every later event take
// milliseconds instead of seconds.
//
// The fixture lives under its own owner and ids and is left in place (deleting it would queue
// another round of events at the start of the suite).

const ownerId = 'warmup-trigger-owner'
const projectId = 'warmup-trigger-project'
const boardId = 'warmup-trigger-board'

async function waitFor(check, label, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error(`Firestore trigger warm-up timed out: ${label}`)
}

/**
 * Fires every Firestore trigger in functions/src once and waits until the emulator's event queue
 * has drained past them. `db` and `rtdb` are Admin SDK Firestore and Database instances.
 */
export async function warmFirestoreTriggers(db, rtdb, { timeoutMs = 120000 } = {}) {
  const started = Date.now()
  const now = new Date().toISOString()
  const mirrorVersion = async () => Number((await rtdb.ref(`boardAccess/${boardId}`).get()).val()?.version ?? -1)
  // checkpointSceneHead
  await db.doc(`sceneHeads/${boardId}`).set({ ownerId, projectId, revision: 0, reason: 'warmup', updatedAt: now })
  // syncProjectShareView, mirrorProjectAccess, revokeProjectTokensOnAccessChange
  await db.doc(`projectShares/${projectId}`).set({
    ownerId,
    name: 'Trigger warm-up',
    generalAccess: 'restricted',
    generalRole: 'viewer',
    collaborators: {},
    invitedEmails: [],
    accessRevision: 1,
    pending: false,
    createdAt: now,
    updatedAt: now,
  })
  // claimProjectOnCreate, refreshProjectStorageAccessOnProjectWrite
  const project = db.doc(`users/${ownerId}/projects/${projectId}`)
  await project.set({ id: projectId, name: 'Trigger warm-up', ownerId, createdAt: now, updatedAt: now })
  // publishProjectBoard
  await project.collection('boards').doc(boardId).set({
    id: boardId,
    projectId,
    name: 'Trigger warm-up',
    active: true,
    createdAt: now,
    updatedAt: now,
  })
  // mirrorBoardAccessToRtdb, syncBoardShareView, revokeBoardTokensOnAccessChange
  const policy = db.doc(`boardShares/${boardId}`)
  await policy.set({
    boardId,
    projectId,
    ownerId,
    boardName: 'Trigger warm-up',
    generalAccess: 'restricted',
    generalRole: 'viewer',
    collaborators: {},
    invitedEmails: [],
    inheritProjectAccess: true,
    accessRevision: 1,
    pending: false,
    createdAt: now,
    updatedAt: now,
  })
  await waitFor(async () => (await mirrorVersion()) >= 3, 'first board policy mirrored', timeoutMs)
  // The three boardShares triggers run in any order, so the mirror above can come before the
  // other two cold starts. Events are delivered first in, first out: once this second revision
  // is mirrored, every earlier event (and so every cold start) is done.
  await policy.update({ accessRevision: 2 })
  await waitFor(async () => (await mirrorVersion()) >= 5, 'queue drained past the warm-up events', timeoutMs)
  return { durationMs: Date.now() - started }
}
