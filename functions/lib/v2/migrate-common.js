/** Types and building blocks shared by the migration paths (migrate.ts, migrate-legacy.ts). */
import { randomUUID } from 'node:crypto';
import { Timestamp } from 'firebase-admin/firestore';
import { createSceneObject, encodeSceneObject, HEAD_WRITE_FORMAT_VERSION, pickPersistedAppState, SCENE_CONTENT_TYPE, sceneObjectPath, sha256Hex, } from './format.js';
import { flattenLegacyNotes } from './legacy-notes.js';
import { createObject, deleteObjectIfExists } from './storage-io.js';
import { millis } from './versions.js';
export const emptyFilesReport = () => ({ copied: [], alreadyPresent: [], missing: [], rejected: [] });
export function summarizeHead(head) {
    return {
        ownerId: head.ownerId,
        projectId: head.projectId ?? null,
        revision: head.revision,
        objectPath: head.objectPath,
        sha256: head.sha256,
        sizeBytes: head.sizeBytes,
        elementCount: head.elementCount,
        updatedAtMs: millis(head.updatedAt),
    };
}
const versionOr = (value, fallback) => (Number.isFinite(value) ? value : fallback);
/**
 * Legacy content to a v2 scene object: persisted appState subset (as the client saves it), file
 * metadata only, and numeric version/versionNonce on every element (the v2 contract requires them;
 * Excalidraw always sets them, very old embedded scenes might not).
 */
export function legacyToSceneObject(scene) {
    const elements = (Array.isArray(scene.elements) ? scene.elements : []).map((element) => {
        const value = element;
        return { ...value, version: versionOr(value?.version, 1), versionNonce: versionOr(value?.versionNonce, 0) };
    });
    return createSceneObject({
        elements,
        appState: pickPersistedAppState(scene.appState ?? {}),
        files: scene.files ?? {},
    });
}
/** Uploads one scene object (create-only) and records its path in `uploaded` for clean-up. */
export async function uploadScene(boardId, revision, scene, uploaded) {
    const bytes = encodeSceneObject(scene);
    const path = sceneObjectPath(boardId, revision, randomUUID());
    await createObject(path, bytes, SCENE_CONTENT_TYPE, { migratedFrom: 'legacy' });
    uploaded.push(path);
    return { path, sha256: sha256Hex(bytes), sizeBytes: bytes.byteLength };
}
/** Removes this call's uploads (a concurrent migration won, or this one failed). */
export async function discardUploads(uploaded) {
    await Promise.allSettled(uploaded.map((path) => deleteObjectIfExists(path)));
}
export function newHead(binding, revision, object, scene, uid) {
    return {
        formatVersion: HEAD_WRITE_FORMAT_VERSION,
        ownerId: binding.ownerId,
        projectId: binding.projectId,
        revision,
        objectPath: object.path,
        sha256: object.sha256,
        sizeBytes: object.sizeBytes,
        elementCount: scene.elements.length,
        updatedAt: Timestamp.now(),
        updatedBy: uid,
        reason: 'migrate',
        label: null,
    };
}
/** Best effort: every later migrate call (each v2 open of the board) retries a failed flatten. */
export async function flattenNotes(boardId) {
    await flattenLegacyNotes(boardId).catch((error) => console.warn('v2-migrate-notes-failed', boardId, String(error)));
}
