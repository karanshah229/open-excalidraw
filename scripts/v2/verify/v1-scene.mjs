/**
 * The OLD drawing: the scene the v1 client (branch `main`, commit fcddd8b, the code production runs
 * before the switch) showed when it opened a board. Ported from that commit, not from the migration
 * (functions/src/v2/legacy-*.ts), so the verification is independent of the code it checks.
 * tests/v2-client/verify-boards.test.ts runs the original fcddd8b sources next to this port.
 *
 * How v1 opened a board (fcddd8b):
 *
 * 1. sharing-service.ts `getSharedBoardUncoalesced` → `loadSharedCanonicalScene` → scene-service.ts
 *    `load` → callable `acquireBoardSceneReadPin` (functions/src/board-scenes.ts). With a committed
 *    head (`boardScenes/{id}.headRevisionId`) the client reads that revision's manifest pages and
 *    chunks (`readBoardScenePage`, `readBoardSceneChunks`, both `loadSceneManifest`) and assembles
 *    them with scene-codec.ts `assembleScene`. Ported here: `loadSceneManifest`, `loadSceneRevision`,
 *    `assembleScene` (digests, record identity and element order checked as v1 did).
 * 2. No head, or a head without a committed revision (`scene-bootstrap-pending`): the client calls
 *    `ensureBoardScene`, which bootstraps the head from the embedded scenes with
 *    `mergeScene(privateBoard.scene, share.scene)` (board-scenes.ts, `reconcileElementsAndDeletionLedger`
 *    from scene-deletion-ledger.ts) and the client then loads that. Ported: `mergeScene`,
 *    `reconcileElementsAndDeletionLedger`, the binding (share, then head, then the request).
 *    The bootstrap packs the merged scene into chunks; pack + assemble keeps elements, appState and
 *    files, so the merge result is what the client loads. One difference, on purpose: the embedded
 *    scenes are first unwrapped with workspace-api.ts `workspaceValue` (Firestore stored line and
 *    arrow points as `{ _agenticWhiteboardNestedArray: [x, y] }`). The bootstrap did not unwrap,
 *    but the owner's v1 client read the board document unwrapped into its local copy and merged
 *    that copy first (board-editor.tsx Case 1), so the owner saw the unwrapped points.
 * 3. Images: sharing-service.ts → scene-assets.ts `restoreSceneAssets`: a file's `dataURL`, else the
 *    bytes at its `storagePath` (callable `boardAsset`, board-assets.ts, which serves only
 *    `users/{owner}/boards/{id}/assets/*` and `boards/{id}/assets/*`). A file without bytes made the
 *    v1 load throw (`Image … has no stored bytes`).
 * 4. Live room: after loading, the client joins the RTDB room `boards/{id}/generations/{generation}/elements`
 *    (collaboration-service.ts `subscribeToElements`; generation 1 boards that never ran the history
 *    upgrade still had `boards/{id}/elements`, which `initializeBoardHistory` folded in) and applies
 *    every record by LWW as a patch (use-collaboration.ts, reconcile.ts `mergeDeltaRecordsOntoBase`).
 *    The migration does not copy the room (migrate.ts header: "Not migrated: uncheckpointed RTDB
 *    deltas"), so room records that change the drawing are reported as their own category.
 *
 * Not covered: a device's own IndexedDB copy (board-editor.tsx Case 2, and the local draft merged
 * into Case 1). That is device state, not stored data, and no server-side check can see it.
 */
import { createHash } from 'node:crypto'

export const V1_COMMIT = 'fcddd8b'
const SCENE_FORMAT_VERSION = 1
const MAX_CHUNKS = 512
const MAX_PAGES = 6
const scenePageId = (slot) => String(slot).padStart(6, '0')
const isObject = (value) => Boolean(value && typeof value === 'object' && !Array.isArray(value))
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex')

/** Error for content v1 itself would have refused to load (the board did not open in v1). */
export class V1LoadError extends Error {}
const dataError = (message) => {
  throw new V1LoadError(message)
}

// ---- scene-codec.ts (fcddd8b) -------------------------------------------------------------------

