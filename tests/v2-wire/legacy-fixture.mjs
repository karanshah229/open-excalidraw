// Test-only writer of legacy (v1) board content, through the Firestore emulator REST API with
// admin rights. There is no v1 client or v1 backend any more, so tests that need a board the v2
// core has to migrate seed it here instead. Two shapes:
//
// - Embedded (`seedLegacyBoard`): `scene` on the owner's private board metadata document, which
//   functions/src/v2/legacy-reader.ts migrates like a chunked one, plus an optional
//   `boardScenes/{id}` head without a committed revision (`legacyHead`).
// - Chunked (`seedLegacyChunkedBoard`): the `boardScenes/{id}` head, committed revisions (manifest
//   pages + content-addressed chunks, packed by `packLegacyScene` exactly as
//   functions/src/v2/legacy-scene-read.ts reads them), history entries, named versions and
//   speaker-note snapshots.
//
//   import { rectangle, seedLegacyBoard } from './legacy-fixture.mjs'
//   await seedLegacyBoard({ ownerId, projectId, boardId, elements: [rectangle('a', 100, 100)] })
//
// Every writer takes `{ host, project }` to target another emulator (default: the v2-wire block).
// With V2_TARGET=dev and no explicit host, writes go to the dev project through the Admin SDK
// (tests/v2-dev/e2e-dev-adapter.mjs; same document shapes, test-user boards only).
import { createHash } from 'node:crypto'

/** The default sort order (UTF-16 code units), written out. */
const byCodeUnit = (a, b) => Number(a > b) - Number(a < b)

const defaults = {
  host: `127.0.0.1:${process.env.V2_FIRESTORE_PORT ?? '9920'}`,
  project: process.env.V2_PROJECT ?? 'demo-image-persistence',
}

/** A complete Excalidraw rectangle as v1 stored it. */
export function rectangle(id, x, y, { width = 120, height = 80, index = 'a0', version = 3 } = {}) {
  return {
    id,
    type: 'rectangle',
    x,
    y,
    width,
    height,
    angle: 0,
    strokeColor: '#1e1e1e',
    backgroundColor: 'transparent',
    fillStyle: 'solid',
    strokeWidth: 2,
    strokeStyle: 'solid',
    roughness: 1,
    opacity: 100,
    groupIds: [],
    frameId: null,
    index,
    roundness: { type: 3 },
    seed: 1234,
    version,
    versionNonce: 98765,
    isDeleted: false,
    boundElements: null,
    updated: 1700000000000,
    link: null,
    locked: false,
  }
}

/** JS value → Firestore REST `Value` (Date → timestamp). */
export function firestoreValue(value) {
  if (value === null || value === undefined) return { nullValue: null }
  if (typeof value === 'boolean') return { booleanValue: value }
  if (typeof value === 'number')
    return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value }
  if (typeof value === 'string') return { stringValue: value }
  if (value instanceof Date) return { timestampValue: value.toISOString() }
  if (Array.isArray(value)) return { arrayValue: { values: value.map(firestoreValue) } }
  return { mapValue: { fields: firestoreFields(value) } }
}

export function firestoreFields(object) {
  return Object.fromEntries(
    Object.entries(object)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => [key, firestoreValue(item)]),
  )
}

/** Merges `fields` into the document at `path` (creates it when missing), bypassing the rules. */
export async function adminPatch(path, fields, { host, project = defaults.project } = {}) {
  if (host === undefined && process.env.V2_TARGET === 'dev')
    return (await import('../v2-dev/e2e-dev-adapter.mjs')).adminPatch(path, fields)
  host ??= defaults.host
  const mask = Object.keys(fields)
    .map((field) => `updateMask.fieldPaths=${encodeURIComponent(field)}`)
    .join('&')
  const response = await fetch(`http://${host}/v1/projects/${project}/databases/(default)/documents/${path}?${mask}`, {
    method: 'PATCH',
    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: firestoreFields(fields) }),
  })
  if (!response.ok) throw new Error(`admin write ${path} failed: ${response.status} ${await response.text()}`)
  return response.json()
}

/**
 * Seeds legacy content for a board whose metadata document exists (or is created here) and that
 * has no v2 head yet. Nested arrays (line points) are not supported; rectangles are enough.
 */
export async function seedLegacyBoard({
  ownerId,
  projectId,
  boardId,
  elements,
  appState = { viewBackgroundColor: '#ffffff' },
  legacyHead = false,
  ...target
}) {
  await adminPatch(
    `users/${ownerId}/projects/${projectId}/boards/${boardId}`,
    { scene: { elements, appState, files: {} } },
    target,
  )
  if (legacyHead) await adminPatch(`boardScenes/${boardId}`, { ownerId, projectId }, target)
}

// ---- chunked legacy scenes ---------------------------------------------------------------------

const LEGACY_SCENE_FORMAT_VERSION = 1
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex')
const pageId = (slot) => String(slot).padStart(6, '0')
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

/** v1's canonical JSON: sorted object keys, undefined members dropped. */
export function canonicalStringify(value) {
  const normalise = (item) => {
    if (Array.isArray(item)) return item.map((entry) => (entry === undefined ? null : normalise(entry)))
    if (!isObject(item)) return item
    return Object.fromEntries(
      Object.keys(item)
        .sort(byCodeUnit)
        .filter((key) => item[key] !== undefined)
        .map((key) => [key, normalise(item[key])]),
    )
  }
  return JSON.stringify(normalise(value))
}

