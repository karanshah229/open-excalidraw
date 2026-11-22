/**
 * Speaker notes on v2 boards. Notes stay outside scene objects (as in v1): current notes live in
 * `slideNotes/{boardId}/notes/{slideId}` and are served by the `slideNotes` callable only (no
 * rules match these paths, so clients cannot read them directly).
 *
 * - Current notes. On a board migrated from the legacy core, the legacy head's note snapshot
 *   (`boardScenes/{id}.notesRevisionId`) stays authoritative for every slide that has not been
 *   written since; a note written under v2 carries `v2: true` and wins. The legacy documents are
 *   only read, never changed.
 * - Version notes. v2 versions are scene objects only, so the checkpoint trigger stores the notes
 *   of each version it keeps under `slideNotes/{boardId}/versions/{versionId}` (pages of text), and
 *   migration stores a pointer to the legacy snapshot of each migrated version.
 */
import { getFirestore, Timestamp, type DocumentData, type Transaction } from 'firebase-admin/firestore'
import { loadNoteSnapshot, type NoteSnapshot } from '../board-history-notes.js'

export const notesVersionPath = (boardId: string, versionId: string) => `slideNotes/${boardId}/versions/${versionId}`
const PAGE_BYTES = 400 * 1024
const MAX_PAGES = 100

/**
 * Resolves one slide's current note on a v2 board. `legacy` is the legacy head (or undefined) and
 * `legacyNotes` its snapshot (null when the head has no snapshot, in which case the documents are
 * authoritative, as they were for v1).
 */
export function resolveV2Note(
  slideId: string,
  raw: DocumentData | undefined,
  legacyNotes: NoteSnapshot | null,
): { text: string; revision: number; updatedAt: string | null } | undefined {
  if (raw?.v2 === true || !legacyNotes) return raw as { text: string; revision: number; updatedAt: string | null }
  return legacyNotes[slideId]
}

/** The legacy note snapshot that still governs a migrated board, or null. Reads join `tx`. */
export async function loadLegacyNotes(
  boardId: string,
  legacyHead: DocumentData | undefined,
  tx?: Transaction,
): Promise<NoteSnapshot | null> {
  if (!legacyHead?.notesRevisionId) return null
  try {
    return await loadNoteSnapshot(boardId, legacyHead.notesRevisionId, tx)
  } catch {
    // A swept or damaged legacy snapshot must not block v2 notes: fall back to the documents.
    return null
  }
}

/**
 * Migration: copies the legacy head's current note snapshot into `slideNotes/{id}/notes/*` as v2
 * notes, so the documents alone hold the current notes (after a v1 restore they may only exist in
 * the snapshot). Idempotent: a note already written under v2 is never touched; a v1-era document
 * is replaced by the snapshot's version (which is authoritative over it), and a v1-era document the
 * snapshot no longer has (removed by a v1 restore) becomes an empty v2 note. Returns the number of
 * notes written.
 */
export async function flattenLegacyNotes(boardId: string): Promise<number> {
  const db = getFirestore()
  return db.runTransaction(async (tx) => {
    const legacyHead = (await tx.get(db.doc(`boardScenes/${boardId}`))).data()
    const legacyNotes = await loadLegacyNotes(boardId, legacyHead, tx)
    if (!legacyNotes) return 0
    const docs = new Map(
      (await tx.get(db.collection(`slideNotes/${boardId}/notes`))).docs.map((doc) => [doc.id, doc.data()]),
    )
    let written = 0
    const write = (slideId: string, note: { text: string; revision: number; updatedAt: string | null }) => {
      tx.set(db.doc(`slideNotes/${boardId}/notes/${slideId}`), {
        text: note.text,
        revision: note.revision,
        updatedAt: note.updatedAt,
        generation: 1,
        v2: true,
        migratedFromLegacy: true,
      })
      written++
    }
    for (const [slideId, note] of Object.entries(legacyNotes)) {
      const existing = docs.get(slideId)
      if (existing?.v2 === true) continue
      write(slideId, {
        text: note?.text ?? '',
        // Revisions only grow, so a client holding the older document's revision sees a conflict.
        revision: Math.max(Number(note?.revision) || 0, Number(existing?.revision) || 0),
        updatedAt: note?.updatedAt ?? null,
      })
    }
    for (const [slideId, existing] of docs) {
      if (existing.v2 === true || Object.hasOwn(legacyNotes, slideId)) continue
      write(slideId, { text: '', revision: Number(existing.revision) || 0, updatedAt: existing.updatedAt ?? null })
    }
    return written
  })
}

