/**
 * Per-board retention work for the daily v2 cleanup (ADR 008 §2.2, bug ledger B30):
 * 1. expired versions: object first (unless still referenced), then the document;
 * 2. orphaned scene objects older than ORPHAN_GRACE_MS, referenced by neither head nor version;
 * 3. orphaned image files older than ORPHAN_GRACE_MS, referenced by neither the head object nor
 *    any retained version (so previews/restores of retained versions keep their images);
 * 4. abandoned RTDB room records already contained in the head;
 * 5. backstop compaction of deltas left pending (lost triggers, idle boards; delta saves §4.10).
 *
 * Files referenced only by pending deltas count as referenced (delta saves §4.7).
 *
 * Fails closed: if any referencing set cannot be computed exactly, the matching sweep is skipped
 * for this board and an error is thrown so the run logs it (other boards continue).
 */
import { Timestamp } from 'firebase-admin/firestore';
import { compactBoard } from './compact.js';
import { collectFileIds, decodeDeltaBody, fileObjectPrefix, isSceneObjectPathFor, ORPHAN_GRACE_MS, parseFileObjectPath, sceneObjectPrefix, } from './format.js';
import { deleteVersionNotes } from './notes.js';
import { cleanupRoom } from './room-cleanup.js';
import { deleteObjectIfExists, listObjectsPage, loadSceneObject, } from './storage-io.js';
import { pagedQuery } from './iterate.js';
import { deltasCollection, headRef, readHead, versionsCollection, } from './versions.js';
export const DEFAULT_BOARD_LIMITS = { maxExpiredVersions: 200, maxListedObjects: 2000, maxDeletions: 500 };
export class FailClosedError extends Error {
}
async function listUpTo(prefix, max) {
    const objects = [];
    let pageToken;
    do {
        const page = await listObjectsPage(prefix, Math.min(1000, max - objects.length), pageToken);
        objects.push(...page.objects);
        pageToken = page.nextPageToken;
    } while (pageToken && objects.length < max);
    return { objects, truncated: Boolean(pageToken) };
}
/** The head object, downloaded and decoded at most once (shared by the file sweep and the room cleanup). */
function lazyHeadScene(head) {
    let loading = null;
    return () => (loading ??= head ? loadSceneObject(head.objectPath) : Promise.resolve(null));
}
/** File ids a retained version references; for older or undecodable version docs, from the object itself. */
async function versionFileIds(boardId, version) {
    if (Array.isArray(version.fileIds))
        return version.fileIds;
    const loaded = await loadSceneObject(version.objectPath).catch(() => null);
    if (!loaded)
        throw new FailClosedError(`Version ${version.revision} of ${boardId} has unknown file references.`);
    return loaded.scene.fileIds;
}
/** The decoded head object; a missing one fails closed (`step` is skipped for this board). */
async function requireHeadScene(boardId, headScene, step) {
    const loaded = await headScene();
    if (!loaded)
        throw new FailClosedError(`Head object of ${boardId} is missing; ${step} skipped.`);
    return loaded;
}
/** File ids the pending deltas reference; a delta that cannot be decoded fails closed. */
async function pendingDeltaFileIds(boardId) {
    const ids = [];
    for await (const doc of pagedQuery(deltasCollection(boardId).orderBy('createdAt').select('body'), 100)) {
        let body;
        try {
            body = decodeDeltaBody(doc.get('body'));
        }
        catch (error) {
            throw new FailClosedError(`Delta ${doc.id} of ${boardId} cannot be decoded (${String(error)}); file sweep skipped.`);
        }
        // The listed ids plus what the elements and metadata name, in case a writer omitted one.
        ids.push(...body.fileIds, ...collectFileIds(body.elements, body.files));
    }
    return ids;
}
/** Every file id the head object, a retained version or a pending delta references (fails closed). */
async function referencedFileIds(boardId, hasHead, retained, headScene) {
    const ids = new Set(hasHead ? (await requireHeadScene(boardId, headScene, 'file sweep')).scene.fileIds : []);
    for (const version of retained)
        for (const id of await versionFileIds(boardId, version))
            ids.add(id);
    for (const id of await pendingDeltaFileIds(boardId))
        ids.add(id);
    return ids;
}
async function headElements(boardId, headScene) {
    const loaded = await requireHeadScene(boardId, headScene, 'room cleanup');
    return new Map(loaded.scene.elements.map((element) => [element.id, element]));
}
/** One board's sweeps, sharing the result and the deletion budget. */
class BoardSweep {
    boardId;
    nowMs;
    limits;
    result;
    deletionsLeft;
    constructor(boardId, nowMs, limits) {
        this.boardId = boardId;
        this.nowMs = nowMs;
        this.limits = limits;
        this.deletionsLeft = limits.maxDeletions;
        this.result = {
            boardId,
            expiredVersionsDeleted: 0,
            expiredObjectsDeleted: 0,
            orphanSceneObjectsDeleted: 0,
            orphanFilesDeleted: 0,
            room: { state: 'skipped' },
            truncated: false,
        };
    }
    /** False, and the result marked truncated, once the deletion budget is spent. */
    canDelete() {
        if (this.deletionsLeft > 0)
            return true;
        this.result.truncated = true;
        return false;
    }
    async deleteObject(path) {
        const deleted = await deleteObjectIfExists(path);
        this.deletionsLeft--;
        return deleted;
    }
    oldEnough(object) {
        return Number.isFinite(object.createdAtMs) && this.nowMs - object.createdAtMs >= ORPHAN_GRACE_MS;
    }
    async list(prefix) {
        const listed = await listUpTo(prefix, this.limits.maxListedObjects);
        this.result.truncated ||= listed.truncated;
        return listed.objects;
    }
    /** 1. Expired versions. Never deletes the head's object or one another retained version uses. */
    async expiredVersions(head) {
        const versions = versionsCollection(this.boardId);
        const expired = await versions
            .where('expiresAt', '<=', Timestamp.fromMillis(this.nowMs))
            .orderBy('expiresAt')
            .limit(this.limits.maxExpiredVersions)
            .get();
        if (expired.empty)
            return;
        const all = await versions.select('objectPath', 'expiresAt').get();
        const expiredIds = new Set(expired.docs.map((doc) => doc.id));
        const retainedPaths = new Set(all.docs.filter((doc) => !expiredIds.has(doc.id)).map((doc) => doc.get('objectPath')));
        for (const doc of expired.docs) {
            if (!this.canDelete())
                return;
            const path = doc.get('objectPath');
            const unreferenced = isSceneObjectPathFor(this.boardId, path) && path !== head?.objectPath && !retainedPaths.has(path);
            if (unreferenced && (await this.deleteObject(path)))
                this.result.expiredObjectsDeleted++;
            // Object first, then the document: a crash in between leaves a doc whose object is gone,
            // which the next run deletes again (idempotent).
            await doc.ref.delete();
            this.result.expiredVersionsDeleted++;
            // The speaker-note snapshot of the version goes with it (best effort; an orphan is harmless).
            await deleteVersionNotes(this.boardId, doc.id).catch(() => { });
        }
    }
    /** Deletes the objects `orphan` accepts, in order, until the deletion budget is spent. */
    async deleteOrphans(objects, orphan, count) {
        for (const object of objects) {
            if (!this.canDelete())
                return;
            if (orphan(object) && (await this.deleteObject(object.path)))
                this.result[count]++;
        }
    }
    /** 2. Scene objects referenced by neither the head nor a retained version. */
    async orphanScenes(referenced) {
        const orphan = (object) => isSceneObjectPathFor(this.boardId, object.path) && !referenced.has(object.path) && this.oldEnough(object);
        await this.deleteOrphans(await this.list(sceneObjectPrefix(this.boardId)), orphan, 'orphanSceneObjectsDeleted');
    }
    /** 3. Image files (B30). The referenced set is only computed when an old enough candidate exists. */
    async orphanFiles(referencedFiles) {
        const objects = await this.list(fileObjectPrefix(this.boardId));
        const candidates = objects.filter((object) => parseFileObjectPath(object.path)?.boardId === this.boardId && this.oldEnough(object));
        if (!candidates.length)
            return;
        const referenced = await referencedFiles();
        const orphan = (object) => !referenced.has(parseFileObjectPath(object.path).fileId);
        await this.deleteOrphans(candidates, orphan, 'orphanFilesDeleted');
    }
}
export async function cleanupBoard(boardId, nowMs = Date.now(), limits = DEFAULT_BOARD_LIMITS) {
    const sweep = new BoardSweep(boardId, nowMs, limits);
    const head = readHead((await headRef(boardId).get()).data());
    await sweep.expiredVersions(head);
    // Retained versions after step 1 (one read of the whole collection; boards keep ~30 days).
    const retained = (await versionsCollection(boardId).get()).docs.map((doc) => doc.data());
    const referencedObjects = new Set(retained.map((version) => version.objectPath));
    if (head)
        referencedObjects.add(head.objectPath);
    const headScene = lazyHeadScene(head);
    await sweep.orphanScenes(referencedObjects);
    await sweep.orphanFiles(() => referencedFileIds(boardId, Boolean(head), retained, headScene));
    // 4. Abandoned room (only for boards with a head).
    if (head)
        sweep.result.room = await cleanupRoom(boardId, () => headElements(boardId, headScene));
    // 5. Last, so the sweeps above judged references against the head they read: a compaction moves
    // the head, and the checkpoint trigger (not this sweep) decides the fate of the previous base.
    if (head)
        sweep.result.compaction = await compactBoard(boardId, { nowMs, force: true });
    return sweep.result;
}
