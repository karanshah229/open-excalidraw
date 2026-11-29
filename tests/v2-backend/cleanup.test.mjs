/** Daily cleanup: expired versions, orphan objects/files (B30), failing-board isolation, rooms (B22). */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  bucket,
  DAY,
  db,
  element,
  headDoc,
  imageElement,
  objectExists,
  putDelta,
  putFile,
  putSceneObject,
  rtdb,
  seedBoard,
  Timestamp,
  unique,
  v2,
} from './helpers.mjs'

/** The default sort order (UTF-16 code units), written out. */
const byCodeUnit = (a, b) => Number(a > b) - Number(a < b)

const { cleanupBoard } = await v2('cleanup-board')
const { runSceneCleanup } = await v2('cleanup-scheduled')
const { removeIf, recordPersistedByHead } = await v2('room-cleanup')
const format = await v2('format')

const NOW = Date.now()
const LATER = NOW + 2 * DAY // past ORPHAN_GRACE_MS for everything created by this test
const version = (revision, object, { expiresAtMs, fileIds = [], label = null } = {}) => ({
  formatVersion: 2,
  revision,
  objectPath: object.path,
  sha256: object.sha256,
  sizeBytes: object.sizeBytes,
  elementCount: 1,
  fileIds,
  createdAt: Timestamp.fromMillis(NOW - 3 * DAY),
  createdBy: 'u',
  reason: 'edit',
  keptBecause: 'interval',
  label,
  expiresAt: expiresAtMs === null ? null : Timestamp.fromMillis(expiresAtMs ?? NOW + 20 * DAY),
})

void describe('cleanupBoard', () => {
  void test('expired versions go (object first), retained versions keep their objects and images (B30)', async () => {
    const board = await seedBoard()
    const { boardId } = board
    const imgHead = unique('imgHead')
    const imgRetained = unique('imgRetained')
    const imgExpiredOnly = unique('imgExpired')
    const imgOrphan = unique('imgOrphan')
    const imgNullVersion = unique('imgNull')
    for (const id of [imgHead, imgRetained, imgExpiredOnly, imgOrphan, imgNullVersion]) await putFile(boardId, id)

    const headObject = await putSceneObject(boardId, 10, {
      elements: [imageElement('i', imgHead)],
      files: { [imgHead]: { id: imgHead, mimeType: 'image/png' } },
    })
    await db.doc(format.sceneHeadPath(boardId)).set(headDoc({ ...board, revision: 10, object: headObject, updatedAtMs: NOW }))
    const expiredObject = await putSceneObject(boardId, 3, { elements: [imageElement('x', imgExpiredOnly)] })
    const retainedObject = await putSceneObject(boardId, 5, { elements: [imageElement('y', imgRetained, { isDeleted: true })] })
    const nullFileIdsObject = await putSceneObject(boardId, 6, { elements: [imageElement('z', imgNullVersion)] })
    const sharedWithRetained = await putSceneObject(boardId, 7, { elements: [element('s')] })
    const orphanObject = await putSceneObject(boardId, 8, { elements: [element('o')] })
    const versions = db.collection(format.sceneVersionsPath(boardId))
    await versions.doc('3').set(version(3, expiredObject, { expiresAtMs: NOW - DAY, fileIds: [imgExpiredOnly] }))
    await versions.doc('5').set(version(5, retainedObject, { fileIds: [imgRetained] }))
    await versions.doc('6').set({ ...version(6, nullFileIdsObject), fileIds: null })
    await versions.doc('7').set(version(7, sharedWithRetained, { expiresAtMs: NOW - DAY }))
    await versions.doc('2').set(version(2, sharedWithRetained, { expiresAtMs: null, label: 'named' }))
    await versions.doc('9').set(version(9, headObject, { expiresAtMs: NOW - DAY }))

    // Within the grace period nothing unreferenced is swept, but expiry still applies.
    const first = await cleanupBoard(boardId, NOW)
    assert.equal(first.expiredVersionsDeleted, 3)
    assert.equal(first.expiredObjectsDeleted, 1, 'only the object no one else references')
    assert.equal(await objectExists(expiredObject.path), false)
    assert.ok(await objectExists(sharedWithRetained.path), 'still referenced by the named version')
    assert.ok(await objectExists(headObject.path), 'an expired version never deletes the head object')
    assert.ok(await objectExists(orphanObject.path), 'grace period')
    assert.ok(await objectExists(`boards/${boardId}/files/${imgOrphan}`), 'grace period')
    assert.deepEqual((await versions.get()).docs.map((doc) => doc.id).sort(), ['2', '5', '6'])

    const second = await cleanupBoard(boardId, LATER)
    assert.equal(second.orphanSceneObjectsDeleted, 1)
    assert.equal(await objectExists(orphanObject.path), false)
    assert.equal(second.orphanFilesDeleted, 2, 'image only in an expired version + unreferenced image')
    assert.ok(await objectExists(`boards/${boardId}/files/${imgHead}`), 'head image')
    assert.ok(await objectExists(`boards/${boardId}/files/${imgRetained}`), 'image only in a retained version survives (B30)')
    assert.ok(await objectExists(`boards/${boardId}/files/${imgNullVersion}`), 'version without fileIds is read from its object')
    assert.equal(await objectExists(`boards/${boardId}/files/${imgExpiredOnly}`), false)
    assert.equal(await objectExists(`boards/${boardId}/files/${imgOrphan}`), false)
    for (const object of [headObject, retainedObject, nullFileIdsObject, sharedWithRetained])
      assert.ok(await objectExists(object.path), `${object.path} is referenced`)

    // Idempotent.
    const third = await cleanupBoard(boardId, LATER)
    assert.equal(third.orphanSceneObjectsDeleted + third.orphanFilesDeleted + third.expiredVersionsDeleted, 0)
  })

  void test('fails closed when the head object cannot be read: no image is deleted', async () => {
    const board = await seedBoard()
    const corrupt = await putSceneObject(board.boardId, 1, null, { raw: new Uint8Array([9, 9, 9]) })
    await db.doc(format.sceneHeadPath(board.boardId)).set(headDoc({ ...board, revision: 1, object: corrupt, updatedAtMs: NOW }))
    const file = await putFile(board.boardId, unique('img'))
    await assert.rejects(cleanupBoard(board.boardId, LATER))
    assert.ok(await objectExists(file))
  })
})