/** All current notes of a v2 board as text (empty notes omitted). */
export async function loadCurrentNotes(boardId: string, tx?: Transaction): Promise<Record<string, string>> {
  const db = getFirestore()
  const legacyRef = db.doc(`boardScenes/${boardId}`)
  const legacyHead = (tx ? await tx.get(legacyRef) : await legacyRef.get()).data()
  const legacyNotes = await loadLegacyNotes(boardId, legacyHead, tx)
  const query = db.collection(`slideNotes/${boardId}/notes`)
  const docs = (tx ? await tx.get(query) : await query.get()).docs
  const notes: Record<string, string> = Object.create(null)
  if (legacyNotes) for (const [slideId, note] of Object.entries(legacyNotes)) if (note?.text) notes[slideId] = note.text
  for (const doc of docs) {
    const note = resolveV2Note(doc.id, doc.data(), legacyNotes)
    if (note?.text) notes[doc.id] = note.text
    else delete notes[doc.id]
  }
  return { ...notes }
}

function paginate(notes: Record<string, string>): Record<string, string>[] {
  const pages: Record<string, string>[] = []
  let page: Record<string, string> = {}
  let bytes = 2
  for (const [slideId, text] of Object.entries(notes).sort(([a], [b]) => a.localeCompare(b))) {
    const size = Buffer.byteLength(JSON.stringify({ [slideId]: text }))
    if (Object.keys(page).length && bytes + size > PAGE_BYTES) {
      pages.push(page)
      page = {}
      bytes = 2
    }
    page[slideId] = text
    bytes += size
  }
  if (Object.keys(page).length) pages.push(page)
  return pages
}

/**
 * Stores the board's current notes as the notes of `versionId` (idempotent: an existing snapshot is
 * kept). Called before the version document is created, so a listed version always has its notes.
 */
export async function snapshotVersionNotes(boardId: string, versionId: string): Promise<'created' | 'exists'> {
  const db = getFirestore()
  const ref = db.doc(notesVersionPath(boardId, versionId))
  if ((await ref.get()).exists) return 'exists'
  const pages = paginate(await loadCurrentNotes(boardId)).slice(0, MAX_PAGES)
  const batch = db.batch()
  pages.forEach((notes, slot) => batch.set(ref.collection('pages').doc(String(slot).padStart(6, '0')), { notes }))
  batch.set(ref, { pageCount: pages.length, createdAt: Timestamp.now() })
  await batch.commit()
  return 'created'
}

/** Migration: a migrated version's notes are the legacy snapshot it referenced (not copied). */
export async function linkLegacyVersionNotes(boardId: string, versionId: string, legacyNotesRevisionId: string) {
  await getFirestore()
    .doc(notesVersionPath(boardId, versionId))
    .set({ pageCount: 0, legacyNotesRevisionId, createdAt: Timestamp.now() }, { merge: true })
}

/** Notes of one version as text; an empty map when the version has no snapshot. */
export async function loadVersionNotes(boardId: string, versionId: string): Promise<Record<string, string>> {
  const db = getFirestore()
  const ref = db.doc(notesVersionPath(boardId, versionId))
  const root = (await ref.get()).data()
  if (!root) return {}
  if (typeof root.legacyNotesRevisionId === 'string') {
    const legacy = await loadNoteSnapshot(boardId, root.legacyNotesRevisionId).catch(() => ({}) as NoteSnapshot)
    return Object.fromEntries(Object.entries(legacy).flatMap(([id, note]) => (note?.text ? [[id, note.text]] : [])))
  }
  const count = Math.min(Number.isInteger(root.pageCount) ? root.pageCount : 0, MAX_PAGES)
  const pages = await Promise.all(
    Array.from({ length: count }, (_, slot) => ref.collection('pages').doc(String(slot).padStart(6, '0')).get()),
  )
  const notes: Record<string, string> = {}
  for (const page of pages) Object.assign(notes, page.data()?.notes ?? {})
  return notes
}

/** Removes a version's notes snapshot (history cleanup). */
export async function deleteVersionNotes(boardId: string, versionId: string): Promise<void> {
  const db = getFirestore()
  const ref = db.doc(notesVersionPath(boardId, versionId))
  const pages = await ref.collection('pages').listDocuments()
  await Promise.all(pages.map((page) => page.delete()))
  await ref.delete()
}
