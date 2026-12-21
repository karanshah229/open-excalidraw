/**
 * Old drawing vs new drawing, as data (pure; tests/v2-client/verify-boards.test.ts covers it).
 *
 * What is compared, and what is ignored (each ignore is a normalization the clients or the
 * migration apply by code, so it cannot change what a user sees):
 *
 * - Elements, per id, by content. Ignored: the transport fields `version`, `versionNonce`,
 *   `updated`, `lastModifiedBy` (client merge.ts TRANSPORT_FIELDS: replication metadata, not an
 *   edit; the migration fills a missing `version`/`versionNonce` with 1/0, migrate-common.ts
 *   `legacyToSceneObject`).
 * - Deleted and absent are equal: only elements without `isDeleted: true` are compared. v1 kept
 *   compacted deletions only as `deletionLedger` metadata (scene-deletion-ledger.ts), v2 prunes old
 *   tombstones at save time (format.ts `isExpiredTombstone`), and Excalidraw draws neither.
 * - Order: the stacking order of the elements both sides show (Excalidraw draws in array order;
 *   both clients pass the array through `restoreElements`, which keeps it). Not normalized: the v2
 *   readers sort an out-of-index-order scene by fractional `index` (scene-deltas.ts `foldDeltas`),
 *   which can restack a v1 scene, so an order change is reported.
 * - appState: `viewBackgroundColor` (both clients draw `value || 'transparent'`: v1 board-editor.tsx,
 *   v2 use-board-persistence.ts `initialDataFor`), `gridModeEnabled`, `objectsSnapModeEnabled`
 *   (Excalidraw's default `false` when absent). Ignored: `theme` (both clients replace it with the
 *   user's theme on open) and every other v1 key (the migration keeps only the persisted keys,
 *   format.ts `pickPersistedAppState`; scroll, zoom, selection and tool state are not the drawing).
 *   Their names are listed as `appState.ignoredOldKeys`.
 * - Images: for every image a shown element uses (`fileId` of a non-deleted image element), the
 *   bytes on each side (sha256) and the `mimeType`. Ignored: `dataURL`/`storagePath` in file
 *   metadata (the migration moves bytes to `boards/{id}/files/{fileId}` and strips both,
 *   format.ts `toFileMetadata`), and file records no shown element uses (nothing draws them; v2's
 *   `fileIds` also lists images of deleted elements, format.ts `collectFileIds`). Their counts are
 *   reported as `files.unusedOld`/`files.unusedNew`.
 * - Non-scene top-level fields of v1 scenes (`deletionLedger` and other extras) are dropped by the
 *   migration (migrate-legacy.ts `droppedFields`); compacted deletions in the ledger are absent
 *   elements (see above).
 *
 * Also counted: elements whose JSON still carries v1's Firestore nested-array wrapper
 * (`_agenticWhiteboardNestedArray`, v1 workspace-api.ts `firestoreValue`), which the v1 workspace
 * reader removed (`workspaceValue`) but neither the v1 bootstrap nor the migration did.
 */
import { createHash } from 'node:crypto'

export const TRANSPORT_FIELDS = ['version', 'versionNonce', 'updated', 'lastModifiedBy']
export const COMPARED_APP_STATE_KEYS = ['viewBackgroundColor', 'gridModeEnabled', 'objectsSnapModeEnabled']
export const PERSISTED_APP_STATE_KEYS = ['theme', ...COMPARED_APP_STATE_KEYS]
export const NESTED_ARRAY_KEYS = ['_agenticWhiteboardNestedArray', '__agentic_whiteboard_nested_array__']

/** The normalizations this comparison applies, for the report (each justified in the header above). */
export const NORMALIZATIONS = [
  'transport fields ignored: version, versionNonce, updated, lastModifiedBy (merge.ts TRANSPORT_FIELDS; legacyToSceneObject defaults)',
  'deleted == absent: only non-deleted elements compared (v1 compacted deletionLedger, v2 tombstone pruning)',
  'appState: viewBackgroundColor (|| "transparent" in both clients), gridModeEnabled, objectsSnapModeEnabled (false when absent); theme ignored (both clients use the user theme); other v1 keys dropped by pickPersistedAppState',
  'images: bytes (sha256) and mimeType of images used by shown elements; dataURL/storagePath metadata stripped by toFileMetadata; unused file records not compared',
  'v1 non-scene fields (deletionLedger, extras) dropped by the migration (droppedFields)',
  'fractional index keys: compared as stacking order (compareOrder), not as raw keys; v1 Excalidraw repaired out-of-order or duplicate keys on open (restore keeps list order), and the migration re-keys such lists in list order (indicesInListOrder)',
]

const isObject = (value) => Boolean(value && typeof value === 'object' && !Array.isArray(value))
const byCodeUnit = (a, b) => Number(a > b) - Number(a < b)

/** JSON with sorted keys and undefined members dropped (equal values give equal strings). */
export function canonical(value) {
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
  return JSON.stringify(normalise(value)) ?? 'null'
}

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

/** Elements a client shows: objects with an id and without `isDeleted: true` (a repeated id keeps its last copy). */
export function shownElements(elements) {
  const shown = new Map()
  for (const element of Array.isArray(elements) ? elements : [])
    if (isObject(element) && typeof element.id === 'string' && element.id && element.isDeleted !== true)
      shown.set(element.id, element)
    else if (isObject(element) && typeof element.id === 'string') shown.delete(element.id)
  return shown
}

/** Top-level keys whose values differ, transport fields ignored. */
export function changedFields(a, b) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  for (const field of TRANSPORT_FIELDS) keys.delete(field)
  keys.delete('index') // compared as stacking order (compareOrder)
  return [...keys].filter((key) => canonical(a[key]) !== canonical(b[key])).sort(byCodeUnit)
}

