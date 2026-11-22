/**
 * Legacy (v1) speaker-note snapshots, read only by the migration (delete together with it).
 *
 * v1 kept a board's authoritative notes in a snapshot referenced by the legacy head
 * (`boardScenes/{id}.notesRevisionId` → `noteRevisions/{id}` with pages, inline or via
 * `noteChunks`), and each history entry referenced the snapshot of its time. The migration copies
 * both into the v2 note documents, so nothing reads the legacy snapshots afterwards.
 */
import { getFirestore } from 'firebase-admin/firestore';
import { storeVersionNotes } from './notes.js';
/** Reads one legacy note snapshot. Throws if it is missing or damaged. Reads join `tx`. */
async function loadLegacyNoteSnapshot(boardId, revisionId, tx) {
    const db = getFirestore();
    const read = async (path) => {
        const ref = db.doc(path);
        return (tx ? await tx.get(ref) : await ref.get()).data();
    };
    const root = `boardScenes/${boardId}/noteRevisions/${revisionId}`;
    const manifest = await read(root);
    if (!manifest || !Number.isInteger(manifest.pageCount) || manifest.pageCount > 100)
        throw new Error('Missing legacy note manifest.');
    const result = Object.create(null);
    for (let slot = 0; slot < manifest.pageCount; slot++) {
        const page = await read(`${root}/pages/${String(slot).padStart(6, '0')}`);
        let notes = page?.notes;
        if (!notes && page?.chunkId) {
            const chunk = await read(`boardScenes/${boardId}/noteChunks/${page.chunkId}`);
            if (chunk && chunk.digest === page.digest)
                notes = chunk.notes;
        }
        if (!notes)
            throw new Error('Missing legacy note page.');
        Object.assign(result, notes);
    }
    return result;
}
/**
 * Copies the legacy head's current note snapshot into `slideNotes/{id}/notes/*` (after a v1 restore
 * the notes may only exist in the snapshot). Idempotent: a note written under v2 (`v2: true`) is
 * never touched; a v1-era document is replaced by the snapshot's version (which is authoritative
 * over it), and a v1-era document the snapshot no longer has (removed by a v1 restore) becomes an
 * empty v2 note. A missing or damaged snapshot leaves the documents as they are. Returns the
 * number of notes written.
 */
export async function flattenLegacyNotes(boardId) {
    const db = getFirestore();
    return db.runTransaction(async (tx) => {
        const legacyHead = (await tx.get(db.doc(`boardScenes/${boardId}`))).data();
        if (typeof legacyHead?.notesRevisionId !== 'string')
            return 0;
        const legacyNotes = await loadLegacyNoteSnapshot(boardId, legacyHead.notesRevisionId, tx).catch(() => null);
        if (!legacyNotes)
            return 0;
        const docs = new Map((await tx.get(db.collection(`slideNotes/${boardId}/notes`))).docs.map((doc) => [doc.id, doc.data()]));
        let written = 0;
        const write = (slideId, note) => {
            tx.set(db.doc(`slideNotes/${boardId}/notes/${slideId}`), { ...note, v2: true, migratedFromLegacy: true });
            written++;
        };
        for (const [slideId, note] of Object.entries(legacyNotes)) {
            const existing = docs.get(slideId);
            if (existing?.v2 === true)
                continue;
            write(slideId, {
                text: note?.text ?? '',
                // Revisions only grow, so a client holding the older document's revision sees a conflict.
                revision: Math.max(Number(note?.revision) || 0, Number(existing?.revision) || 0),
                updatedAt: note?.updatedAt ?? null,
            });
        }
        for (const [slideId, existing] of docs) {
            if (existing.v2 === true || Object.hasOwn(legacyNotes, slideId))
                continue;
            write(slideId, { text: '', revision: Number(existing.revision) || 0, updatedAt: existing.updatedAt ?? null });
        }
        return written;
    });
}
/** Copies the text of a migrated version's legacy note snapshot into its v2 version notes. */
export async function copyLegacyVersionNotes(boardId, versionId, legacyNotesRevisionId) {
    await storeVersionNotes(boardId, versionId, async () => {
        const snapshot = await loadLegacyNoteSnapshot(boardId, legacyNotesRevisionId);
        return Object.fromEntries(Object.entries(snapshot).flatMap(([id, note]) => (note?.text ? [[id, note.text]] : [])));
    });
}
