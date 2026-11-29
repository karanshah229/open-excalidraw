/**
 * Legacy (v1) speaker-note snapshots, read only by the migration (delete together with it).
 *
 * v1 kept a board's authoritative notes in a snapshot referenced by the legacy head
 * (`boardScenes/{id}.notesRevisionId` → `noteRevisions/{id}` with pages, inline or via
 * `noteChunks`), and each history entry referenced the snapshot of its time. The migration copies
 * both into the v2 note documents, so nothing reads the legacy snapshots afterwards.
 */
import { getFirestore, type DocumentData, type Transaction } from 'firebase-admin/firestore'
import { storeVersionNotes } from './notes.js'
import { readData } from './versions.js'

type LegacyNote = { text: string; revision: number; updatedAt: string | null }
type LegacyNoteSnapshot = Record<string, LegacyNote>

/** One page of a legacy note snapshot: inline notes, or a digest-checked note chunk. */
async function readNotePage(boardId: string, path: string, tx?: Transaction): Promise<LegacyNoteSnapshot> {
  const page = await readData(path, tx)
  const chunk = !page?.notes && page?.chunkId ? await readData(`boardScenes/${boardId}/noteChunks/${page.chunkId}`, tx) : undefined
  const notes = page?.notes || (chunk?.digest === page?.digest ? chunk?.notes : undefined)
  if (!notes) throw new Error('Missing legacy note page.')
  return notes
}

/** Reads one legacy note snapshot. Throws if it is missing or damaged. Reads join `tx`. */
async function loadLegacyNoteSnapshot(boardId: string, revisionId: string, tx?: Transaction): Promise<LegacyNoteSnapshot> {
  const root = `boardScenes/${boardId}/noteRevisions/${revisionId}`
  const manifest = await readData(root, tx)
  if (!manifest || !Number.isInteger(manifest.pageCount) || manifest.pageCount > 100)
    throw new Error('Missing legacy note manifest.')
  const result: LegacyNoteSnapshot = Object.create(null)
  for (let slot = 0; slot < manifest.pageCount; slot++)
    Object.assign(result, await readNotePage(boardId, `${root}/pages/${String(slot).padStart(6, '0')}`, tx))
  return result
}

/** The note documents to write for a legacy snapshot over the current documents (see flattenLegacyNotes). */
function flattenedNotes(legacy: LegacyNoteSnapshot, docs: Map<string, DocumentData>): [string, LegacyNote][] {
  const revisionOf = (value: unknown) => Number(value) || 0
  const fromSnapshot = Object.entries(legacy)
    .filter(([slideId]) => docs.get(slideId)?.v2 !== true)
    .map(([slideId, note]): [string, LegacyNote] => {
      // Revisions only grow, so a client holding the older document's revision sees a conflict.
      const revision = Math.max(revisionOf(note?.revision), revisionOf(docs.get(slideId)?.revision))
      return [slideId, { text: note?.text ?? '', revision, updatedAt: note?.updatedAt ?? null }]
    })
  const removedByRestore = [...docs]
    .filter(([slideId, existing]) => existing.v2 !== true && !Object.hasOwn(legacy, slideId))
    .map(([slideId, existing]): [string, LegacyNote] => [
      slideId,
      { text: '', revision: revisionOf(existing.revision), updatedAt: existing.updatedAt ?? null },
    ])
  return [...fromSnapshot, ...removedByRestore]
}

/**
 * Copies the legacy head's current note snapshot into `slideNotes/{id}/notes/*` (after a v1 restore
 * the notes may only exist in the snapshot). Idempotent: a note written under v2 (`v2: true`) is
 * never touched; a v1-era document is replaced by the snapshot's version (which is authoritative
 * over it), and a v1-era document the snapshot no longer has (removed by a v1 restore) becomes an
 * empty v2 note. A missing or damaged snapshot leaves the documents as they are. Returns the
 * number of notes written.
 */
export async function flattenLegacyNotes(boardId: string): Promise<number> {
  const db = getFirestore()
  return await db.runTransaction(async (tx) => {
    const legacyHead = await readData(`boardScenes/${boardId}`, tx)
    if (typeof legacyHead?.notesRevisionId !== 'string') return 0
    const legacyNotes = await loadLegacyNoteSnapshot(boardId, legacyHead.notesRevisionId, tx).catch(() => null)
    if (!legacyNotes) return 0
    const notes = await tx.get(db.collection(`slideNotes/${boardId}/notes`))
    const writes = flattenedNotes(legacyNotes, new Map(notes.docs.map((doc) => [doc.id, doc.data()])))
    for (const [slideId, note] of writes)
      tx.set(db.doc(`slideNotes/${boardId}/notes/${slideId}`), { ...note, v2: true, migratedFromLegacy: true })
    return writes.length
  })
}

/** Copies the text of a migrated version's legacy note snapshot into its v2 version notes. */
export async function copyLegacyVersionNotes(boardId: string, versionId: string, legacyNotesRevisionId: string) {
  await storeVersionNotes(boardId, versionId, async () => {
    const snapshot = await loadLegacyNoteSnapshot(boardId, legacyNotesRevisionId)
    return Object.fromEntries(Object.entries(snapshot).flatMap(([id, note]) => (note?.text ? [[id, note.text]] : [])))
  })
}