/** scene-codec.ts `canonicalStringify`: sorted keys, undefined dropped, non-JSON values refused. */
export function canonicalStringify(value) {
  const normalise = (item) => {
    if (typeof item === 'number' && !Number.isFinite(item)) throw new Error('Scene contains a non-finite number.')
    if (Array.isArray(item)) return item.map((entry) => (entry === undefined ? null : normalise(entry)))
    if (isObject(item)) {
      return Object.fromEntries(
        Object.keys(item)
          .sort()
          .filter((key) => item[key] !== undefined)
          .map((key) => [key, normalise(item[key])]),
      )
    }
    if (typeof item === 'function' || typeof item === 'symbol' || typeof item === 'bigint')
      throw new Error('Scene contains unsupported JSON data.')
    return item
  }
  const encoded = JSON.stringify(normalise(value))
  if (encoded === undefined) throw new Error('Missing scene JSON data.')
  return encoded
}

export const manifestDigest = (references, generation) =>
  sha256(canonicalStringify({ sceneFormatVersion: SCENE_FORMAT_VERSION, generation, references }))

function parseRecords(payload) {
  const records = JSON.parse(payload)
  if (!Array.isArray(records) || records.length === 0) throw new Error('Invalid empty chunk payload.')
  for (const record of records) {
    if (!isObject(record) || typeof record.key !== 'string' || !Object.hasOwn(record, 'value'))
      throw new Error('Invalid chunk record.')
    if (!['header', 'appState', 'element', 'file', 'extra'].includes(String(record.kind)))
      throw new Error('Unsupported chunk record kind.')
  }
  return records
}

function validateDeletionLedger(value) {
  if (value === undefined) return
  if (!Array.isArray(value) || value.length > 100_000) throw new Error('Invalid scene deletion ledger size.')
  const ids = new Set()
  for (const entry of value) {
    if (
      !isObject(entry) ||
      typeof entry.id !== 'string' ||
      !entry.id ||
      entry.id.length > 160 ||
      ids.has(entry.id) ||
      !Number.isSafeInteger(entry.version) ||
      Number(entry.version) < 0 ||
      !Number.isSafeInteger(entry.versionNonce) ||
      Number(entry.versionNonce) < 0 ||
      typeof entry.firstObservedDeletedAt !== 'string' ||
      !Number.isFinite(Date.parse(entry.firstObservedDeletedAt)) ||
      typeof entry.compacted !== 'boolean'
    )
      throw new Error('Invalid scene deletion ledger entry.')
    ids.add(entry.id)
  }
}

/** scene-codec.ts `assembleScene` (synchronous: Node's SHA-256 instead of WebCrypto). */
export function assembleScene(chunks) {
  const records = []
  const keys = new Set()
  const chunkIds = new Set()
  for (const chunk of chunks) {
    if (chunkIds.has(chunk.chunkId) || sha256(chunk.payload) !== chunk.digest)
      throw new Error('Duplicate chunk or chunk digest mismatch.')
    chunkIds.add(chunk.chunkId)
    for (const record of parseRecords(chunk.payload)) {
      if (keys.has(record.key)) throw new Error('Duplicate scene record.')
      keys.add(record.key)
      records.push(record)
    }
  }
  const header = records.find((record) => record.key === '$header')
  const state = records.find((record) => record.key === '$appState')
  if (header?.kind !== 'header' || !isObject(header.value) || typeof header.value.hasFiles !== 'boolean')
    throw new Error('Missing scene header.')
  if (state?.kind !== 'appState' || !isObject(state.value)) throw new Error('Missing scene app state.')
  const elements = []
  const files = []
  const extra = []
  const orders = new Set()
  for (const record of records) {
    if (record.kind === 'header' && record.key !== '$header') throw new Error('Invalid header record.')
    if (record.kind === 'appState' && record.key !== '$appState') throw new Error('Invalid app state record.')
    if (record.kind === 'element') {
      if (
        !isObject(record.value) ||
        typeof record.value.id !== 'string' ||
        !record.value.id ||
        record.key !== `element:${record.value.id}` ||
        !Number.isSafeInteger(record.order) ||
        Number(record.order) < 0 ||
        orders.has(Number(record.order))
      )
        throw new Error('Invalid scene element record/order.')
      orders.add(Number(record.order))
      elements.push({ order: Number(record.order), value: record.value })
    } else if (record.kind === 'file') {
      if (!record.key.startsWith('file:') || !record.key.slice(5) || !header.value.hasFiles)
        throw new Error('Invalid scene file record.')
      files.push([record.key.slice(5), record.value])
    } else if (record.kind === 'extra') {
      const name = record.key.slice(6)
      if (!record.key.startsWith('extra:') || !name || ['elements', 'appState', 'files'].includes(name))
        throw new Error('Invalid extra scene field.')
      extra.push([name, record.value])
    }
  }
  elements.sort((a, b) => a.order - b.order)
  if (elements.some((element, index) => element.order !== index)) throw new Error('Incomplete scene element order.')
  const scene = {
    ...Object.fromEntries(extra),
    elements: elements.map((element) => element.value),
    appState: state.value,
    ...(header.value.hasFiles ? { files: Object.fromEntries(files) } : {}),
  }
  validateDeletionLedger(scene.deletionLedger)
  return scene
}