void describe('cleanupBoard with pending deltas (delta saves §4.7, §4.10)', () => {
    void test('an image referenced only by a pending delta older than a day is kept; the backstop then folds it', async () => {
    const board = await seedBoard()
    const { boardId } = board
    const imgDelta = unique('imgDelta')
    const imgMetaOnly = unique('imgMeta')
    const imgOrphan = unique('imgOrphan')
    for (const id of [imgDelta, imgMetaOnly, imgOrphan]) await putFile(boardId, id)
    const headObject = await putSceneObject(boardId, 2, { elements: [element('h')] })
    await db.doc(format.sceneHeadPath(boardId)).set(headDoc({ ...board, revision: 2, object: headObject, updatedAtMs: NOW }))
    // A delta saved two days before LATER, never folded (trigger lost).
    await putDelta(
      boardId,
      'old-1',
      { elements: [imageElement('img', imgDelta)], files: { [imgDelta]: { id: imgDelta, mimeType: 'image/png' } }, fileIds: [imgDelta] },
      { createdAtMs: NOW - DAY },
    )
    // A writer that listed metadata but forgot fileIds still protects the file.
    await putDelta(boardId, 'old-2', { elements: [], files: { [imgMetaOnly]: { id: imgMetaOnly, mimeType: 'image/png' } }, fileIds: [] }, { createdAtMs: NOW - DAY })

    const result = await cleanupBoard(boardId, LATER)
    assert.equal(result.orphanFilesDeleted, 1, 'only the unreferenced image')
    assert.ok(await objectExists(`boards/${boardId}/files/${imgDelta}`), 'image referenced only by a pending delta')
    assert.ok(await objectExists(`boards/${boardId}/files/${imgMetaOnly}`), 'image named only by delta metadata')
    assert.equal(await objectExists(`boards/${boardId}/files/${imgOrphan}`), false)

    // 5. Backstop: the leftover deltas are folded into a new base.
    assert.deepEqual(result.compaction, { state: 'committed', revision: 3, folded: 2 })
    const head = (await db.doc(format.sceneHeadPath(boardId)).get()).data()
    assert.equal(head.reason, 'compact')
    assert.equal((await db.collection(format.sceneDeltasPath(boardId)).get()).size, 0)
    const [bytes] = await bucket.file(head.objectPath).download()
    const base = format.decodeSceneObject(new Uint8Array(bytes))
    assert.deepEqual(base.elements.map((item) => item.id).sort(byCodeUnit), ['h', 'img'])
    assert.deepEqual(base.fileIds, [imgDelta], 'the folded base now references the image')
    assert.ok(await objectExists(headObject.path), 'the previous base is left to the checkpoint trigger')

    // The next run finds nothing to fold.
    assert.deepEqual((await cleanupBoard(boardId, LATER)).compaction, { state: 'empty' })
  })

  void test('fails closed when a pending delta cannot be decoded: no image is deleted, nothing is folded', async () => {
    const board = await seedBoard()
    const headObject = await putSceneObject(board.boardId, 1, { elements: [element('h')] })
    await db.doc(format.sceneHeadPath(board.boardId)).set(headDoc({ ...board, revision: 1, object: headObject, updatedAtMs: NOW }))
    const file = await putFile(board.boardId, unique('img'))
    await putDelta(board.boardId, 'bad', null, { raw: new Uint8Array([7, 7, 7]) })
    await assert.rejects(cleanupBoard(board.boardId, LATER), /cannot be decoded/)
    assert.ok(await objectExists(file), 'fail closed')
    assert.equal((await db.doc(format.sceneHeadPath(board.boardId)).get()).data().revision, 1)
    assert.equal((await db.collection(format.sceneDeltasPath(board.boardId)).get()).size, 1)
  })

  void test('the daily run counts boards it compacted', async () => {
    const board = await seedBoard()
    const headObject = await putSceneObject(board.boardId, 1, { elements: [element('h')] })
    await db.doc(format.sceneHeadPath(board.boardId)).set(headDoc({ ...board, revision: 1, object: headObject, updatedAtMs: NOW }))
    await putDelta(board.boardId, 'left-1', { elements: [element('d')] })
    const cursorDocPath = `system/${unique('v2cleanup')}`
    const summary = await runSceneCleanup({
      nowMs: NOW,
      cursorDocPath,
      cleanBoard: (boardId, nowMs, limits) => (boardId === board.boardId ? cleanupBoard(boardId, nowMs, limits) : fakeClean(boardId)),
    })
    assert.equal(summary.boardsCompacted, 1)
    assert.equal((await db.collection(format.sceneDeltasPath(board.boardId)).get()).size, 0)
  })
})

