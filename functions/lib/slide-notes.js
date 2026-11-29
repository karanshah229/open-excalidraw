import { getFirestore } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { canAccessAsset, canReadSpeakerNotes, isAssetParentActive } from './asset-policy.js';
import { loadCurrentNotes, loadVersionNotes } from './v2/notes.js';
import { enforceAppCheck, syncAccessFunctionRegion } from './v2/params.js';
const ID = /^[\w-]{1,160}$/;
export const MAX_NOTE_LENGTH = 20000;
/** The ids each operation needs besides `boardId`. */
const OPERATION_IDS = new Map([
    ['read', ['slideId']],
    ['write', ['slideId']],
    ['list', []],
    ['version', ['versionId']],
]);
const RECEIPT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const isId = (value) => typeof value === 'string' && ID.test(value);
const optionalId = (value) => value === undefined || isId(value);
const validWrite = ({ text, revision, mutationId }) => typeof text === 'string' && text.length <= MAX_NOTE_LENGTH && Number.isSafeInteger(revision) && revision >= 0 && isId(mutationId);
/** Throws `invalid-argument` unless the request names valid ids for its operation (and valid content for a write). */
function parseRequest(data) {
    const ids = OPERATION_IDS.get(data.operation);
    if (!ids || !isId(data.boardId) || !ids.every((key) => isId(data[key])) || !optionalId(data.projectId))
        throw new HttpsError('invalid-argument', 'Invalid note request.');
    if (data.operation === 'write' && !validWrite(data))
        throw new HttpsError('invalid-argument', 'Invalid note content or revision.');
    return data;
}
function editorRequired() {
    throw new HttpsError('permission-denied', 'Board editor access required.');
}
/** Throws unless the caller may do `operation` on the board (owner, editor; readers and presenters read). */
async function authorize(tx, request, auth) {
    const db = getFirestore();
    const get = async (path) => (await tx.get(db.doc(path))).data();
    const shared = await get(`boardShares/${request.boardId}`);
    const ownerId = shared?.ownerId ?? auth.uid;
    const projectId = shared?.projectId ?? shared?.sourceProjectId ?? request.projectId;
    if (!isId(ownerId) || !isId(projectId))
        editorRequired();
    const projectPolicy = await get(`projectShares/${projectId}`);
    // Only the owner's own project policy is the parent (project ids are client-chosen).
    const parentPolicy = projectPolicy?.ownerId === ownerId ? projectPolicy : undefined;
    const project = await get(`users/${ownerId}/projects/${projectId}`);
    const board = await get(`users/${ownerId}/projects/${projectId}/boards/${request.boardId}`);
    if (!allowed(request.operation, shared, parentPolicy, ownerId, auth))
        editorRequired();
    if (!isAssetParentActive(project) || !isAssetParentActive(board))
        editorRequired();
}
function allowed(operation, shared, parent, ownerId, auth) {
    if (!shared)
        return ownerId === auth.uid && (!parent || canAccessAsset(parent, auth, true));
    return operation === 'write' ? canAccessAsset(shared, auth, true, parent) : canReadSpeakerNotes(shared, auth, parent);
}
const currentNote = (existing) => ({
    text: existing?.text ?? '',
    revision: existing?.revision ?? 0,
    updatedAt: existing?.updatedAt ?? null,
});
/** `read` one slide's note. */
async function readNote(tx, request) {
    const note = await tx.get(getFirestore().doc(`slideNotes/${request.boardId}/notes/${request.slideId}`));
    return { ...currentNote(note.data()), conflict: false };
}
/** `write` one slide's note: revision-checked, idempotent per mutationId (a receipt replays the result). */
async function writeNote(tx, request, uid) {
    const db = getFirestore();
    const { boardId, slideId, text, revision, mutationId } = request;
    const noteRef = db.doc(`slideNotes/${boardId}/notes/${slideId}`);
    const receiptRef = db.doc(`slideNotes/${boardId}/receipts/${mutationId}`);
    const receipt = (await tx.get(receiptRef)).data();
    const existing = (await tx.get(noteRef)).data();
    const current = currentNote(existing);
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
    tx.set(noteRef, { ...next, mutationId, updatedBy: uid, v2: true });
    tx.create(receiptRef, {
        actorUid: uid,
        slideId,
        text,
        result: { ...next, conflict: false },
        expiresAt: new Date(Date.now() + RECEIPT_TTL_MS),
    });
    return { ...next, conflict: false };
}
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
    const auth = request.auth;
    if (!auth)
        throw new HttpsError('unauthenticated', 'Sign in to access speaker notes.');
    const note = parseRequest(request.data ?? {});
    return await getFirestore().runTransaction(async (tx) => {
        await authorize(tx, note, auth);
        if (note.operation === 'list')
            return { notes: await loadCurrentNotes(note.boardId, tx) };
        if (note.operation === 'version')
            return { notes: await loadVersionNotes(note.boardId, note.versionId) };
        return note.operation === 'read' ? readNote(tx, note) : writeNote(tx, note, auth.uid);
    });
});