// ---- scene-deletion-ledger.ts (fcddd8b) ---------------------------------------------------------

function validateDeletionRecord(entry, seen) {
  if (
    !entry ||
    typeof entry.id !== 'string' ||
    !entry.id ||
    seen.has(entry.id) ||
    !Number.isSafeInteger(entry.version) ||
    entry.version < 0 ||
    !Number.isSafeInteger(entry.versionNonce) ||
    entry.versionNonce < 0 ||
    typeof entry.firstObservedDeletedAt !== 'string' ||
    !Number.isFinite(Date.parse(entry.firstObservedDeletedAt)) ||
    typeof entry.compacted !== 'boolean'
  )
    throw new Error('Invalid scene deletion ledger.')
  seen.add(entry.id)
}

const wins = (candidate, previous) =>
  candidate.version > previous.version ||
  (candidate.version === previous.version && candidate.versionNonce < previous.versionNonce)

/** scene-deletion-ledger.ts `reconcileElementsAndDeletionLedger`, unchanged in logic. */
export function reconcileElementsAndDeletionLedger(
  localElements = [],
  remoteElements = [],
  localLedger = [],
  remoteLedger = [],
) {
  const output = new Map()
  const stateCandidate = (state) => {
    const source = state.element ?? state.deletion
    return {
      id: source.id,
      version: Number(source.version ?? 0),
      versionNonce: Number(source.versionNonce ?? 0),
      ...state,
    }
  }
  const same = (a, b) => a.version === b.version && a.versionNonce === b.versionNonce
  const mergeState = (candidate) => {
    const incoming = stateCandidate(candidate)
    const existing = output.get(incoming.id)
    if (!existing) {
      output.set(incoming.id, candidate)
      return
    }
    const previous = stateCandidate(existing)
    if (wins(incoming, previous)) {
      output.set(incoming.id, candidate)
      return
    }
    if (
      same(incoming, previous) &&
      incoming.deletion &&
      previous.deletion &&
      incoming.deletion.compacted === previous.deletion.compacted
    ) {
      const earlier =
        Date.parse(incoming.deletion.firstObservedDeletedAt) < Date.parse(previous.deletion.firstObservedDeletedAt)
          ? incoming.deletion
          : previous.deletion
      output.set(incoming.id, { ...existing, deletion: earlier })
    } else if (same(incoming, previous) && incoming.deletion?.compacted && existing.element?.isDeleted === true) {
      output.set(incoming.id, { deletion: incoming.deletion })
    } else if (
      same(incoming, previous) &&
      incoming.deletion &&
      !incoming.deletion.compacted &&
      existing.element?.isDeleted === true
    ) {
      output.set(incoming.id, { ...existing, deletion: incoming.deletion })
    } else if (same(incoming, previous) && previous.deletion?.compacted && incoming.element?.isDeleted === true) {
      output.set(incoming.id, existing)
    } else if (
      same(incoming, previous) &&
      previous.deletion &&
      !previous.deletion.compacted &&
      incoming.element?.isDeleted === true
    ) {
      output.set(incoming.id, existing)
    }
  }
  const sideState = (elements, ledger) => {
    const side = new Map()
    for (const element of elements) {
      if (!element || typeof element.id !== 'string' || !element.id) continue
      const existing = side.get(element.id)
      if (!existing) side.set(element.id, { element })
      else {
        const previous = existing.element
        const incoming = { version: Number(element.version ?? 0), versionNonce: Number(element.versionNonce ?? 0) }
        const current = { version: Number(previous.version ?? 0), versionNonce: Number(previous.versionNonce ?? 0) }
        if (wins(incoming, current)) side.set(element.id, { element })
      }
    }
    const seen = new Set()
    for (const deletion of ledger) {
      validateDeletionRecord(deletion, seen)
      const element = side.get(deletion.id)?.element
      if (deletion.compacted) {
        if (element) throw new Error('A compact deletion cannot also contain its full element.')
        side.set(deletion.id, { deletion })
      } else {
        if (
          !element ||
          element.isDeleted !== true ||
          Number(element.version ?? 0) !== deletion.version ||
          Number(element.versionNonce ?? 0) !== deletion.versionNonce
        )
          throw new Error('An observed full tombstone must match its scene element.')
        side.set(deletion.id, { element, deletion })
      }
    }
    return side
  }
  for (const state of sideState(localElements, localLedger).values()) mergeState(state)
  for (const state of sideState(remoteElements, remoteLedger).values()) mergeState(state)
  return {
    elements: Array.from(output.values()).flatMap((state) => (state.element ? [state.element] : [])),
    deletionLedger: Array.from(output.values()).flatMap((state) => (state.deletion ? [state.deletion] : [])),
  }
}