const fakeClean = async (boardId) => ({
  boardId,
  expiredVersionsDeleted: 0,
  expiredObjectsDeleted: 0,
  orphanSceneObjectsDeleted: 0,
  orphanFilesDeleted: 0,
  room: { state: 'skipped' },
  truncated: false,
})

void describe('runSceneCleanup', () => {
  void test('one failing board is logged and skipped; the run continues and saves its cursor', async () => {
    const bad = await seedBoard()
    const corrupt = await putSceneObject(bad.boardId, 1, null, { raw: new Uint8Array([1]) })
    await db.doc(format.sceneHeadPath(bad.boardId)).set(headDoc({ ...bad, revision: 1, object: corrupt, updatedAtMs: NOW }))
    const badFile = await putFile(bad.boardId, unique('img'))
    const good = await seedBoard()
    const goodHead = await putSceneObject(good.boardId, 2, { elements: [element('g')] })
    await db.doc(format.sceneHeadPath(good.boardId)).set(headDoc({ ...good, revision: 2, object: goodHead, updatedAtMs: NOW }))
    const goodOrphan = await putSceneObject(good.boardId, 1, { elements: [element('old')] })

    const cursorDocPath = `system/${unique('v2cleanup')}`
    const summary = await runSceneCleanup({ nowMs: LATER, cursorDocPath })
    assert.ok(summary.failures.some((failure) => failure.boardId === bad.boardId), JSON.stringify(summary.failures))
    assert.ok(await objectExists(badFile), 'fail closed')
    assert.equal(await objectExists(goodOrphan.path), false, 'a later board is still cleaned')
    assert.equal(summary.nextCursor, null, 'a full cycle resets the cursor')
    assert.ok((await db.doc(cursorDocPath).get()).get('lastRunAt'))

    // Injected failure for every board: the run still visits all of them.
    const all = (await db.collection('sceneHeads').get()).size
    const thrown = await runSceneCleanup({
      nowMs: LATER,
      cursorDocPath: `system/${unique('v2cleanup')}`,
      cleanBoard: async () => {
        throw new Error('boom')
      },
    })
    assert.equal(thrown.boardsVisited, all)
    assert.equal(thrown.boardsFailed, all)
  })

  void test('bounded runs resume from the cursor and wrap around', async () => {
    const visited = []
    const cursorDocPath = `system/${unique('v2cleanup')}`
    const fake = async (boardId) => {
      visited.push(boardId)
      return { boardId, expiredVersionsDeleted: 0, expiredObjectsDeleted: 0, orphanSceneObjectsDeleted: 0, orphanFilesDeleted: 0, room: { state: 'skipped' }, truncated: false }
    }
    const ids = (await db.collection('sceneHeads').orderBy('__name__').get()).docs.map((doc) => doc.id)
    assert.ok(ids.length >= 3)
    const a = await runSceneCleanup({ maxBoards: 2, pageSize: 2, cursorDocPath, cleanBoard: fake })
    assert.deepEqual(visited, ids.slice(0, 2))
    assert.equal(a.nextCursor, ids[1])
    visited.length = 0
    await runSceneCleanup({ maxBoards: ids.length, pageSize: 2, cursorDocPath, cleanBoard: fake })
    assert.deepEqual(visited, [...ids.slice(2), ...ids.slice(0, 2)], 'continues after the cursor, then wraps to the start')
  })
})

