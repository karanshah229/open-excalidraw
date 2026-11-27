// ADAPTER (Firebase emulators): an inventory of everything persisted in the backend,
// independent of the app's data model. Scenarios diff two inventories to get "documents /
// objects created per save", so the same code works for chunked scenes and for a single
// scene file plus metadata doc.
//
// - Firestore: one kindless collection-group query (allDescendants, no collection id)
//   returns every document in the database; with "Bearer owner" rules are bypassed.
// - Storage: the GCS-compatible JSON listing of the default bucket.
// - RTDB: the JSON size of the whole namespace.
import { PROJECT_ID } from '../../lib/paths.mjs'
import { emulatorUrl } from '../emulators.mjs'

const OWNER = { Authorization: 'Bearer owner' }

/** "boardScenes/abc/revisions/def" -> "boardScenes/revisions" (collection names only). */
const pattern = (docPath) =>
  docPath
    .split('/')
    .filter((_, i) => i % 2 === 0)
    .join('/')

async function firestoreDocs(config) {
  const base = `${emulatorUrl(config, 'firestore')}/v1/projects/${PROJECT_ID}/databases/(default)/documents`
  const response = await fetch(`${base}:runQuery`, {
    method: 'POST',
    headers: { ...OWNER, 'Content-Type': 'application/json' },
    body: JSON.stringify({ structuredQuery: { from: [{ allDescendants: true }] } }),
  })
  if (!response.ok) throw new Error(`Firestore inventory failed: ${response.status}`)
  const rows = await response.json()
  const prefix = `projects/${PROJECT_ID}/databases/(default)/documents/`
  return rows
    .filter((r) => r.document)
    .map((r) => ({
      path: r.document.name.slice(prefix.length),
      bytes: Buffer.byteLength(JSON.stringify(r.document.fields ?? {})),
    }))
}

async function storageObjects(config) {
  const bucket = `${PROJECT_ID}.appspot.com`
  const items = []
  let pageToken = ''
  do {
    const url = `${emulatorUrl(config, 'storage')}/storage/v1/b/${bucket}/o?maxResults=1000${pageToken ? `&pageToken=${pageToken}` : ''}`
    const body = await fetch(url, { headers: OWNER }).then((r) => r.json())
    for (const item of body.items ?? []) items.push({ path: item.name, bytes: Number(item.size || 0) })
    pageToken = body.nextPageToken || ''
  } while (pageToken)
  return items
}

async function rtdbBytes(config) {
  const text = await fetch(`${emulatorUrl(config, 'database')}/.json?ns=${PROJECT_ID}`, { headers: OWNER }).then((r) =>
    r.text(),
  )
  return text === 'null' ? 0 : Buffer.byteLength(text)
}

/** Snapshot of the backend. Paths are kept so diffs can be grouped by pattern. */
export async function takeInventory(config) {
  const [docs, objects, rtdb] = await Promise.all([firestoreDocs(config), storageObjects(config), rtdbBytes(config)])
  return { docs, objects, rtdb, at: Date.now() }
}

/** What was added between two inventories (counts, bytes, and per-collection breakdown). */
export function diffInventory(before, after) {
  const known = (list) => new Set(list.map((x) => x.path))
  const beforeDocs = known(before.docs)
  const beforeObjects = known(before.objects)
  const newDocs = after.docs.filter((d) => !beforeDocs.has(d.path))
  const newObjects = after.objects.filter((o) => !beforeObjects.has(o.path))
  const byCollection = {}
  for (const d of newDocs) byCollection[pattern(d.path)] = (byCollection[pattern(d.path)] || 0) + 1
  const byPrefix = {}
  for (const o of newObjects) {
    const key = o.path.split('/').slice(0, 1).join('/')
    byPrefix[key] = (byPrefix[key] || 0) + 1
  }
  const bytes = (list) => list.reduce((t, x) => t + x.bytes, 0)
  return {
    firestore: {
      docsCreated: newDocs.length,
      docsDeleted: before.docs.filter((d) => !known(after.docs).has(d.path)).length,
      bytesCreated: bytes(newDocs),
      totalDocsAfter: after.docs.length,
      totalBytesAfter: bytes(after.docs),
      byCollection,
    },
    storage: {
      objectsCreated: newObjects.length,
      objectsDeleted: before.objects.filter((o) => !known(after.objects).has(o.path)).length,
      bytesCreated: bytes(newObjects),
      totalObjectsAfter: after.objects.length,
      totalBytesAfter: bytes(after.objects),
      byPrefix,
    },
    rtdb: { bytesBefore: before.rtdb, bytesAfter: after.rtdb },
  }
}