// ---- board-scenes.ts (fcddd8b) ------------------------------------------------------------------

const normalizeScene = (value) => ({
  ...(value ?? {}),
  elements: value?.elements ?? [],
  appState: value?.appState ?? {},
  files: value?.files ?? {},
})

/** board-scenes.ts `mergeScene`: the bootstrap of a board that has only embedded scenes. */
export function mergeScene(left, right) {
  const merged = reconcileElementsAndDeletionLedger(
    left?.elements ?? [],
    right?.elements ?? [],
    left?.deletionLedger ?? [],
    right?.deletionLedger ?? [],
  )
  return normalizeScene({
    ...left,
    ...right,
    elements: merged.elements,
    deletionLedger: merged.deletionLedger,
    files: { ...left?.files, ...right?.files },
  })
}

// ---- workspace-api.ts (fcddd8b): Firestore encoding of embedded scenes --------------------------

/**
 * workspace-api.ts `workspaceValue`: Firestore cannot store arrays inside arrays, so v1 wrote line
 * and arrow `points` as `{ _agenticWhiteboardNestedArray: [x, y] }` (`firestoreValue`) and every
 * v1 reader of board and share documents unwrapped them (workspace-api.ts board listener,
 * sharing-service.ts share reads).
 */
export function workspaceValue(value) {
  if (Array.isArray(value)) return value.map(workspaceValue)
  if (value && typeof value === 'object') {
    const entries = Object.entries(value)
    if (
      entries.length === 1 &&
      (entries[0][0] === '_agenticWhiteboardNestedArray' || entries[0][0] === '__agentic_whiteboard_nested_array__') &&
      Array.isArray(entries[0][1])
    )
      return entries[0][1].map(workspaceValue)
    return Object.fromEntries(entries.map(([key, item]) => [key, workspaceValue(item)]))
  }
  return value
}

async function getMany(db, paths) {
  const results = []
  for (let start = 0; start < paths.length; start += 40)
    results.push(...(await db.getAll(...paths.slice(start, start + 40).map((path) => db.doc(path)))))
  return results
}

/** board-scenes.ts `loadSceneManifest`. */
async function loadSceneManifest(db, boardId, head) {
  if (!head.headRevisionId) dataError('The scene has no committed revision.')
  const root = `boardScenes/${boardId}`
  const revision = (await db.doc(`${root}/revisions/${head.headRevisionId}`).get()).data()
  if (
    !revision ||
    revision.generation !== head.generation ||
    revision.sceneFormatVersion !== SCENE_FORMAT_VERSION ||
    !Number.isSafeInteger(revision.pageCount) ||
    revision.pageCount < 1 ||
    revision.pageCount > MAX_PAGES ||
    !Number.isSafeInteger(revision.chunkCount) ||
    revision.chunkCount < 1 ||
    revision.chunkCount > MAX_CHUNKS
  )
    dataError('Invalid scene revision.')
  const pages = await getMany(
    db,
    Array.from(
      { length: revision.pageCount },
      (_, slot) => `${root}/revisions/${head.headRevisionId}/pages/${scenePageId(slot)}`,
    ),
  )
  const references = pages.flatMap((page) => {
    if (!page.exists || !Array.isArray(page.data()?.references)) dataError('Missing manifest page.')
    return page.data().references
  })
  if (
    references.length !== revision.chunkCount ||
    references.length > MAX_CHUNKS ||
    new Set(references.map((reference) => reference.chunkId)).size !== references.length ||
    manifestDigest(references, head.generation) !== revision.candidateDigest
  )
    dataError('Invalid manifest.')
  return { revision, references }
}

