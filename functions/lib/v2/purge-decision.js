import { DAY_MS, isBoardId, VERSION_TTL_DAYS } from './format.js';
import { millis } from './versions.js';
/** Grace period between a soft delete and the purge: the version retention, so an operator can still restore. */
export const PURGE_GRACE_DAYS = VERSION_TTL_DAYS;
export const PURGE_GRACE_MS = PURGE_GRACE_DAYS * DAY_MS;
function rawMillis(value) {
    if (typeof value === 'string')
        return Date.parse(value);
    if (typeof value === 'number')
        return value;
    return value instanceof Date ? value.getTime() : millis(value);
}
/** Millis of an ISO string, Firestore Timestamp, Date or number; null when absent or unparseable. */
export function deletionTimeMs(value) {
    if (value == null || value === '')
        return null;
    const ms = rawMillis(value);
    return Number.isFinite(ms) ? ms : null;
}
/** The latest of the deletion times, or null when any of them is unknown. */
function latestDeletionMs(values) {
    const times = values.map(deletionTimeMs);
    return times.every((ms) => ms !== null) ? Math.max(...times) : null;
}
const nonEmpty = (value) => (typeof value === 'string' && value !== '' ? value : null);
const bindingOf = (data) => {
    const ownerId = nonEmpty(data?.ownerId);
    return ownerId ? { ownerId, projectId: nonEmpty(data?.projectId) } : null;
};
const sameBinding = (a, b) => a.ownerId === b.ownerId && a.projectId === b.projectId;
/** The binding every source agrees on, or why there is none. */
export function resolveBinding(sources) {
    const share = bindingOf(sources.share);
    const head = bindingOf(sources.head);
    if (share && head && !sameBinding(share, head))
        return { reason: 'binding-mismatch' };
    const binding = share ?? head ?? sources.hint ?? null;
    if (!binding)
        return { reason: 'no-binding' };
    if (!binding.projectId)
        return { reason: 'no-project' };
    if (sources.hint && !sameBinding(sources.hint, binding))
        return { reason: 'not-in-project' };
    return { ownerId: binding.ownerId, projectId: binding.projectId };
}
function boardMarker(boardMeta, share) {
    const deleted = boardMeta.active === false && Boolean(share?.deletedAt);
    return { scope: 'board', deleted, ms: deleted ? deletionTimeMs(share.deletedAt) : null };
}
function projectMarker(projectMeta, projectShare, ownerId) {
    // Only the owner's own project policy counts (project ids are client-chosen).
    const own = projectShare?.ownerId === ownerId ? projectShare : undefined;
    const deleted = Boolean(projectMeta.deletedAt) && (!own || Boolean(own.deletedAt));
    if (!deleted)
        return { scope: 'project', deleted, ms: null };
    return { scope: 'project', deleted, ms: latestDeletionMs(own ? [projectMeta.deletedAt, own.deletedAt] : [projectMeta.deletedAt]) };
}
/** The earliest known deletion (the board's on a tie: the sort is stable), or undefined when no time is known. */
const earliestDeletion = (markers) => markers.filter((marker) => marker.ms !== null).sort((a, b) => a.ms - b.ms)[0];
/**
 * Pure liveness decision (unit-tested through the emulator suite). `cutoffMs` is now minus the
 * grace period: a deletion at or before it may be purged.
 */
export function evaluateBoardDeletion(sources, cutoffMs) {
    if (!isBoardId(sources.boardId))
        return { state: 'skipped', reason: 'invalid-board-id' };
    const binding = resolveBinding(sources);
    if ('reason' in binding)
        return { state: 'skipped', reason: binding.reason };
    const { share, projectMeta, boardMeta } = sources;
    if (share?.purgedAt)
        return { state: 'purged', binding };
    if (!projectMeta || !boardMeta)
        return { state: 'skipped', reason: 'metadata-missing', binding };
    if (projectMeta.ownerId != null && projectMeta.ownerId !== binding.ownerId)
        return { state: 'skipped', reason: 'owner-mismatch', binding };
    const markers = [boardMarker(boardMeta, share), projectMarker(projectMeta, sources.projectShare, binding.ownerId)];
    if (!markers.some((marker) => marker.deleted)) {
        // One board marker without the other (an interrupted delete or a partial restore) counts as live.
        const partial = boardMeta.active === false || Boolean(share?.deletedAt);
        return { state: 'live', reason: partial ? 'partially-deleted' : 'not-deleted', binding };
    }
    const earliest = earliestDeletion(markers);
    if (!earliest)
        return { state: 'skipped', reason: 'unknown-deletion-time', binding };
    if (earliest.ms > cutoffMs)
        return { state: 'in-grace', binding, deletedAtMs: earliest.ms };
    return { state: 'eligible', binding, scope: earliest.scope, deletedAtMs: earliest.ms };
}
export function evaluateProjectDeletion(projectId, share, meta, cutoffMs) {
    const ownerId = typeof share?.ownerId === 'string' ? share.ownerId : '';
    if (!ownerId || !/^[\w-]{1,128}$/.test(projectId))
        return { state: 'skipped', reason: 'no-owner' };
    if (share?.purgedAt)
        return { state: 'purged', reason: 'purged', ownerId };
    if (!meta)
        return { state: 'skipped', reason: 'metadata-missing', ownerId };
    if (!meta.deletedAt || !share?.deletedAt)
        return { state: 'live', reason: 'not-deleted', ownerId };
    const since = latestDeletionMs([meta.deletedAt, share.deletedAt]);
    if (since === null)
        return { state: 'skipped', reason: 'unknown-deletion-time', ownerId };
    if (since > cutoffMs)
        return { state: 'in-grace', reason: 'in-grace', ownerId };
    return { state: 'eligible', ownerId, deletedAtMs: since };
}