void describe('room cleanup', () => {
  void test('B22: a conditional transaction on a cold cache does not abort on the initial null', async () => {
    const ref = rtdb.ref(`rooms/${unique('cold')}/elements/e1`)
    await ref.set({ version: 1, versionNonce: 1, data: '{}', updatedBy: 'u', updatedAt: 1 })
    // The broken pattern (abort when the first callback sees null) leaves the record behind.
    let firstSeen
    await ref.transaction(
      (current) => {
        firstSeen ??= current
        return current === null ? undefined : null
      },
      undefined,
      false,
    )
    assert.equal(firstSeen, null, 'the Admin SDK first calls the update with null (cold cache)')
    assert.equal((await ref.get()).exists(), true, 'abort-on-null never reached the server value')
    // The v2 helper proposes null, the server rejects the stale hash, and the retry sees the value.
    assert.equal(await removeIf(ref, () => true), true)
    assert.equal((await ref.get()).exists(), false)
    // A value that must be kept is kept, even though the first callback saw null.
    await ref.set({ version: 9, versionNonce: 1, data: '{}', updatedBy: 'u', updatedAt: 1 })
    assert.equal(await removeIf(ref, () => false), false)
    assert.equal((await ref.get()).exists(), true)
  })

  void test('recordPersistedByHead follows LWW (version, then lower nonce)', () => {
    const head = { id: 'a', version: 3, versionNonce: 5 }
    assert.equal(recordPersistedByHead({ version: 2, versionNonce: 100 }, head), true)
    assert.equal(recordPersistedByHead({ version: 3, versionNonce: 5 }, head), true)
    assert.equal(recordPersistedByHead({ version: 3, versionNonce: 7 }, head), true, 'record would lose the tie')
    assert.equal(recordPersistedByHead({ version: 3, versionNonce: 4 }, head), false, 'record would win the tie')
    assert.equal(recordPersistedByHead({ version: 4, versionNonce: 0 }, head), false)
    assert.equal(recordPersistedByHead({ version: 1, versionNonce: 0 }, undefined), false, 'not in head = unpersisted')
  })

  void test('abandoned rooms lose records the head contains; unpersisted records and active rooms stay', async () => {
    const board = await seedBoard()
    const head = await putSceneObject(board.boardId, 4, {
      elements: [element('e1', { version: 3, versionNonce: 5 }), element('e2', { version: 2, versionNonce: 1 })],
    })
    await db.doc(format.sceneHeadPath(board.boardId)).set(headDoc({ ...board, revision: 4, object: head, updatedAtMs: NOW }))
    const room = rtdb.ref(format.roomPath(board.boardId))
    const record = (version, versionNonce) => ({ version, versionNonce, data: '{}', updatedBy: 'u', updatedAt: 1 })
    await room.set({
      elements: { e1: record(3, 7), e2: record(5, 1), e3: record(1, 1) },
      presence: { s1: { uid: 'u', name: 'n', color: '#000', role: 'editor', lastSeen: 1 } },
    })
    const result = await cleanupBoard(board.boardId, NOW)
    assert.deepEqual(result.room, { state: 'cleaned', removedRecords: 1, keptRecords: 2, removedPresence: 1 })
    const after = (await room.get()).val()
    assert.deepEqual(Object.keys(after.elements).sort(byCodeUnit), ['e2', 'e3'])
    assert.equal(after.presence, undefined)

    await room.child('sessions/s2').set({ uid: 'u', joinedAt: 1 })
    const active = await cleanupBoard(board.boardId, NOW)
    assert.deepEqual(active.room, { state: 'active', sessions: 1 })
    assert.deepEqual(Object.keys((await room.child('elements').get()).val()).sort(byCodeUnit), ['e2', 'e3'])
  })
})