/** board-scenes.ts `loadSceneRevision`. */
async function loadSceneRevision(db, boardId, head) {
  const root = `boardScenes/${boardId}`
  const { references } = await loadSceneManifest(db, boardId, head)
  const snapshots = await getMany(
    db,
    references.map((reference) => `${root}/chunks/${reference.chunkId}`),
  )
  const chunks = snapshots.map((snapshot, slot) => {
    const chunk = snapshot.data()
    if (!chunk || chunk.digest !== references[slot].digest || chunk.generation !== head.generation)
      dataError('Missing scene chunk.')
    return { chunkId: snapshot.id, digest: chunk.digest, payload: chunk.payload }
  })
  try {
    return assembleScene(chunks)
  } catch (error) {
    throw new V1LoadError(error.message)
  }
}

// ---- reconcile.ts (fcddd8b): the live room -----------------------------------------------------

/** reconcile.ts `mergeDeltaRecordsOntoBase`: RTDB element records applied as LWW patches. */
export function mergeDeltaRecordsOntoBase(baseElements = [], deltaRecords = []) {
  const elements = new Map()
  for (const element of baseElements) if (element?.id) elements.set(element.id, { ...element })
  for (const record of deltaRecords) {
    if (!record?.id || typeof record.data !== 'string') continue
    let patch
    try {
      patch = JSON.parse(record.data)
    } catch {
      continue
    }
    if (!patch?.id || patch.id !== record.id) continue
    const existing = elements.get(patch.id)
    if (!existing) {
      if (
        typeof patch.type !== 'string' ||
        typeof patch.x !== 'number' ||
        typeof patch.y !== 'number' ||
        typeof patch.width !== 'number' ||
        typeof patch.height !== 'number'
      )
        continue
      elements.set(patch.id, patch)
      continue
    }
    const existingVersion = Number(existing.version ?? 0)
    const patchVersion = Number(patch.version ?? record.version ?? 0)
    const existingNonce = Number(existing.versionNonce ?? 0)
    const patchNonce = Number(patch.versionNonce ?? record.versionNonce ?? 0)
    const patchWins = patchVersion > existingVersion || (patchVersion === existingVersion && patchNonce < existingNonce)
    if (patchWins) elements.set(patch.id, { ...existing, ...patch })
  }
  return Array.from(elements.values())
}

/**
 * The room records a v1 client received for `generation` (board-scenes.ts `initializeBoardHistory`:
 * the legacy `elements` only for generation 1, then `generations/{generation}/elements`).
 */
export function roomRecords(room, generation) {
  if (!isObject(room)) return []
  const legacy = generation === 1 && isObject(room.elements) ? room.elements : {}
  const scoped = room.generations?.[generation]?.elements
  return Object.values({ ...legacy, ...(isObject(scoped) ? scoped : {}) })
}

/**
 * The scene with the room applied, and the ids whose element the room changed. A record for an
 * element the committed scene has compacted away (a `deletionLedger` entry with a newer or equal
 * stamp) is not applied: v1 kept compacted deletions out of every merge (reconcileElementsAndDeletionLedger).
 */
export function applyRoom(scene, records) {
  const compacted = new Map(
    (Array.isArray(scene.deletionLedger) ? scene.deletionLedger : [])
      .filter((entry) => entry?.compacted)
      .map((entry) => [entry.id, entry]),
  )
  const applicable = records.filter((record) => {
    const deletion = compacted.get(record?.id)
    if (!deletion) return true
    let patch
    try {
      patch = JSON.parse(record.data)
    } catch {
      return false
    }
    const stamp = {
      version: Number(patch.version ?? record.version ?? 0),
      versionNonce: Number(patch.versionNonce ?? record.versionNonce ?? 0),
    }
    return wins(stamp, { version: deletion.version, versionNonce: deletion.versionNonce })
  })
  const before = new Map(scene.elements.filter((element) => element?.id).map((element) => [element.id, element]))
  const elements = mergeDeltaRecordsOntoBase(scene.elements, applicable)
  const changedIds = elements
    .filter((element) =>
      before.get(element.id) !== undefined
        ? canonicalStringify(before.get(element.id)) !== canonicalStringify(element)
        : true,
    )
    .map((element) => element.id)
  return { scene: { ...scene, elements }, changedIds }
}