/**
 * Packs a scene the way v1 stored it: records (`$header`, `$appState`, `element:{id}` with its
 * order, `file:{id}`, `extra:{key}`) split into chunks of `recordsPerChunk` records; each chunk's
 * payload is the canonical JSON of its records and its id/digest the payload's SHA-256. Returns the
 * chunks, the manifest references and the manifest digest for `generation`.
 */
export function packLegacyScene(scene, { generation = 1, recordsPerChunk = 2 } = {}) {
  const records = [
    { key: '$header', kind: 'header', value: { hasFiles: scene.files !== undefined } },
    { key: '$appState', kind: 'appState', value: scene.appState ?? {} },
    ...scene.elements.map((element, order) => ({ key: `element:${element.id}`, kind: 'element', value: element, order })),
    ...Object.entries(scene.files ?? {}).map(([id, file]) => ({ key: `file:${id}`, kind: 'file', value: file })),
    ...Object.keys(scene)
      .filter((key) => !['elements', 'appState', 'files'].includes(key) && scene[key] !== undefined)
      .map((key) => ({ key: `extra:${key}`, kind: 'extra', value: scene[key] })),
  ]
  const chunks = []
  for (let start = 0; start < records.length; start += recordsPerChunk) {
    const payload = canonicalStringify(records.slice(start, start + recordsPerChunk))
    const digest = sha256(payload)
    chunks.push({ chunkId: digest, digest, payload })
  }
  const references = chunks.map(({ chunkId, digest }) => ({ chunkId, digest }))
  const candidateDigest = sha256(
    canonicalStringify({ sceneFormatVersion: LEGACY_SCENE_FORMAT_VERSION, generation, references }),
  )
  return { chunks, references, candidateDigest }
}

/** Writes one committed legacy revision (manifest page + chunks) of `generation`. */
async function writeLegacyRevision(boardId, revisionId, scene, generation, target) {
  const root = `boardScenes/${boardId}`
  const { chunks, references, candidateDigest } = packLegacyScene(scene, { generation })
  for (const chunk of chunks)
    await adminPatch(`${root}/chunks/${chunk.chunkId}`, { payload: chunk.payload, digest: chunk.digest, generation, kind: 'records' }, target)
  await adminPatch(`${root}/revisions/${revisionId}/pages/${pageId(0)}`, { references }, target)
  await adminPatch(
    `${root}/revisions/${revisionId}`,
    { generation, sceneFormatVersion: LEGACY_SCENE_FORMAT_VERSION, pageCount: 1, chunkCount: chunks.length, candidateDigest },
    target,
  )
}

/** Writes a legacy note snapshot (`{ slideId: text }`) and returns its id. */
async function writeLegacyNotes(boardId, notesRevisionId, notes, target) {
  const root = `boardScenes/${boardId}/noteRevisions/${notesRevisionId}`
  const snapshot = Object.fromEntries(
    Object.entries(notes).map(([slideId, text]) => [slideId, { text, revision: 1, updatedAt: '2026-01-01T00:00:00.000Z' }]),
  )
  await adminPatch(`${root}/pages/${pageId(0)}`, { notes: snapshot }, target)
  await adminPatch(root, { pageCount: 1, createdAt: new Date().toISOString() }, target)
  return notesRevisionId
}

/**
 * Seeds a chunked legacy board with history.
 *
 * `revisions`: oldest first, the last one is the committed head. Each is
 * `{ scene, createdAt: Date, actorUid?, named?: string, notes?: { slideId: text } }`: every
 * revision but the head becomes a history entry (`versions/{id}` with `serverCreatedAt`, expiring
 * 30 days later); `named` adds a named version; `notes` a note snapshot referenced by the entry.
 * `notes` at the top level is the head's current note snapshot. Returns the revision ids (same order).
 */
export async function seedLegacyChunkedBoard({ ownerId, projectId, boardId, revisions, notes, generation = 1, ...target }) {
  const ids = []
  for (const [index, revision] of revisions.entries()) {
    const revisionId = `rev_${index}_${boardId}`.slice(0, 160)
    ids.push(revisionId)
    await writeLegacyRevision(boardId, revisionId, revision.scene, generation, target)
    const notesRevisionId = revision.notes ? await writeLegacyNotes(boardId, `notes_${index}`, revision.notes, target) : null
    if (index === revisions.length - 1) continue
    const createdAt = revision.createdAt ?? new Date()
    await adminPatch(
      `boardScenes/${boardId}/versions/entry_${index}`,
      {
        sceneRevisionId: revisionId,
        sceneGeneration: generation,
        serverCreatedAt: createdAt,
        expiresAt: new Date(createdAt.getTime() + 30 * 24 * 60 * 60 * 1000),
        actorUid: revision.actorUid ?? ownerId,
        ...(notesRevisionId ? { notesRevisionId } : {}),
      },
      target,
    )
    if (revision.named)
      await adminPatch(
        `boardScenes/${boardId}/versions/named_${index}`,
        {
          kind: 'named',
          revisionId,
          generation,
          name: revision.named,
          createdAt,
          createdBy: revision.actorUid ?? ownerId,
          ...(notesRevisionId ? { notesRevisionId } : {}),
        },
        target,
      )
  }
  const headNotes = notes ? await writeLegacyNotes(boardId, 'notes_head', notes, target) : null
  await adminPatch(
    `boardScenes/${boardId}`,
    {
      ownerId,
      projectId,
      headRevisionId: ids[ids.length - 1],
      generation,
      historyProtocolVersion: 1,
      restoreFence: 0,
      ...(headNotes ? { notesRevisionId: headNotes } : {}),
    },
    target,
  )
  return ids
}
