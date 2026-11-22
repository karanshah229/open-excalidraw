/** Firestore helpers for v2 heads and versions (Admin SDK). */
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import { FORMAT_VERSION, isRevision, SCENE_WRITE_REASONS, sceneHeadPath, sceneVersionPath, sceneVersionsPath, versionExpiresAtMs, } from './format.js';
export const headRef = (boardId) => getFirestore().doc(sceneHeadPath(boardId));
export const versionRef = (boardId, revision) => getFirestore().doc(sceneVersionPath(boardId, revision));
export const versionsCollection = (boardId) => getFirestore().collection(sceneVersionsPath(boardId));
export const millis = (value) => value instanceof Timestamp
    ? value.toMillis()
    : typeof value?.toMillis === 'function'
        ? value.toMillis()
        : NaN;
export function writeReason(value) {
    return SCENE_WRITE_REASONS.includes(value) ? value : 'edit';
}
/** Minimal shape check for a head read from Firestore; null if unusable. */
export function readHead(data) {
    if (!data || data.formatVersion !== FORMAT_VERSION || !isRevision(data.revision) || typeof data.objectPath !== 'string')
        return null;
    return data;
}
/** Build a version document that keeps the object a head pointed at. */
export function versionFromHead(head, keptBecause, fileIds, verified) {
    const reason = writeReason(head.reason);
    const named = reason === 'named';
    const createdAtMs = Number.isFinite(millis(head.updatedAt)) ? millis(head.updatedAt) : Date.now();
    const expires = versionExpiresAtMs(createdAtMs, named);
    return {
        formatVersion: FORMAT_VERSION,
        revision: head.revision,
        objectPath: head.objectPath,
        sha256: verified?.sha256 ?? (typeof head.sha256 === 'string' ? head.sha256 : null),
        sizeBytes: verified?.sizeBytes ?? (Number.isFinite(head.sizeBytes) ? head.sizeBytes : 0),
        elementCount: verified?.elementCount ?? (Number.isFinite(head.elementCount) ? head.elementCount : 0),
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
/** True if any version document references `objectPath` (optionally ignoring one revision). */
export async function versionReferencesObject(boardId, objectPath, ignoreRevision) {
    const snapshot = await versionsCollection(boardId).where('objectPath', '==', objectPath).limit(2).get();
    return snapshot.docs.some((doc) => doc.data().revision !== ignoreRevision);
}