// ---- images (scene-assets.ts / board-assets.ts, fcddd8b) -----------------------------------------

const DATA_URL = /^data:([^;,]+)?(;base64)?,(.*)$/s

/** The bytes a v1 file record pointed at, or null: its dataURL, else its storagePath on this board. */
export async function v1FileBytes(bucket, boardId, file) {
  if (!isObject(file)) return null
  if (typeof file.dataURL === 'string' && file.dataURL) {
    const match = DATA_URL.exec(file.dataURL)
    if (!match) return null
    return match[2] ? Buffer.from(match[3], 'base64') : Buffer.from(decodeURIComponent(match[3]), 'utf8')
  }
  if (typeof file.storagePath !== 'string') return null
  const privatePath = /^users\/([^/]+)\/boards\/([^/]+)\/assets\/([^/]+)$/.exec(file.storagePath)
  const sharedPath = /^boards\/([^/]+)\/assets\/([^/]+)$/.exec(file.storagePath)
  const pathBoard = privatePath?.[2] ?? sharedPath?.[1]
  if (pathBoard !== boardId) return null
  try {
    const [bytes] = await bucket.file(file.storagePath).download()
    return bytes
  } catch (error) {
    if (error?.code === 404) return null
    throw error
  }
}

// ---- the whole open ------------------------------------------------------------------------------

/**
 * The old drawing of one board. `discovered` is where the board was found ({ ownerId, projectId },
 * the request's binding in v1). Returns `{ source: 'chunked' | 'embedded' | 'none', binding, head,
 * committed, withRoom, roomChangedIds, files }` where `committed` is the scene v1 served, `withRoom`
 * that scene with the live room applied, and `files` `{ id: Buffer | null }` per file record.
 */
export async function loadOldBoard({ db, rtdb, bucket, boardId, discovered = {} }) {
  const [headSnapshot, shareSnapshot] = await Promise.all([
    db.doc(`boardScenes/${boardId}`).get(),
    db.doc(`boardShares/${boardId}`).get(),
  ])
  const head = headSnapshot.data()
  const share = shareSnapshot.data()
  const binding = {
    ownerId: share?.ownerId ?? head?.ownerId ?? discovered.ownerId ?? null,
    projectId: share?.projectId ?? head?.projectId ?? discovered.projectId ?? null,
  }
  let source
  let committed
  if (head?.headRevisionId) {
    source = 'chunked'
    committed = await loadSceneRevision(db, boardId, head)
  } else {
    const privateBoard =
      binding.projectId && binding.ownerId
        ? (await db.doc(`users/${binding.ownerId}/projects/${binding.projectId}/boards/${boardId}`).get()).data()
        : undefined
    if (!isObject(privateBoard?.scene) && !isObject(share?.scene))
      return { source: 'none', binding, head, committed: null }
    source = 'embedded'
    // Unwrapped as the owner's v1 client read them (see workspaceValue). The v1 server bootstrap
    // packed them still wrapped, but the owner's open merged in the unwrapped local copy, whose
    // elements win equal stamps (board-editor.tsx Case 1: local first).
    committed = mergeScene(workspaceValue(privateBoard?.scene), workspaceValue(share?.scene))
  }
  const generation = Number.isSafeInteger(head?.generation) ? head.generation : 1
  const room = rtdb ? (await rtdb.ref(`boards/${boardId}`).get()).val() : null
  const { scene: withRoom, changedIds: roomChangedIds } = applyRoom(committed, roomRecords(room, generation))
  const files = {}
  for (const [id, file] of Object.entries(withRoom.files ?? {})) files[id] = await v1FileBytes(bucket, boardId, file)
  return { source, binding, head, committed, withRoom, roomChangedIds, files }
}
