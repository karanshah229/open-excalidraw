// Test-only writer of legacy (v1) board content, through the Firestore emulator REST API with
// admin rights. There is no v1 client any more, so tests that need a board the v2 core has to
// migrate seed it here instead.
//
// Shape written: the "embedded" legacy scene (`scene` on the owner's private board metadata
// document), which functions/src/v2/legacy-reader.ts migrates like a chunked one, plus an optional
// `boardScenes/{id}` head without a committed revision (`legacyHead`), so code that branches on
// the presence of a legacy head (slideNotes) sees one.
//
//   import { rectangle, seedLegacyBoard } from './legacy-fixture.mjs'
//   await seedLegacyBoard({ ownerId, projectId, boardId, elements: [rectangle('a', 100, 100)] })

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

/** JS value → Firestore REST `Value`. */
export function firestoreValue(value) {
  if (value === null || value === undefined) return { nullValue: null }
  if (typeof value === 'boolean') return { booleanValue: value }
  if (typeof value === 'number')
    return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value }
  if (typeof value === 'string') return { stringValue: value }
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
export async function adminPatch(path, fields, { host = defaults.host, project = defaults.project } = {}) {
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
