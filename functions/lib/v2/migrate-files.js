/**
 * Moves legacy image bytes to the v2 location `boards/{boardId}/files/{fileId}`.
 * Sources are accepted only from this board's two legacy asset roots (never an arbitrary path,
 * which would let a crafted scene copy another board's image) or from an embedded data URL.
 */
import { fileObjectPath, isFileId, MAX_FILE_BYTES } from './format.js';
import { copyObjectIfAbsent, createObject, objectExists, objectMetadata } from './storage-io.js';
const DATA_URL = /^data:(image\/[A-Za-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/;
function legacySourcePath(boardId, ownerId, fileId, value) {
    const path = value.storagePath;
    if (typeof path !== 'string')
        return null;
    const roots = [`users/${ownerId}/boards/${boardId}/assets/`, `boards/${boardId}/assets/`];
    const root = roots.find((prefix) => path.startsWith(prefix));
    if (!root)
        return null;
    const name = path.slice(root.length);
    let decoded;
    try {
        decoded = decodeURIComponent(name);
    }
    catch {
        return null;
    }
    return decoded === fileId && isFileId(name) ? path : null;
}
export async function migrateSceneFiles(boardId, ownerId, files, report) {
    for (const [fileId, raw] of Object.entries(files)) {
        if (report.copied.includes(fileId) || report.alreadyPresent.includes(fileId))
            continue;
        if (!isFileId(fileId) || !raw || typeof raw !== 'object') {
            report.rejected.push(fileId);
            continue;
        }
        const destination = fileObjectPath(boardId, fileId);
        if (await objectExists(destination)) {
            report.alreadyPresent.push(fileId);
            continue;
        }
        const value = raw;
        const dataUrl = typeof value.dataURL === 'string' ? DATA_URL.exec(value.dataURL) : null;
        if (dataUrl) {
            const bytes = Buffer.from(dataUrl[2].replace(/\s/g, ''), 'base64');
            if (bytes.byteLength === 0 || bytes.byteLength > MAX_FILE_BYTES) {
                report.rejected.push(fileId);
                continue;
            }
            await createObject(destination, bytes, dataUrl[1], { migratedFrom: 'embedded-data-url' });
            report.copied.push(fileId);
            continue;
        }
        const source = legacySourcePath(boardId, ownerId, fileId, value);
        if (!source) {
            if (typeof value.storagePath === 'string')
                report.rejected.push(fileId);
            else
                report.missing.push(fileId);
            continue;
        }
        const metadata = await objectMetadata(source);
        if (!metadata) {
            report.missing.push(fileId);
            continue;
        }
        if (!metadata.contentType.startsWith('image/') || metadata.sizeBytes > MAX_FILE_BYTES) {
            report.rejected.push(fileId);
            continue;
        }
        if (await copyObjectIfAbsent(source, destination))
            report.copied.push(fileId);
        else
            report.missing.push(fileId);
    }
}
