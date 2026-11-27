import { getFirestore } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { canAccessAsset, canReadSpeakerNotes, isAssetParentActive } from './asset-policy.js';
import { loadCurrentNotes, loadVersionNotes } from './v2/notes.js';
import { enforceAppCheck, syncAccessFunctionRegion } from './v2/params.js';
const ID = /^[\w-]{1,160}$/;
export const MAX_NOTE_LENGTH = 20000;
const OPERATIONS = ['read', 'write', 'list', 'version'];
const RECEIPT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * Speaker notes. Notes are never included in scene objects or live element records; they live in
 * `slideNotes/{boardId}/notes/{slideId}` and are reachable only through this callable.
 *
 * Operations: `read`/`write` one slide's note; `list` all current notes of the board and
 * `version` the notes of one history version (both read-authorized, for history previews).
 * Writes compare `revision` (a stale base answers `conflict: true`) and are idempotent per
 * `mutationId` (receipt under `slideNotes/{boardId}/receipts/{mutationId}`, expires after 30 days).
 */
export const slideNotes = onCall({ region: syncAccessFunctionRegion, enforceAppCheck: enforceAppCheck.value() }, async (request) => {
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
        const projectPolicy = (await transaction.get(db.doc(`projectShares/${resolvedProjectId}`))).data();
        // Only the owner's own project policy is the parent (project ids are client-chosen).
        const parentPolicy = projectPolicy?.ownerId === ownerId ? projectPolicy : undefined;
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
        const noteRef = db.doc(`slideNotes/${boardId}/notes/${slideId}`);
        const receiptRef = db.doc(`slideNotes/${boardId}/receipts/${operation === 'write' ? mutationId : '_'}`);
        const receipt = operation === 'write' ? (await transaction.get(receiptRef)).data() : undefined;
        const existing = (await transaction.get(noteRef)).data();
        const current = {
            text: existing?.text ?? '',
            revision: existing?.revision ?? 0,
            updatedAt: existing?.updatedAt ?? null,
        };
        if (operation === 'read')
            return { ...current, conflict: false };
        if (receipt) {
            if (receipt.actorUid !== uid || receipt.slideId !== slideId || receipt.text !== text)
                throw new HttpsError('already-exists', 'Note mutation identity was reused.');
            return receipt.result;
        }
        if (existing?.mutationId === mutationId)
            return { ...current, conflict: false };
        if (revision !== current.revision)
            return { ...current, conflict: true };
        const next = { text, revision: current.revision + 1, updatedAt: new Date().toISOString() };
        // `v2: true` tells the migration's note flattening (v2/legacy-notes.ts) never to replace this note.
        transaction.set(noteRef, { ...next, mutationId, updatedBy: uid, v2: true });
        transaction.create(receiptRef, {
            actorUid: uid,
            slideId,
            text,
            result: { ...next, conflict: false },
            expiresAt: new Date(Date.now() + RECEIPT_TTL_MS),
        });
        return { ...next, conflict: false };
    });
});
