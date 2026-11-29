/** Firestore helpers for v2 heads and versions (Admin SDK). */
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import { FORMAT_VERSION, HEAD_FORMAT_VERSIONS, isRevision, SCENE_WRITE_REASONS, sceneDeltasPath, sceneHeadPath, sceneVersionPath, sceneVersionsPath, versionExpiresAtMs, } from './format.js';
/** A document's data (undefined when missing), read inside `tx` when given. */
export async function readData(path, tx) {
    const ref = getFirestore().doc(path);
    return (tx ? await tx.get(ref) : await ref.get()).data();
}
export const headRef = (boardId) => getFirestore().doc(sceneHeadPath(boardId));
export const versionRef = (boardId, revision) => getFirestore().doc(sceneVersionPath(boardId, revision));
export const versionsCollection = (boardId) => getFirestore().collection(sceneVersionsPath(boardId));
export const deltasCollection = (boardId) => getFirestore().collection(sceneDeltasPath(boardId));
/** Millis of a Firestore Timestamp (or anything with `toMillis()`); NaN otherwise. */
export const millis = (value) => typeof value?.toMillis === 'function' ? value.toMillis() : Number.NaN;
export function writeReason(value) {
    return SCENE_WRITE_REASONS.includes(value) ? value : 'edit';
}
/** Minimal shape check for a head read from Firestore (format 2, or 3 with deltas); null if unusable. */
export function readHead(data) {
    if (!data ||
        !HEAD_FORMAT_VERSIONS.includes(data.formatVersion) ||
        !isRevision(data.revision) ||
        typeof data.objectPath !== 'string')
        return null;
    return data;
}
const finiteOr = (value, fallback) => (Number.isFinite(value) ? value : fallback);
/** Build a version document that keeps the object a head pointed at. */
export function versionFromHead(head, keptBecause, fileIds, verified) {
    const reason = writeReason(head.reason);
    const named = reason === 'named';
    const createdAtMs = finiteOr(millis(head.updatedAt), Date.now());
    const expires = versionExpiresAtMs(createdAtMs, named);
    return {
        formatVersion: FORMAT_VERSION,
        revision: head.revision,
        objectPath: head.objectPath,
        sha256: verified?.sha256 ?? (typeof head.sha256 === 'string' ? head.sha256 : null),
        sizeBytes: verified?.sizeBytes ?? finiteOr(head.sizeBytes, 0),
        elementCount: verified?.elementCount ?? finiteOr(head.elementCount, 0),
        fileIds,
        createdAt: Timestamp.fromMillis(createdAtMs),
        createdBy: typeof head.updatedBy === 'string' ? head.updatedBy : null,
        reason,
        keptBecause,
        label: named && typeof head.label === 'string' ? head.label : null,
        expiresAt: expires === null ? null : Timestamp.fromMillis(expires),
    };
}
/** Newest version by revision, or null. */
export async function latestVersion(boardId) {
    const snapshot = await versionsCollection(boardId).orderBy('revision', 'desc').limit(1).get();
    return snapshot.empty ? null : snapshot.docs[0].data();
}
/** True if any version document references `objectPath`. */
export async function versionReferencesObject(boardId, objectPath) {
    const snapshot = await versionsCollection(boardId).where('objectPath', '==', objectPath).limit(1).get();
    return !snapshot.empty;
}
