/**
 * migrateBoardToV2 with `create` (functions/src/v2/create-board.ts): a board created on a device
 * gets its missing project/board metadata, empty head, share policy and storage access from one
 * call, with the same checks firestore.rules apply to the owner's own writes. Also the plain
 * new-board path (metadata already in the cloud): one empty head, access published.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { bucket, db, functionsModule, rtdb, seedBoard, unique, v2 } from './helpers.mjs'

const { migrateBoardToV2 } = await v2('migrate')
const format = await v2('format')
const { refreshProjectStorageAccess, refreshStorageAccess } = await v2('storage-access')
const { publishBoardPolicy, syncPolicyView } = await functionsModule('project-access')

const call = (uid, data, email) =>
  migrateBoardToV2.run({ auth: { uid, token: email ? { email, email_verified: true } : {} }, data, rawRequest: {} })
const fails = (code) => (error) => {
  assert.equal(error.code, code, error.stack)
  return true
}
const listScenes = async (boardId) =>
  (await bucket.getFiles({ prefix: format.sceneObjectPrefix(boardId) }))[0].map((file) => file.name)

function fresh() {
  const ownerId = unique('owner')
  const projectId = unique('project')
  const boardId = unique('board')
  const now = new Date().toISOString()
  const project = { id: projectId, name: 'General', ownerId, members: [{ principalId: ownerId, role: 'owner' }], createdAt: now, updatedAt: now }
  const board = {
    id: boardId,
    projectId,
    name: 'Fresh',
    active: true,
    createdAt: now,
    updatedAt: now,
    syncStatus: 'synced',
    revision: 0,
    baseRevision: 0,
    syncAttempts: 0,
    nextSyncAt: null,
    lastSyncError: null,
    formatVersion: 1,
  }
  return { ownerId, projectId, boardId, project, board }
}

void describe('migrateBoardToV2 create (first open of a board created on a device)', () => {
  void test('missing project and board: metadata, empty head, policy and storage access in one call', async () => {
    const { ownerId, projectId, boardId, project, board } = fresh()
    const reply = await call(ownerId, { boardId, projectId, create: { project, board } })
    assert.equal(reply.metadata, 'created')
    assert.equal(reply.migrated, true)
    assert.equal(reply.source, 'none')
    assert.equal(reply.head.revision, 1)
    assert.equal(reply.head.elementCount, 0)
    assert.equal(reply.head.ownerId, ownerId)
    assert.equal(reply.head.projectId, projectId)
    const storedProject = (await db.doc(`users/${ownerId}/projects/${projectId}`).get()).data()
    assert.deepEqual(storedProject, project)
    const storedBoard = (await db.doc(`users/${ownerId}/projects/${projectId}/boards/${boardId}`).get()).data()
    assert.deepEqual(storedBoard, board)
    const head = (await db.doc(`sceneHeads/${boardId}`).get()).data()
    assert.equal(head.revision, 1)
    assert.equal(head.reason, 'migrate')
    assert.deepEqual(await listScenes(boardId), [head.objectPath])
    const policy = (await db.doc(`boardShares/${boardId}`).get()).data()
    assert.equal(policy.ownerId, ownerId)
    assert.equal(policy.projectId, projectId)
    assert.equal(policy.generalAccess, 'restricted')
    const access = (await db.doc(`storageAccess/${boardId}`).get()).data()
    assert.equal(access.ownerId, ownerId)
    assert.equal(access.live, true)
  })

  void test('existing project: only the board is created; a second call changes nothing', async () => {
    const { ownerId, projectId, boardId, project, board } = fresh()
    await db.doc(`users/${ownerId}/projects/${projectId}`).set({ ...project, name: 'Cloud name' })
    const first = await call(ownerId, { boardId, projectId, create: { project, board } })
    assert.equal(first.metadata, 'created')
    assert.equal((await db.doc(`users/${ownerId}/projects/${projectId}`).get()).data().name, 'Cloud name')
    const second = await call(ownerId, { boardId, projectId, create: { project, board: { ...board, name: 'Other' } } })
    assert.equal(second.metadata, 'present')
    assert.equal(second.migrated, false)
    assert.equal(second.head.objectPath, first.head.objectPath)
    assert.equal((await db.doc(`users/${ownerId}/projects/${projectId}/boards/${boardId}`).get()).data().name, 'Fresh')
    assert.equal((await listScenes(boardId)).length, 1)
  })

  void test('concurrent first-open calls: one head, one object', async () => {
    const { ownerId, projectId, boardId, project, board } = fresh()
    const replies = await Promise.all([
      call(ownerId, { boardId, projectId, create: { project, board } }),
      call(ownerId, { boardId, projectId, create: { project, board } }),
    ])
    assert.equal(replies[0].head.objectPath, replies[1].head.objectPath)
    assert.equal(replies.filter((reply) => reply.migrated).length, 1)
    assert.deepEqual(await listScenes(boardId), [replies[0].head.objectPath])
  })

  void test('the rules\' checks: own path only, owner-bound project, live parent, no scene, unused board id', async () => {
    const { ownerId, projectId, boardId, project, board } = fresh()
    // Someone else's project metadata cannot be written (the project must name the caller).
    await assert.rejects(call(unique('intruder'), { boardId, projectId, create: { project, board } }), fails('invalid-argument'))
    // A board carrying a scene, or not matching the call.
    await assert.rejects(call(ownerId, { boardId, projectId, create: { project, board: { ...board, scene: {} } } }), fails('invalid-argument'))
    await assert.rejects(call(ownerId, { boardId, projectId, create: { project, board: { ...board, id: 'x' } } }), fails('invalid-argument'))
    await assert.rejects(call(ownerId, { boardId, projectId, create: { project, board: { ...board, active: false } } }), fails('invalid-argument'))
    await assert.rejects(
      call(ownerId, { boardId, projectId, create: { project: { ...project, deletedAt: 'now' }, board } }),
      fails('invalid-argument'),
    )
    // A project the owner deleted (metadata or own project policy): nothing is written.
    await db.doc(`users/${ownerId}/projects/${projectId}`).set({ ...project, deletedAt: new Date().toISOString() })
    await assert.rejects(call(ownerId, { boardId, projectId, create: { project, board } }), fails('failed-precondition'))
    const other = fresh()
    await db.doc(`projectShares/${other.projectId}`).set({ ownerId: other.ownerId, deletedAt: new Date().toISOString() })
    await assert.rejects(
      call(other.ownerId, { boardId: other.boardId, projectId: other.projectId, create: { project: other.project, board: other.board } }),
      fails('failed-precondition'),
    )
    // A project policy someone else claimed under this id neither grants nor blocks.
    const claimed = fresh()
    await db.doc(`projectShares/${claimed.projectId}`).set({ ownerId: unique('claimer'), deletedAt: new Date().toISOString() })
    const claimedReply = await call(claimed.ownerId, {
      boardId: claimed.boardId,
      projectId: claimed.projectId,
      create: { project: claimed.project, board: claimed.board },
    })
    assert.equal(claimedReply.metadata, 'created')
    assert.equal((await db.doc(`users/${ownerId}/projects/${projectId}/boards/${boardId}`).get()).exists, false)
    assert.equal(
      (await db.doc(`users/${other.ownerId}/projects/${other.projectId}/boards/${other.boardId}`).get()).exists,
      false,
    )
    // A board id already used by another owner's board is never claimed.
    const used = await seedBoard()
    const intruder = fresh()
    await assert.rejects(
      call(intruder.ownerId, {
        boardId: used.boardId,
        projectId: intruder.projectId,
        create: { project: intruder.project, board: { ...intruder.board, id: used.boardId } },
      }),
      fails('permission-denied'),
    )
    assert.equal((await db.doc(`users/${intruder.ownerId}/projects/${intruder.projectId}/boards/${used.boardId}`).get()).exists, false)
    assert.equal((await db.doc(`sceneHeads/${used.boardId}`).get()).exists, false)
  })

  void test('without create, a new board whose metadata is in the cloud gets its empty head and policy', async () => {
    const { ownerId, projectId, boardId } = await seedBoard({ shared: false })
    const reply = await call(ownerId, { boardId, projectId })
    assert.equal(reply.metadata, undefined)
    assert.equal(reply.migrated, true)
    assert.equal(reply.source, 'none')
    assert.equal((await db.doc(`boardShares/${boardId}`).get()).data().ownerId, ownerId)
    assert.equal((await db.doc(`storageAccess/${boardId}`).get()).data().live, true)
    // Someone else may not create it.
    const other = await seedBoard({ shared: false })
    await assert.rejects(call(unique('stranger'), { boardId: other.boardId, projectId: other.projectId }), fails('permission-denied'))
    assert.equal((await db.doc(`sceneHeads/${other.boardId}`).get()).exists, false)
  })
})

/**
 * The call publishes a board it creates in the creating transaction (create-board.ts). It used to
 * publish afterwards, racing the publishProjectBoard trigger fired by the board write: both ran the
 * policy transaction, one aborted and retried with backoff (2-4 s on the first save).
 */
