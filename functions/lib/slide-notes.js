import { assertContentWritable, publishContentVersion } from './board-history-model.js';
import { loadNoteSnapshot, writeNoteSnapshot } from './board-history-notes.js';
import { getFirestore } from 'firebase-admin/firestore';
import { defineBoolean, defineString } from 'firebase-functions/params';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { canAccessAsset, canReadSpeakerNotes, isAssetParentActive } from './asset-policy.js';
import { loadCurrentNotes, loadLegacyNotes, loadVersionNotes, resolveV2Note } from './v2/notes.js';
const region = defineString('SYNC_ACCESS_FUNCTION_REGION');
const enforceAppCheck = defineBoolean('ASSET_ENFORCE_APP_CHECK', { default: true });
const ID = /^[\w-]{1,160}$/;
export const MAX_NOTE_LENGTH = 20000;
const OPERATIONS = ['read', 'write', 'list', 'version'];
/**
 * Notes are never included in board scene documents or public element replication.
 *
 * Operations: `read`/`write` one slide's note; `list` all current notes of the board and
 * `version` the notes of one v2 history version (both read-authorized, for history previews).
 *
 * v2 boards (`sceneHeads/{boardId}` exists) ignore the legacy `boardScenes` head for writes: no
 * generation/fence requirement, no legacy note snapshot or version publication. The legacy snapshot
 * only supplies the current text of slides not written since the migration (see v2/notes.ts).
 */
export const slideNotes = onCall({ region, enforceAppCheck: enforceAppCheck.value() }, async (request) => {
    if (!request.auth)
        throw new HttpsError('unauthenticated', 'Sign in to access speaker notes.');
    const { boardId, slideId, projectId, operation, text, revision, mutationId, versionId } = request.data ?? {};
    const perSlide = operation === 'read' || operation === 'write';
    if (typeof boardId !== 'string' ||
        !ID.test(boardId) ||
        !OPERATIONS.includes(operation) ||
        (perSlide && (typeof slideId !== 'string' || !ID.test(slideId))) ||
        (operation === 'version' && (typeof versionId !== 'string' || !ID.test(versionId))) ||
        (projectId !== undefined && (typeof projectId !== 'string' || !ID.test(projectId)))) {
        throw new HttpsError('invalid-argument', 'Invalid note request.');
    }
    if (operation === 'write' &&
        (typeof text !== 'string' ||
            text.length > MAX_NOTE_LENGTH ||
            !Number.isSafeInteger(revision) ||
            revision < 0 ||
            typeof mutationId !== 'string' ||
            !ID.test(mutationId))) {
        throw new HttpsError('invalid-argument', 'Invalid note content or revision.');
    }
    const db = getFirestore(), uid = request.auth.uid;
    return db.runTransaction(async (transaction) => {
        const shared = (await transaction.get(db.doc(`boardShares/${boardId}`))).data();
        const ownerId = shared?.ownerId ?? uid;
        const resolvedProjectId = shared?.projectId ?? shared?.sourceProjectId ?? projectId;
        if (typeof ownerId !== 'string' ||
            !ID.test(ownerId) ||
            typeof resolvedProjectId !== 'string' ||
            !ID.test(resolvedProjectId)) {
            throw new HttpsError('permission-denied', 'Board editor access required.');
        }
        const parentPolicy = (await transaction.get(db.doc(`projectShares/${resolvedProjectId}`))).data();
        const project = (await transaction.get(db.doc(`users/${ownerId}/projects/${resolvedProjectId}`))).data();
        const board = (await transaction.get(db.doc(`users/${ownerId}/projects/${resolvedProjectId}/boards/${boardId}`))).data();
        const allowed = shared
            ? operation !== 'write'
                ? canReadSpeakerNotes(shared, request.auth, parentPolicy)
                : canAccessAsset(shared, request.auth, true, parentPolicy)
            : ownerId === uid && (!parentPolicy || canAccessAsset(parentPolicy, request.auth, true));
        if (!allowed || !isAssetParentActive(project) || !isAssetParentActive(board)) {
            throw new HttpsError('permission-denied', 'Board editor access required.');
        }
        if (operation === 'list')
            return { notes: await loadCurrentNotes(boardId, transaction) };
        if (operation === 'version')
            return { notes: await loadVersionNotes(boardId, versionId) };
        const migrated = (await transaction.get(db.doc(`sceneHeads/${boardId}`))).exists;
        const storedHead = (await transaction.get(db.doc(`boardScenes/${boardId}`))).data();
        // v2 owns migrated boards: the legacy head no longer governs note writes.
        const head = migrated ? undefined : storedHead;
        const receiptRef = operation === 'write'
            ? db.doc(migrated
                ? `slideNotes/${boardId}/receipts/${mutationId}`
                : `boardScenes/${boardId}/noteReceipts/${mutationId}`)
            : null;
        const receipt = receiptRef ? (await transaction.get(receiptRef)).data() : null;
        const snapshot = head ? await loadNoteSnapshot(boardId, head.notesRevisionId ?? null, transaction) : null;
        const legacyNotes = migrated ? await loadLegacyNotes(boardId, storedHead, transaction) : null;
        const noteRef = db.doc(`slideNotes/${boardId}/notes/${slideId}`);
        const existingRaw = (await transaction.get(noteRef)).data();
        const existing = snapshot
            ? snapshot[slideId]
            : migrated
                ? resolveV2Note(slideId, existingRaw, legacyNotes)
                : existingRaw;
        const current = {
            text: existing?.text ?? '',
            revision: existing?.revision ?? 0,
            updatedAt: existing?.updatedAt ?? null,
        };
        if (operation === 'read')
            return { ...current, conflict: false };
        if (receipt) {
            if (receipt.actorUid !== uid ||
                receipt.slideId !== slideId ||
                receipt.text !== text ||
                receipt.generation !== (migrated ? 1 : (request.data.generation ?? request.data.expectedGeneration ?? 1)))
                throw new HttpsError('already-exists', 'Note mutation identity was reused.');
            return receipt.result;
        }
        if (head) {
            if (!Number.isInteger(request.data.generation ?? request.data.expectedGeneration) ||
                !Number.isInteger(request.data.expectedFence))
                throw new HttpsError('invalid-argument', 'Generation and restore fence are required.');
            assertContentWritable(head, request.data.generation ?? request.data.expectedGeneration, request.data.expectedFence);
        }
        if (existingRaw?.mutationId === mutationId &&
            (migrated ? existingRaw?.v2 === true : !head || existingRaw?.generation === head.generation))
            return { ...current, conflict: false };
        if (revision !== current.revision)
            return { ...current, conflict: true };
        const next = { text, revision: current.revision + 1, updatedAt: new Date().toISOString() };
        if (head)
            publishContentVersion(transaction, boardId, head, { uid }, `note_${mutationId}`, {
                notesRevisionId: writeNoteSnapshot(transaction, boardId, { ...snapshot, [slideId]: next }),
            }, 'speaker-note');
        const generation = head?.generation ?? 1;
        transaction.set(noteRef, {
            ...next,
            mutationId,
            updatedBy: uid,
            generation,
            ...(migrated ? { v2: true } : {}),
        });
        transaction.create(receiptRef, {
            actorUid: uid,
            slideId,
            text,
            generation,
            result: { ...next, conflict: false },
            expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        });
        return { ...next, conflict: false };
    });
});