const hasNestedArrayWrapper = (element) => NESTED_ARRAY_KEYS.some((key) => JSON.stringify(element).includes(`"${key}"`))

function compareAppState(oldState = {}, newState = {}) {
  const normalized = (state) => ({
    viewBackgroundColor: state.viewBackgroundColor || 'transparent',
    gridModeEnabled: Boolean(state.gridModeEnabled),
    objectsSnapModeEnabled: Boolean(state.objectsSnapModeEnabled),
  })
  const a = normalized(oldState)
  const b = normalized(newState)
  return {
    changed: COMPARED_APP_STATE_KEYS.filter((key) => a[key] !== b[key]),
    ignoredOldKeys: Object.keys(oldState)
      .filter((key) => !PERSISTED_APP_STATE_KEYS.includes(key))
      .sort(byCodeUnit),
  }
}

/** Stacking order of the ids both sides show: null when equal, else the first position that differs. */
function compareOrder(oldShown, newShown) {
  const oldOrder = [...oldShown.keys()].filter((id) => newShown.has(id))
  const newOrder = [...newShown.keys()].filter((id) => oldShown.has(id))
  const position = oldOrder.findIndex((id, index) => newOrder[index] !== id)
  return position < 0 ? null : { position, common: oldOrder.length }
}

const imageIds = (shown) =>
  new Set(
    [...shown.values()]
      .filter((element) => element.type === 'image' && typeof element.fileId === 'string')
      .map((element) => element.fileId),
  )

/**
 * `old` / `next`: `{ scene: { elements, appState, files }, files: { [fileId]: bytes | null } }`.
 * For `old`, `scene.files` holds v1 file records; for `next`, the client's files (`mimeType`, `dataURL`).
 */
function compareFiles(old, next, oldShown, newShown) {
  const used = new Set([...imageIds(oldShown), ...imageIds(newShown)])
  const result = {
    used: used.size,
    missingOld: [],
    missingNew: [],
    missingBoth: [],
    bytesDiffer: [],
    mimeTypeDiffers: [],
    hashes: {},
  }
  for (const id of [...used].sort(byCodeUnit)) {
    const oldBytes = old.files?.[id] ?? null
    const newBytes = next.files?.[id] ?? null
    const oldHash = oldBytes ? sha256(oldBytes) : null
    const newHash = newBytes ? sha256(newBytes) : null
    result.hashes[id] = { old: oldHash, new: newHash }
    if (!oldHash && !newHash) result.missingBoth.push(id)
    else if (!oldHash) result.missingOld.push(id)
    else if (!newHash) result.missingNew.push(id)
    else if (oldHash !== newHash) result.bytesDiffer.push(id)
    const oldMime = old.scene.files?.[id]?.mimeType
    const newMime = next.scene.files?.[id]?.mimeType
    if (oldHash && newHash && oldMime !== newMime) result.mimeTypeDiffers.push(id)
  }
  result.unusedOld = Object.keys(old.scene.files ?? {}).filter((id) => !used.has(id)).length
  result.unusedNew = Object.keys(next.files ?? {}).filter((id) => !used.has(id)).length
  return result
}

/**
 * Compares an old and a new drawing. Returns `{ equal, categories, elements, order, appState,
 * files, nestedArrayWrappers }`; `categories` names what differs (`elements`, `order`, `appState`,
 * `files`). Images missing on both sides are not a difference (`files.missingBoth`, a warning).
 */
export function compareDrawings(old, next) {
  const oldShown = shownElements(old.scene.elements)
  const newShown = shownElements(next.scene.elements)
  const removed = [...oldShown.keys()].filter((id) => !newShown.has(id))
  const added = [...newShown.keys()].filter((id) => !oldShown.has(id))
  const changed = [...oldShown.keys()]
    .filter((id) => newShown.has(id))
    .map((id) => ({ id, fields: changedFields(oldShown.get(id), newShown.get(id)) }))
    .filter((entry) => entry.fields.length)
  const order = compareOrder(oldShown, newShown)
  const appState = compareAppState(old.scene.appState, next.scene.appState)
  const files = compareFiles(old, next, oldShown, newShown)
  const categories = []
  if (removed.length || added.length || changed.length) categories.push('elements')
  if (order) categories.push('order')
  if (appState.changed.length) categories.push('appState')
  if (files.missingOld.length || files.missingNew.length || files.bytesDiffer.length || files.mimeTypeDiffers.length)
    categories.push('files')
  return {
    equal: categories.length === 0,
    categories,
    elements: { old: oldShown.size, new: newShown.size, removed, added, changed },
    order,
    appState,
    files,
    nestedArrayWrappers: {
      old: [...oldShown.values()].filter(hasNestedArrayWrapper).length,
      new: [...newShown.values()].filter(hasNestedArrayWrapper).length,
    },
  }
}

/** One line for the console: counts and categories only, never content. */
export function describeDifference(comparison, pixels) {
  const { elements, files } = comparison
  const parts = []
  if (comparison.categories.includes('elements'))
    parts.push(
      `elements: ${elements.removed.length}/${elements.added.length}/${elements.changed.length} (removed/added/changed)`,
    )
  if (comparison.order) parts.push(`order: from position ${comparison.order.position}/${comparison.order.common}`)
  if (comparison.appState.changed.length) parts.push(`appState: ${comparison.appState.changed.join(',')}`)
  if (comparison.categories.includes('files'))
    parts.push(
      `files: missingNew=${files.missingNew.length} missingOld=${files.missingOld.length} bytes=${files.bytesDiffer.length} mime=${files.mimeTypeDiffers.length}`,
    )
  if (pixels !== undefined && pixels !== null) parts.push(`pixels: ${pixels}`)
  return parts.join(', ')
}
