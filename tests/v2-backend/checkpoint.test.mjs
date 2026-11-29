/** Checkpoint trigger core (processHeadWrite): keep/delete decisions, idempotency, safety guards. */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { db, element, headDoc, imageElement, MINUTE, objectExists, putSceneObject, seedBoard, v2 } from './helpers.mjs'

const { decideKeepPrevious, processHeadWrite } = await v2('checkpoint-trigger')
const format = await v2('format')

void test('decideKeepPrevious policy (ADR 008 §2.2)', () => {
  const T = 1_000_000_000
  const base = { beforeReason: 'edit', afterReason: 'edit', afterUpdatedAtMs: T, latestVersionCreatedAtMs: T - MINUTE }
  assert.equal(decideKeepPrevious(base), null, 'recent checkpoint -> delete')
  assert.equal(decideKeepPrevious({ ...base, latestVersionCreatedAtMs: T - 5 * MINUTE }), 'interval', 'exactly 5 min -> keep')
  assert.equal(decideKeepPrevious({ ...base, latestVersionCreatedAtMs: null }), 'first')
  for (const reason of ['restore', 'import', 'named']) assert.equal(decideKeepPrevious({ ...base, afterReason: reason }), reason)
  assert.equal(decideKeepPrevious({ ...base, beforeReason: 'named' }), 'named', 'a named object is never discarded')
  assert.equal(decideKeepPrevious({ ...base, beforeReason: 'migrate' }), 'migrated', 'the migration baseline is kept')
  assert.equal(decideKeepPrevious({ ...base, afterUpdatedAtMs: NaN }), 'interval', 'unknown time keeps')
  assert.equal(decideKeepPrevious({ ...base, afterReason: 'bogus' }), null, 'unknown reason counts as edit')
  // Delta saves: a compaction is an ordinary edit on either side.
  assert.equal(decideKeepPrevious({ ...base, afterReason: 'compact' }), null, 'compaction within 5 minutes -> delete')
  assert.equal(decideKeepPrevious({ ...base, beforeReason: 'compact' }), null)
  assert.equal(decideKeepPrevious({ ...base, afterReason: 'compact', latestVersionCreatedAtMs: T - 5 * MINUTE }), 'interval')
  assert.equal(decideKeepPrevious({ ...base, afterReason: 'compact', latestVersionCreatedAtMs: null }), 'first')
  assert.equal(decideKeepPrevious({ ...base, beforeReason: 'compact', afterReason: 'restore' }), 'restore')
})

