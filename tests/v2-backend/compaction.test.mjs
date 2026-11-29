/**
 * Delta compaction (functions/src/v2/compact.ts; docs/rework/delta-saves-design.md §2.3, §4.2, §6.2):
 * thresholds, the head commit, the lease, and fault injection (crash after the commit, a lost race
 * to a client full write, two compactors, deltas created meanwhile), plus a property test over
 * random interleavings. Phase A: functions in-process against the emulators.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { bucket, db, element, headDoc, imageElement, MINUTE, putDelta, putSceneObject, seedBoard, Timestamp, unique, v2 } from './helpers.mjs'

const compact = await v2('compact')
const merge = await v2('merge')
const format = await v2('format')

/** A board with a head at `revision` whose base holds `elements`. */
async function boardWithHead({ elements = [element('base')], revision = 1, formatVersion = 2, files } = {}) {
  const board = await seedBoard()
  const object = await putSceneObject(board.boardId, revision, { elements, files })
  await db.doc(format.sceneHeadPath(board.boardId)).set({
    ...headDoc({ ...board, revision, object, updatedAtMs: Date.now() - 10 * MINUTE, elementCount: elements.length }),
    formatVersion,
  })
  return board
}
const headOf = async (boardId) => (await db.doc(format.sceneHeadPath(boardId)).get()).data()
const deltaIds = async (boardId) => (await db.collection(format.sceneDeltasPath(boardId)).get()).docs.map((doc) => doc.id).sort()
const decodeBase = async (path) => format.decodeSceneObject(new Uint8Array((await bucket.file(path).download())[0]))

/** What a reader sees: the head's base plus every pending delta, folded (no pruning: far past). */
async function readScene(boardId) {
  const head = await headOf(boardId)
  const base = await decodeBase(head.objectPath)
  const docs = (await db.collection(format.sceneDeltasPath(boardId)).get()).docs
  const deltas = docs.map((doc) => ({ id: doc.id, createdAtMs: doc.get('createdAt').toMillis(), body: format.decodeDeltaBody(doc.get('body')) }))
  return merge.foldDeltas(base, deltas, 0)
}
const stampsOf = (elements) =>
  Object.fromEntries(elements.map((item) => [item.id, `${item.version}:${item.versionNonce}`]).sort(([a], [b]) => (a < b ? -1 : 1)))

/** Uploads this board's compactor wrote (custom metadata `compactedFrom`). */
async function compactorUploads(boardId) {
  const [files] = await bucket.getFiles({ prefix: format.sceneObjectPrefix(boardId) })
  return files.filter((file) => file.metadata.metadata?.compactedFrom).map((file) => file.name)
}

/** A client full write (restore, import, oversized delta): base + deltas merged with `extra`, head CAS. */
async function clientFullWrite(boardId, extra, reason = 'restore') {
  const head = await headOf(boardId)
  const scene = await readScene(boardId)
  const elements = merge.mergeElements(extra, scene.elements)
  const object = await putSceneObject(boardId, head.revision + 1, { elements })
  const ref = db.doc(format.sceneHeadPath(boardId))
  return db.runTransaction(async (tx) => {
    const current = (await tx.get(ref)).data()
    if (current.revision !== head.revision) return false
    tx.set(ref, {
      ...current,
      revision: head.revision + 1,
      objectPath: object.path,
      sha256: object.sha256,
      sizeBytes: object.sizeBytes,
      elementCount: elements.length,
      updatedAt: Timestamp.now(),
      reason,
      foldedCount: 0,
      foldedThrough: null,
    })
    return true
  })
}

