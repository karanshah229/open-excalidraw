/** Small Admin Storage helpers for the v2 core. All paths are validated by callers. */
import { getStorage } from 'firebase-admin/storage';
import { decodeSceneObject, MAX_SCENE_OBJECT_BYTES, sha256Hex } from './format.js';
const bucket = () => getStorage().bucket();
/** True when a Storage API error carries this HTTP status (as a number or a string). */
function hasStatus(error, status) {
    const code = error?.code;
    return code === status || code === String(status);
}
const NOT_FOUND = 404;
/** Precondition failed: a create-only write found the object. */
const ALREADY_THERE = 412;
/** The result of `work`, or `fallback` when Storage answers with `status`; other errors propagate. */
export async function unlessStatus(work, status, fallback) {
    try {
        return await work;
    }
    catch (error) {
        if (hasStatus(error, status))
            return fallback;
        throw error;
    }
}
/** `work`, or `fallback` when the object does not exist. */
export const unlessMissing = (work, fallback) => unlessStatus(work, NOT_FOUND, fallback);
export async function objectExists(path) {
    const [exists] = await bucket().file(path).exists();
    return exists;
}
/** Returns null when the object does not exist. */
export async function downloadObject(path) {
    return unlessMissing(bucket()
        .file(path)
        .download()
        .then(([bytes]) => new Uint8Array(bytes)), null);
}
/** Download and decode a scene object; null when missing. Throws on corrupt content. */
export async function loadSceneObject(path) {
    const bytes = await downloadObject(path);
    if (!bytes)
        return null;
    if (bytes.byteLength > MAX_SCENE_OBJECT_BYTES)
        throw new Error(`Scene object ${path} exceeds the size limit.`);
    return { scene: decodeSceneObject(bytes), sha256: sha256Hex(bytes), sizeBytes: bytes.byteLength };
}
/** Idempotent delete: true when this call deleted the object, false when it was already gone. */
export async function deleteObjectIfExists(path) {
    return unlessMissing(bucket()
        .file(path)
        .delete()
        .then(() => true), false);
}
/** Create-only upload (ifGenerationMatch: 0). Returns false if the object already existed. */
export async function createObject(path, bytes, contentType, customMetadata = {}) {
    const upload = bucket()
        .file(path)
        .save(Buffer.from(bytes), {
        resumable: false,
        preconditionOpts: { ifGenerationMatch: 0 },
        metadata: { contentType, cacheControl: 'private, max-age=31536000, immutable', metadata: customMetadata },
    });
    return unlessStatus(upload.then(() => true), ALREADY_THERE, false);
}
/** One page of objects under a prefix. */
export async function listObjectsPage(prefix, maxResults, pageToken) {
    const [files, nextQuery] = await bucket().getFiles({ prefix, maxResults, pageToken, autoPaginate: false });
    const objects = files.map((file) => ({
        path: file.name,
        createdAtMs: Date.parse(String(file.metadata.timeCreated ?? '')),
        sizeBytes: Number(file.metadata.size ?? 0),
    }));
    const next = nextQuery?.pageToken;
    return { objects, ...(next ? { nextPageToken: next } : {}) };
}
export async function objectMetadata(path) {
    return unlessMissing(bucket()
        .file(path)
        .getMetadata()
        .then(([metadata]) => ({ contentType: String(metadata.contentType ?? ''), sizeBytes: Number(metadata.size ?? 0) })), null);
}
/** Server-side copy; false when the source is missing. Never overwrites an existing destination. */
export async function copyObjectIfAbsent(source, destination) {
    if (await objectExists(destination))
        return true;
    const copy = bucket()
        .file(source)
        .copy(bucket().file(destination), { preconditionOpts: { ifGenerationMatch: 0 } })
        .then(() => true);
    return unlessStatus(unlessMissing(copy, false), ALREADY_THERE, true);
}