void describe('processHeadWrite', () => {
  void test('a sequence of saves keeps checkpoints every 5 minutes and deletes the rest', async () => {
    const board = await seedBoard()
    const T0 = Date.UTC(2026, 10, 1, 10, 0, 0)
    const heads = []
    const save = async (revision, minutes, extra = {}, elements = [element(`e${revision}`)]) => {
      const object = await putSceneObject(board.boardId, revision, { elements, files: extra.files })
      const head = headDoc({ ...board, revision, object, updatedAtMs: T0 + minutes * MINUTE, ...extra })
      heads[revision] = head
      await db.doc(format.sceneHeadPath(board.boardId)).set(head)
      return head
    }
    const version = async (revision) => (await db.doc(format.sceneVersionPath(board.boardId, revision)).get()).data()

    await save(1, 0, { files: { img1: { id: 'img1', mimeType: 'image/png' } } }, [imageElement('i1', 'img1')])
    assert.deepEqual(await processHeadWrite(board.boardId, undefined, heads[1]), { previous: 'none' }, 'create')
    await save(2, 1)
    let outcome = await processHeadWrite(board.boardId, heads[1], heads[2])
    assert.equal(outcome.previous, 'kept')
    assert.equal(outcome.keptBecause, 'first')
    const v1 = await version(1)
    assert.equal(v1.objectPath, heads[1].objectPath)
    assert.deepEqual(v1.fileIds, ['img1'], 'file ids come from the object')
    assert.equal(v1.sha256, heads[1].sha256)
    assert.equal(v1.createdAt.toMillis(), T0, 'createdAt is when the content was written')
    assert.equal(v1.expiresAt.toMillis(), T0 + format.VERSION_TTL_MS)
    assert.equal(v1.label, null)
    assert.ok(await objectExists(heads[1].objectPath))

    await save(3, 2)
    outcome = await processHeadWrite(board.boardId, heads[2], heads[3])
    assert.equal(outcome.previous, 'deleted', '2 minutes after the last checkpoint')
    assert.equal(await objectExists(heads[2].objectPath), false)
    assert.equal(await version(2), undefined)

    // Retries (at-least-once delivery) are no-ops.
    assert.equal((await processHeadWrite(board.boardId, heads[1], heads[2])).previous, 'already-version')
    assert.equal((await processHeadWrite(board.boardId, heads[2], heads[3])).previous, 'already-deleted')
    assert.equal(await version(2), undefined, 'a retry after delete never creates a version for a missing object')

    await save(4, 5)
    outcome = await processHeadWrite(board.boardId, heads[3], heads[4])
    assert.equal(outcome.keptBecause, 'interval', '5 minutes after the last checkpoint (created at T0)')
    assert.ok(await version(3))

    await save(5, 6, { reason: 'restore' })
    outcome = await processHeadWrite(board.boardId, heads[4], heads[5])
    assert.equal(outcome.keptBecause, 'restore', 'the pre-restore state is always kept')

    await save(6, 6.5, { reason: 'named', label: 'Milestone' })
    outcome = await processHeadWrite(board.boardId, heads[5], heads[6])
    assert.equal(outcome.named, 'created', 'a named write is listed immediately')
    assert.equal(outcome.keptBecause, 'named')
    const named = await version(6)
    assert.equal(named.label, 'Milestone')
    assert.equal(named.expiresAt, null, 'named versions never expire')
    assert.equal(named.keptBecause, 'named')

    await save(7, 7)
    outcome = await processHeadWrite(board.boardId, heads[6], heads[7])
    assert.equal(outcome.previous, 'already-version', 'the named object is kept')
    assert.ok(await objectExists(heads[6].objectPath))

    // Metadata-only write (same object) changes nothing.
    assert.equal((await processHeadWrite(board.boardId, heads[7], { ...heads[7], elementCount: 9 })).previous, 'unchanged')
  })

  void test('compaction heads keep the 5-minute version cadence (delta saves §4.9)', async () => {
    const board = await seedBoard()
    const T0 = Date.UTC(2026, 10, 6, 10)
    const heads = []
    const write = async (revision, minutes, reason) => {
      const object = await putSceneObject(board.boardId, revision, { elements: [element(`c${revision}`)] })
      heads[revision] = { ...headDoc({ ...board, revision, object, updatedAtMs: T0 + minutes * MINUTE, reason }), formatVersion: 3, foldedCount: reason === 'compact' ? 64 : 0, foldedThrough: null }
      await db.doc(format.sceneHeadPath(board.boardId)).set(heads[revision])
      return revision > 1 ? processHeadWrite(board.boardId, heads[revision - 1], heads[revision]) : null
    }
    const kept = async (revision) => (await db.doc(format.sceneVersionPath(board.boardId, revision)).get()).data()
    await write(1, 0, 'edit')
    assert.equal((await write(2, 2, 'compact')).keptBecause, 'first')
    assert.equal((await write(3, 4, 'compact')).previous, 'deleted', 'compaction 2 minutes after the last version')
    assert.equal(await objectExists(heads[2].objectPath), false)
    assert.equal((await write(4, 7, 'compact')).keptBecause, 'interval', '5 minutes after version 1')
    const version3 = await kept(3)
    assert.equal(version3.reason, 'compact', 'the version records the write that produced it')
    assert.equal(version3.formatVersion, 2, 'version documents describe scene objects (format 2)')
    assert.ok(version3.expiresAt, 'an automatic version expires')
    assert.equal((await write(5, 8, 'restore')).keptBecause, 'restore', 'a restore after a compaction keeps the compacted base')
    assert.equal((await write(6, 9, 'compact')).previous, 'deleted', 'a compaction replacing the restored state within 5 minutes')
  })

  void test('concurrent duplicate deliveries create one version and do not fail', async () => {
    const board = await seedBoard()
    const T0 = Date.UTC(2026, 10, 2)
    const o1 = await putSceneObject(board.boardId, 1, { elements: [element('a')] })
    const o2 = await putSceneObject(board.boardId, 2, { elements: [element('b')] })
    const h1 = headDoc({ ...board, revision: 1, object: o1, updatedAtMs: T0 })
    const h2 = headDoc({ ...board, revision: 2, object: o2, updatedAtMs: T0 + MINUTE })
    await db.doc(format.sceneHeadPath(board.boardId)).set(h2)
    const results = await Promise.all([1, 2, 3, 4].map(() => processHeadWrite(board.boardId, h1, h2)))
    assert.ok(results.every((result) => ['kept', 'already-version'].includes(result.previous)), JSON.stringify(results))
    assert.equal((await db.collection(format.sceneVersionsPath(board.boardId)).get()).size, 1)
  })

  void test('never deletes the object the current head points at (stale event)', async () => {
    const board = await seedBoard()
    const T0 = Date.UTC(2026, 10, 3)
    const o1 = await putSceneObject(board.boardId, 1, { elements: [element('a')] })
    const o2 = await putSceneObject(board.boardId, 2, { elements: [element('b')] })
    const o3 = await putSceneObject(board.boardId, 3, { elements: [element('c')] })
    // A recent checkpoint exists, so the policy says "delete".
    await db.doc(format.sceneVersionPath(board.boardId, 1)).set({ revision: 1, objectPath: o1.path, createdAt: headDoc({ ...board, revision: 1, object: o1, updatedAtMs: T0 }).updatedAt })
    const h2 = headDoc({ ...board, revision: 2, object: o2, updatedAtMs: T0 + MINUTE })
    const h3 = headDoc({ ...board, revision: 3, object: o3, updatedAtMs: T0 + 2 * MINUTE })
    // The stored head still points at o2 (e.g. the event is replayed against older state).
    await db.doc(format.sceneHeadPath(board.boardId)).set(h2)
    assert.equal((await processHeadWrite(board.boardId, h2, h3)).previous, 'protected-current-head')
    assert.ok(await objectExists(o2.path))
  })

  void test('never deletes an object referenced by any version', async () => {
    const board = await seedBoard()
    const T0 = Date.UTC(2026, 10, 4)
    const shared = await putSceneObject(board.boardId, 2, { elements: [element('a')] })
    const o3 = await putSceneObject(board.boardId, 3, { elements: [element('b')] })
    // A different version id (e.g. migrated) references the same object.
    await db.doc(format.sceneVersionPath(board.boardId, 1)).set({ revision: 1, objectPath: shared.path, createdAt: headDoc({ ...board, revision: 1, object: shared, updatedAtMs: T0 }).updatedAt })
    const h2 = headDoc({ ...board, revision: 2, object: shared, updatedAtMs: T0 + MINUTE })
    const h3 = headDoc({ ...board, revision: 3, object: o3, updatedAtMs: T0 + 2 * MINUTE })
    await db.doc(format.sceneHeadPath(board.boardId)).set(h3)
    assert.equal((await processHeadWrite(board.boardId, h2, h3)).previous, 'protected-by-version')
    assert.ok(await objectExists(shared.path))
  })

  void test('ignores object paths of other boards and handles missing or corrupt objects', async () => {
    const board = await seedBoard()
    const other = await seedBoard()
    const T0 = Date.UTC(2026, 10, 5)
    const foreign = await putSceneObject(other.boardId, 1, { elements: [element('x')] })
    const o2 = await putSceneObject(board.boardId, 2, { elements: [element('b')] })
    const h1 = { ...headDoc({ ...board, revision: 1, object: o2, updatedAtMs: T0 }), objectPath: foreign.path }
    const h2 = headDoc({ ...board, revision: 2, object: o2, updatedAtMs: T0 + 10 * MINUTE })
    assert.equal((await processHeadWrite(board.boardId, h1, h2)).previous, 'invalid-path')
    assert.ok(await objectExists(foreign.path), 'another board object is never touched')

    // Missing previous object: no version is created.
    const missing = { ...headDoc({ ...board, revision: 1, object: o2, updatedAtMs: T0 }), objectPath: format.sceneObjectPath(board.boardId, 1, '00000000-dead') }
    assert.equal((await processHeadWrite(board.boardId, missing, h2)).previous, 'kept-missing-object')
    assert.equal((await db.doc(format.sceneVersionPath(board.boardId, 1)).get()).exists, false)

    // Corrupt previous object: kept (bytes preserved) with unknown file ids.
    const corrupt = await putSceneObject(board.boardId, 3, null, { raw: new Uint8Array([1, 2, 3, 4]) })
    const h3 = headDoc({ ...board, revision: 3, object: corrupt, updatedAtMs: T0 + 20 * MINUTE })
    const h4 = headDoc({ ...board, revision: 4, object: o2, updatedAtMs: T0 + 30 * MINUTE })
    assert.equal((await processHeadWrite(board.boardId, h3, h4)).previous, 'kept')
    assert.equal((await db.doc(format.sceneVersionPath(board.boardId, 3)).get()).data().fileIds, null)
  })
})