void describe('migrateBoardToV2 create: the new board is published in the creating transaction', () => {
  /** Each transaction's attempts, by the function that ran it (this process shares the Admin app). */
  function countTransactions(onCommitted = () => {}) {
    const original = db.runTransaction
    const runs = []
    db.runTransaction = function (fn, options) {
      const name = /at (?:async )?(\w+)/.exec(new Error().stack.split('\n')[2] ?? '')?.[1] ?? '?'
      const run = { name, attempts: 0 }
      runs.push(run)
      const counted = (tx) => {
        run.attempts++
        return fn(tx)
      }
      return original.call(this, counted, options).then((result) => {
        onCommitted(name, result)
        return result
      })
    }
    return { runs, restore: () => (db.runTransaction = original) }
  }
  const updateTimes = async (boardId) =>
    Promise.all(
      [`boardShares/${boardId}`, `boardShareViews/${boardId}`, `storageAccess/${boardId}`].map(
        async (path) => (await db.doc(path).get()).updateTime?.toMillis() ?? null,
      ),
    )

  void test('the triggers racing the call (fired the moment the board is written) abort nothing and write nothing', async () => {
    const { ownerId, projectId, boardId, project, board } = fresh()
    const triggers = []
    // What the board, policy and head writes fire, started as soon as the creating transaction
    // commits (earlier than a real trigger can), twice (triggers are delivered at least once).
    const counter = countTransactions((name, result) => {
      if (name !== 'ensureFirstOpenMetadata' || result?.status !== 'created') return
      for (let i = 0; i < 2; i++)
        triggers.push(
          publishBoardPolicy(ownerId, projectId, boardId),
          syncPolicyView('board', boardId),
          refreshStorageAccess(boardId),
        )
    })
    let reply
    try {
      reply = await call(ownerId, { boardId, projectId, create: { project, board } })
      await Promise.all(triggers)
    } finally {
      counter.restore()
    }
    assert.equal(reply.metadata, 'created')
    assert.equal(triggers.length, 6)
    assert.deepEqual(
      counter.runs.filter((run) => run.attempts !== 1),
      [],
      'no transaction aborted and retried',
    )
    assert.equal(counter.runs.filter((run) => run.name === 'publishBoardPolicy').length, 2, 'only the triggers ran it')
    const policy = (await db.doc(`boardShares/${boardId}`).get()).data()
    assert.equal(policy.accessRevision, 1)
    assert.equal(policy.ownerId, ownerId)
    assert.equal(policy.projectId, projectId)
    assert.equal(policy.boardName, board.name)
    assert.equal(policy.generalAccess, 'restricted')
    assert.equal(policy.inheritProjectAccess, true)
    const view = (await db.doc(`boardShareViews/${boardId}`).get()).data()
    assert.equal(view.ownerId, ownerId)
    assert.equal(view.boardName, board.name)
    assert.equal(view.collaborators, undefined, 'the view stays PII-free')
    const access = (await db.doc(`storageAccess/${boardId}`).get()).data()
    assert.equal(access.live, true)
    assert.equal(access.ownerId, ownerId)
    const mirror = (await rtdb.ref(`boardAccess/${boardId}`).get()).val()
    assert.equal(mirror.ownerId, ownerId)
    assert.equal(mirror.blocked, false)
  })

  void test('idempotent: a second call, the triggers and a refresh change nothing', async () => {
    const { ownerId, projectId, boardId, project, board } = fresh()
    const first = await call(ownerId, { boardId, projectId, create: { project, board } })
    assert.equal(first.metadata, 'created')
    const before = await updateTimes(boardId)
    assert.ok(
      before.every((time) => time !== null),
      'policy, view and storage access exist',
    )
    const second = await call(ownerId, { boardId, projectId, create: { project, board } })
    assert.equal(second.metadata, 'present')
    assert.equal(second.head.objectPath, first.head.objectPath)
    await publishBoardPolicy(ownerId, projectId, boardId)
    await syncPolicyView('board', boardId)
    await refreshStorageAccess(boardId)
    assert.deepEqual(await updateTimes(boardId), before)
    assert.equal((await db.doc(`boardShares/${boardId}`).get()).data().accessRevision, 1)
  })

  void test('a deleted project gets no policy, view or storage access', async () => {
    const { ownerId, projectId, boardId, project, board } = fresh()
    await db.doc(`users/${ownerId}/projects/${projectId}`).set({ ...project, deletedAt: new Date().toISOString() })
    await assert.rejects(
      call(ownerId, { boardId, projectId, create: { project, board } }),
      fails('failed-precondition'),
    )
    const other = fresh()
    await db
      .doc(`projectShares/${other.projectId}`)
      .set({ ownerId: other.ownerId, deletedAt: new Date().toISOString() })
    await assert.rejects(
      call(other.ownerId, {
        boardId: other.boardId,
        projectId: other.projectId,
        create: { project: other.project, board: other.board },
      }),
      fails('failed-precondition'),
    )
    for (const id of [boardId, other.boardId]) assert.deepEqual(await updateTimes(id), [null, null, null])
  })

  void test('a project deleted while the call runs: nothing is written, or the board closes like any board of the project', async () => {
    const outcomes = new Set()
    for (let i = 0; i < 6; i++) {
      const { ownerId, projectId, boardId, project, board } = fresh()
      await db.doc(`users/${ownerId}/projects/${projectId}`).set(project)
      const deletedAt = new Date().toISOString()
      // The deletion's writes (manageProject delete): project policy, then private project document.
      const deletion = async () => {
        await new Promise((resolve) => setTimeout(resolve, i * 15))
        await db.doc(`projectShares/${projectId}`).set({ ownerId, projectId, deletedAt })
        await db.doc(`users/${ownerId}/projects/${projectId}`).update({ deletedAt, updatedAt: deletedAt })
      }
      const [result] = await Promise.allSettled([
        call(ownerId, { boardId, projectId, create: { project, board } }),
        deletion(),
      ])
      if (result.status === 'rejected') {
        assert.equal(result.reason.code, 'failed-precondition', result.reason.stack)
        assert.equal((await db.doc(`users/${ownerId}/projects/${projectId}/boards/${boardId}`).get()).exists, false)
        assert.deepEqual(await updateTimes(boardId), [null, null, null])
        outcomes.add('refused')
        continue
      }
      // The transaction saw a live project, so the deletion came after it: the deletion's triggers
      // (project metadata and project policy writes) close the board like any board of the project.
      outcomes.add('created')
      await refreshProjectStorageAccess(projectId, [ownerId])
      assert.equal((await db.doc(`storageAccess/${boardId}`).get()).data().live, false)
      await refreshStorageAccess(boardId)
      assert.equal((await db.doc(`storageAccess/${boardId}`).get()).data().live, false)
      assert.equal((await db.doc(`boardShares/${boardId}`).get()).data().projectId, projectId)
    }
    console.log(`deleted-project race outcomes: ${[...outcomes].join(', ')}`)
  })

  void test('a project policy someone else claimed neither names the owner nor grants access', async () => {
    const { ownerId, projectId, boardId, project, board } = fresh()
    await db.doc(`projectShares/${projectId}`).set({
      ownerId: unique('claimer'),
      projectId,
      ownerName: 'Mallory',
      generalAccess: 'anyone_with_link',
      generalRole: 'editor',
      invitedEmails: ['mallory@example.com'],
      collaborators: { 'mallory@example.com': { role: 'editor' } },
    })
    const reply = await call(ownerId, { boardId, projectId, create: { project, board } })
    assert.equal(reply.metadata, 'created')
    const policy = (await db.doc(`boardShares/${boardId}`).get()).data()
    assert.notEqual(policy.ownerName, 'Mallory')
    assert.equal(policy.ownerId, ownerId)
    assert.notEqual((await db.doc(`boardShareViews/${boardId}`).get()).data().ownerName, 'Mallory')
    const access = (await db.doc(`storageAccess/${boardId}`).get()).data()
    assert.equal(access.live, true)
    assert.equal(access.publicRead, false)
    assert.equal(access.publicWrite, false)
    assert.deepEqual(access.readerEmails, [])
    assert.deepEqual(access.editorEmails, [])
  })
})
