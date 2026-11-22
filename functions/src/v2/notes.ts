/**
 * Speaker notes on v2 boards. Notes stay outside scene objects: current notes live in
 * `slideNotes/{boardId}/notes/{slideId}` and are served by the `slideNotes` callable only (no
 * rules match these paths, so clients cannot read them directly). Migration copies a legacy board's
 * note snapshot into these documents (legacy-notes.ts), so they alone hold the current notes.
 *
 * Version notes: v2 versions are scene objects only, so the checkpoint trigger stores the notes of
 * each version it keeps under `slideNotes/{boardId}/versions/{versionId}` (pages of text).
 */
import { getFirestore, Timestamp, type Transaction } from 'firebase-admin/firestore'

export const notesVersionPath = (boardId: string, versionId: string) => `slideNotes/${boardId}/versions/${versionId}`
const PAGE_BYTES = 400 * 1024
const MAX_PAGES = 100
const pageId = (slot: number) => String(slot).padStart(6, '0')

/** All current notes of a board as text (empty notes omitted). Reads join `tx`. */
export async function loadCurrentNotes(boardId: string, tx?: Transaction): Promise<Record<string, string>> {
  const query = getFirestore().collection(`slideNotes/${boardId}/notes`)
  const docs = (tx ? await tx.get(query) : await query.get()).docs
  const notes: Record<string, string> = Object.create(null)
  for (const doc of docs) {
    const text = doc.data().text
    if (typeof text === 'string' && text) notes[doc.id] = text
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

/** Stores `load()`'s notes as the notes of `versionId`, unless that version already has notes. */
export async function storeVersionNotes(
  boardId: string,
  versionId: string,
  load: () => Promise<Record<string, string>>,
): Promise<'created' | 'exists'> {
  const db = getFirestore()
  const ref = db.doc(notesVersionPath(boardId, versionId))
  if ((await ref.get()).exists) return 'exists'
  const pages = paginate(await load()).slice(0, MAX_PAGES)
  const batch = db.batch()
  pages.forEach((notes, slot) => batch.set(ref.collection('pages').doc(pageId(slot)), { notes }))
  batch.set(ref, { pageCount: pages.length, createdAt: Timestamp.now() })
  await batch.commit()
  return 'created'
}

/**
 * Stores the board's current notes as the notes of `versionId` (idempotent). Called before the
 * version document is created, so a listed version always has its notes.
 */
export function snapshotVersionNotes(boardId: string, versionId: string): Promise<'created' | 'exists'> {
  return storeVersionNotes(boardId, versionId, () => loadCurrentNotes(boardId))
}

/** Notes of one version as text; an empty map when the version has no snapshot. */
export async function loadVersionNotes(boardId: string, versionId: string): Promise<Record<string, string>> {
  const ref = getFirestore().doc(notesVersionPath(boardId, versionId))
  const root = (await ref.get()).data()
  if (!root) return {}
  const count = Math.min(Number.isInteger(root.pageCount) ? root.pageCount : 0, MAX_PAGES)
  const pages = await Promise.all(Array.from({ length: count }, (_, slot) => ref.collection('pages').doc(pageId(slot)).get()))
  const notes: Record<string, string> = {}
  for (const page of pages) Object.assign(notes, page.data()?.notes ?? {})
  return notes
}

/** Removes a version's notes snapshot (history cleanup). */
export async function deleteVersionNotes(boardId: string, versionId: string): Promise<void> {
  const ref = getFirestore().doc(notesVersionPath(boardId, versionId))
  const pages = await ref.collection('pages').listDocuments()
  await Promise.all(pages.map((page) => page.delete()))
  await ref.delete()
}