void describe('compaction thresholds', () => {
  void test('64 pending deltas, 1 MiB of bodies or a 5-minute-old delta make it due', async () => {
    const now = Date.now()
    const many = await boardWithHead()
    const batch = db.batch()
    const body = format.encodeDeltaBody({ elements: [element('x')], files: {}, fileIds: [] })
    for (let index = 0; index < compact.COMPACT_PENDING_DELTAS - 1; index++)
      batch.set(db.doc(format.sceneDeltaPath(many.boardId, `s-${index}`)), {
        formatVersion: 1, baseRevision: 1, body: Buffer.from(body), sizeBytes: body.byteLength, elementCount: 1, createdAt: Timestamp.fromMillis(now), createdBy: 'u',
      })
    await batch.commit()
    assert.deepEqual(await compact.compactionDue(many.boardId, now), { due: false, pending: 63 })
    assert.deepEqual(await compact.compactBoard(many.boardId, { nowMs: now }), { state: 'below-threshold', pending: 63 })
    await putDelta(many.boardId, 's-63', { elements: [element('y')] }, { createdAtMs: now })
    assert.deepEqual(await compact.compactionDue(many.boardId, now), { due: true, pending: 64 })

    const big = await boardWithHead()
    await putDelta(big.boardId, 'big', { elements: [element('x')] }, { createdAtMs: now })
    await db.doc(format.sceneDeltaPath(big.boardId, 'big')).update({ sizeBytes: compact.COMPACT_PENDING_BYTES })
    assert.equal((await compact.compactionDue(big.boardId, now)).due, true, '1 MiB of bodies')

    const old = await boardWithHead()
    await putDelta(old.boardId, 'old', { elements: [element('x')] }, { createdAtMs: now - compact.COMPACT_OLDEST_AGE_MS + 1000 })
    assert.equal((await compact.compactionDue(old.boardId, now)).due, false, 'just under 5 minutes')
    assert.equal((await compact.compactionDue(old.boardId, now + 1000)).due, true, 'exactly 5 minutes')

    const empty = await boardWithHead()
    assert.deepEqual(await compact.compactBoard(empty.boardId), { state: 'empty' })
    assert.deepEqual(await compact.compactBoard(empty.boardId, { force: true }), { state: 'empty' })
  })
})

void describe('compactBoard', () => {
  void test('folds every pending delta into a new base and moves the head (reason compact)', async () => {
    const T = Date.now() - 6 * MINUTE
    const board = await boardWithHead({
      elements: [element('keep'), element('edited', { version: 1 }), imageElement('img', 'f_base')],
      revision: 4,
      files: { f_base: { id: 'f_base', mimeType: 'image/png' } },
    })
    const before = await headOf(board.boardId)
    await putDelta(board.boardId, 'a-1', { elements: [element('edited', { version: 2, x: 5 })], appState: { theme: 'dark' } }, { createdAtMs: T, createdBy: 'alice' })
    await putDelta(
      board.boardId,
      'b-1',
      { elements: [imageElement('img2', 'f_new'), element('keep', { version: 2, isDeleted: true, updated: Date.now() })], files: { f_new: { id: 'f_new', mimeType: 'image/png' } }, fileIds: ['f_new'] },
      { createdAtMs: T + 1000, createdBy: 'bob' },
    )
    const expected = await readScene(board.boardId)

    const outcome = await compact.compactBoard(board.boardId)
    assert.deepEqual(outcome, { state: 'committed', revision: 5, folded: 2 })
    const head = await headOf(board.boardId)
    assert.equal(head.revision, 5)
    assert.equal(head.reason, 'compact')
    assert.equal(head.foldedCount, 2)
    assert.equal(head.foldedThrough.toMillis(), T + 1000, 'newest folded createdAt')
    assert.equal(head.foldedDigest, format.foldedDeltaDigest(['b-1', 'a-1']), 'digest of exactly the folded ids')
    assert.match(head.foldedDigest, /^[0-9a-f]{64}$/)
    assert.equal(head.updatedBy, 'bob', 'author of the newest folded edit')
    assert.equal(head.label, null)
    assert.equal(head.formatVersion, 2, 'head format kept')
    assert.equal(head.ownerId, before.ownerId)
    assert.equal(head.projectId, before.projectId)
    assert.ok(format.isSceneObjectPathFor(board.boardId, head.objectPath) && format.parseSceneObjectPath(head.objectPath).revision === 5)
    const base = await decodeBase(head.objectPath)
    assert.deepEqual(stampsOf(base.elements), stampsOf(expected.elements))
    assert.deepEqual(base.appState, { theme: 'dark' })
    assert.deepEqual(base.fileIds, ['f_base', 'f_new'])
    assert.equal(head.elementCount, base.elements.length)
    const [bytes] = await bucket.file(head.objectPath).download()
    assert.equal(head.sha256, format.sha256Hex(new Uint8Array(bytes)))
    assert.equal(head.sizeBytes, bytes.byteLength)
    const [meta] = await bucket.file(head.objectPath).getMetadata()
    assert.equal(meta.contentType, 'application/gzip')
    assert.equal(meta.metadata.ownerId, board.ownerId)
    assert.equal(meta.metadata.projectId, board.projectId)
    assert.equal(meta.metadata.uploaderUid, undefined, 'no client may delete a compacted base')
    assert.deepEqual(await deltaIds(board.boardId), [], 'folded deltas deleted')
    assert.equal((await compact.compactionLeaseRef(board.boardId).get()).exists, false, 'lease released')
    assert.deepEqual(stampsOf((await readScene(board.boardId)).elements), stampsOf(expected.elements), 'scene unchanged by compaction')
  })

  void test('keeps head format 3; prunes tombstones past the horizon', async () => {
    const now = Date.now()
    const board = await boardWithHead({ formatVersion: 3, elements: [element('old', { isDeleted: true, updated: now - 31 * 24 * 60 * MINUTE })] })
    await putDelta(board.boardId, 'd-1', { elements: [element('new')] })
    assert.equal((await compact.compactBoard(board.boardId, { force: true, nowMs: now })).state, 'committed')
    const head = await headOf(board.boardId)
    assert.equal(head.formatVersion, 3)
    assert.deepEqual((await decodeBase(head.objectPath)).elements.map((item) => item.id), ['new'])
  })

  void test('a held lease, a missing head and an undecodable delta change nothing', async () => {
    const held = await boardWithHead()
    await putDelta(held.boardId, 'd-1', { elements: [element('x')] })
    await compact.compactionLeaseRef(held.boardId).set({ holder: 'other', expiresAt: Timestamp.fromMillis(Date.now() + 30_000) })
    assert.deepEqual(await compact.compactBoard(held.boardId, { force: true }), { state: 'lease-held' })
    assert.equal((await headOf(held.boardId)).revision, 1)
    assert.equal((await compact.compactionLeaseRef(held.boardId).get()).get('holder'), 'other', 'someone else\'s lease is not released')
    // An expired lease is taken over.
    await compact.compactionLeaseRef(held.boardId).set({ holder: 'other', expiresAt: Timestamp.fromMillis(Date.now() - 1) })
    assert.equal((await compact.compactBoard(held.boardId, { force: true })).state, 'committed')

    const headless = await seedBoard()
    await putDelta(headless.boardId, 'd-1', { elements: [element('x')] })
    assert.deepEqual(await compact.compactBoard(headless.boardId, { force: true }), { state: 'no-head' })
    assert.deepEqual(await deltaIds(headless.boardId), ['d-1'])

    const corrupt = await boardWithHead()
    await putDelta(corrupt.boardId, 'good', { elements: [element('x')] })
    await putDelta(corrupt.boardId, 'bad', null, { raw: new Uint8Array([1, 2, 3]) })
    await assert.rejects(compact.compactBoard(corrupt.boardId, { force: true }), /cannot be decoded/)
    assert.equal((await headOf(corrupt.boardId)).revision, 1, 'fails closed: head unchanged')
    assert.deepEqual(await deltaIds(corrupt.boardId), ['bad', 'good'], 'no delta deleted')
    assert.deepEqual(await compactorUploads(corrupt.boardId), [], 'nothing uploaded')
    assert.equal((await compact.compactionLeaseRef(corrupt.boardId).get()).exists, false, 'lease released after a failure')
  })
})

void describe('compaction faults (delta saves §6.2)', () => {
  void test('crash after the head commit, before the deletes: scene unchanged, the next compaction deletes them', async () => {
    const board = await boardWithHead()
    await putDelta(board.boardId, 'd-1', { elements: [element('a', { version: 2 })] })
    await putDelta(board.boardId, 'd-2', { elements: [element('b')] })
    const expected = stampsOf((await readScene(board.boardId)).elements)
    const crash = async () => {
      throw new Error('crash after commit')
    }
    await assert.rejects(compact.compactBoard(board.boardId, { force: true, hooks: { afterCommit: crash } }), /crash/)
    assert.equal((await headOf(board.boardId)).revision, 2, 'the head moved')
    assert.deepEqual(await deltaIds(board.boardId), ['d-1', 'd-2'], 'the folded deltas are still there')
    assert.deepEqual(stampsOf((await readScene(board.boardId)).elements), expected, 're-applying folded deltas changes nothing')
    assert.deepEqual(await compact.compactBoard(board.boardId, { force: true }), { state: 'committed', revision: 3, folded: 2 })
    assert.deepEqual(await deltaIds(board.boardId), [])
    assert.deepEqual(stampsOf((await readScene(board.boardId)).elements), expected)
  })

  void test('CAS lost to a client full write: the write wins, the compactor deletes its upload and no delta', async () => {
    const board = await boardWithHead()
    await putDelta(board.boardId, 'd-1', { elements: [element('a', { version: 2 })] })
    const beforeCommit = async () => assert.equal(await clientFullWrite(board.boardId, [element('restored', { version: 9 })]), true)
    assert.deepEqual(await compact.compactBoard(board.boardId, { force: true, hooks: { beforeCommit } }), { state: 'lost', revision: 1 })
    const head = await headOf(board.boardId)
    assert.equal(head.revision, 2)
    assert.equal(head.reason, 'restore', 'the client write stands')
    assert.deepEqual(await compactorUploads(board.boardId), [], 'the losing upload is deleted')
    assert.deepEqual(await deltaIds(board.boardId), ['d-1'], 'no delta deleted')
    const scene = stampsOf((await readScene(board.boardId)).elements)
    assert.equal(scene.restored, '9:1')
    assert.equal(scene.a, '2:1')
  })

  void test('two compactors (expired lease): one head commit, the other deletes its upload', async () => {
    const board = await boardWithHead()
    await putDelta(board.boardId, 'd-1', { elements: [element('a', { version: 2 })] })
    await putDelta(board.boardId, 'd-2', { elements: [element('b')] })
    const expected = stampsOf((await readScene(board.boardId)).elements)
    let second
    const beforeCommit = async () => {
      // The first compactor stalls past its lease; a second one takes over and finishes.
      await compact.compactionLeaseRef(board.boardId).update({ expiresAt: Timestamp.fromMillis(Date.now() - 1) })
      second = await compact.compactBoard(board.boardId, { force: true })
    }
    const first = await compact.compactBoard(board.boardId, { force: true, hooks: { beforeCommit } })
    assert.deepEqual(second, { state: 'committed', revision: 2, folded: 2 })
    assert.deepEqual(first, { state: 'lost', revision: 1 })
    const head = await headOf(board.boardId)
    assert.equal(head.revision, 2, 'exactly one head commit')
    assert.deepEqual(await compactorUploads(board.boardId), [head.objectPath], 'only the winner\'s upload remains')
    assert.deepEqual(await deltaIds(board.boardId), [])
    assert.deepEqual(stampsOf((await readScene(board.boardId)).elements), expected)
  })

  void test('deltas created during a compaction survive it and apply on top of the new base', async () => {
    const board = await boardWithHead()
    await putDelta(board.boardId, 'd-1', { elements: [element('a', { version: 2 })] })
    const beforeCommit = () => putDelta(board.boardId, 'd-late', { elements: [element('a', { version: 3 }), element('late')] })
    assert.equal((await compact.compactBoard(board.boardId, { force: true, hooks: { beforeCommit } })).state, 'committed')
    assert.deepEqual(await deltaIds(board.boardId), ['d-late'], 'only the folded id was deleted')
    const scene = stampsOf((await readScene(board.boardId)).elements)
    assert.equal(scene.a, '3:1')
    assert.equal(scene.late, '1:1')
  })

  void test('property: random interleavings of deltas, compactions and full writes = LWW merge of every write', async () => {
    for (let seed = 1; seed <= 4; seed++) {
      let state = seed * 7919
      const random = () => ((state = (state * 48271) % 2147483647) - 1) / 2147483646
      const int = (max) => Math.floor(random() * max)
      const written = []
      // Unique nonces: identical stamps then mean identical elements, as in real scenes.
      let nonce = 0
      const edits = () => {
        // Distinct ids within one save (a scene never holds an id twice).
        const ids = new Set(Array.from({ length: 1 + int(3) }, () => `e${int(8)}`))
        return [...ids].map((id) => {
          const item = element(id, { version: 1 + int(6), versionNonce: ++nonce, isDeleted: random() < 0.25, updated: Date.now() })
          written.push(item)
          return item
        })
      }
      const board = await boardWithHead({ elements: edits() })
      let deltaSeq = 0
      const delta = () => putDelta(board.boardId, `s${seed}-${++deltaSeq}`, { elements: edits() })
      const log = []
      for (let step = 0; step < 18; step++) {
        const roll = random()
        if (roll < 0.45) {
          log.push('delta')
          await delta()
        } else if (roll < 0.6) {
          log.push('full-write')
          await clientFullWrite(board.boardId, edits(), random() < 0.5 ? 'restore' : 'edit')
        } else if (roll < 0.7) {
          log.push('compact+crash')
          const afterCommit = async () => {
            throw new Error('crash')
          }
          await compact.compactBoard(board.boardId, { force: true, hooks: { afterCommit } }).catch(() => {})
        } else if (roll < 0.8) {
          log.push('compact+concurrent-delta')
          await compact.compactBoard(board.boardId, { force: true, hooks: { beforeCommit: delta } })
        } else if (roll < 0.88) {
          log.push('compact+lost-race')
          const beforeCommit = () => clientFullWrite(board.boardId, edits())
          await compact.compactBoard(board.boardId, { force: true, hooks: { beforeCommit } })
        } else {
          log.push('compact')
          await compact.compactBoard(board.boardId, { force: true })
        }
      }
      const expected = stampsOf(merge.mergeElements([], written))
      assert.deepEqual(stampsOf((await readScene(board.boardId)).elements), expected, `seed ${seed}: ${log.join(', ')}`)
      // A final compaction leaves the same scene with no deltas.
      await compact.compactBoard(board.boardId, { force: true })
      assert.deepEqual(await deltaIds(board.boardId), [], `seed ${seed}: all folded`)
      assert.deepEqual(stampsOf((await readScene(board.boardId)).elements), expected, `seed ${seed}: after the final compaction`)
    }
  })
})

void test('deltas of a board are independent of other boards', async () => {
  const a = await boardWithHead()
  const b = await boardWithHead()
  await putDelta(a.boardId, unique('d'), { elements: [element('x')] })
  await putDelta(b.boardId, 'stay', { elements: [element('y')] })
  await compact.compactBoard(a.boardId, { force: true })
  assert.deepEqual(await deltaIds(b.boardId), ['stay'])
})
