import { randomUUID } from 'node:crypto';
import { getDatabase } from 'firebase-admin/database';
import { HttpsError } from 'firebase-functions/v2/https';
import { defineString } from 'firebase-functions/params';
import { onSchedule } from 'firebase-functions/v2/scheduler';
const rtdbRegion = defineString('RTDB_FUNCTION_REGION');
const validId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
function canWriteBoard(board, project, uid, email, emailVerified = false) {
    if (!board)
        return false;
    if (board.ownerId === uid && board.ownerActive === true) {
        return !project || project.ownerActive === true;
    }
    if (board.blocked !== false)
        return false;
    if (project?.blocked === true)
        return false;
    if (board.ownerId === uid || board.publicWrite === true)
        return true;
    if (emailVerified && email && typeof board.editorEmails === 'string' && board.editorEmails.includes(`|${email}|`))
        return true;
    if (board.inheritProjectAccess !== true || !project)
        return false;
    return project.ownerId === uid || project.publicWrite === true || (emailVerified && Boolean(email) && typeof project.editorEmails === 'string' && project.editorEmails.includes(`|${email}|`));
}
/** Admin-authorized epoch rotation. The durable token survives presence onDisconnect cleanup. */
export async function mintSceneConnectionEpochForSession(input, boardId, sessionId, sceneGeneration, database = getDatabase()) {
    if (!input.uid)
        throw new HttpsError('unauthenticated', 'Authentication is required.');
    if (!validId(boardId) || !validId(sessionId))
        throw new HttpsError('invalid-argument', 'A valid board and session ID are required.');
    if (!Number.isSafeInteger(sceneGeneration) || Number(sceneGeneration) < 1)
        throw new HttpsError('invalid-argument', 'The loaded board generation is required.');
    const root = database.ref();
    const [boardSnapshot, gateSnapshot, roomGenerationSnapshot] = await Promise.all([
        root.child(`boardAccess/${boardId}`).get(),
        root.child(`system/sceneMaintenance/${boardId}`).get(),
        root.child(`boards/${boardId}/generation`).get(),
    ]);
    const gate = gateSnapshot.val();
    if (gate?.admissionClosed === true)
        throw new HttpsError('unavailable', 'Board collaboration is temporarily paused.');
    const admissionEpoch = Number.isSafeInteger(gate?.admissionEpoch) && gate.admissionEpoch >= 0
        ? gate.admissionEpoch
        : 0;
    const roomGeneration = roomGenerationSnapshot.val() ?? 1;
    if (!Number.isSafeInteger(roomGeneration) || roomGeneration !== sceneGeneration)
        throw new HttpsError('failed-precondition', 'This board changed generations. Reload it before reconnecting.', {
            reason: 'scene-generation-mismatch', generation: roomGeneration,
        });
    const board = boardSnapshot.val();
    const projectSnapshot = board?.projectId ? await root.child(`projectAccess/${board.projectId}`).get() : null;
    if (!canWriteBoard(board, projectSnapshot?.val(), input.uid, input.email, input.emailVerified)) {
        throw new HttpsError('permission-denied', 'Current board editing access is required.');
    }
    const epochRef = root.child(`system/sceneConnectionEpochs/${boardId}/${sessionId}`);
    const result = await epochRef.transaction((current) => {
        // Session IDs are visible to every reader through presence. A session record
        // belongs to the user who first minted it; nobody else may rotate it.
        if (current && typeof current === 'object' && current.userId !== input.uid)
            return;
        const generation = Number.isSafeInteger(current?.generation) && current.generation >= 0 ? current.generation + 1 : 1;
        return { userId: input.uid, generation, sceneGeneration, admissionEpoch, token: randomUUID(), issuedAt: Date.now() };
    });
    if (!result.committed && result.snapshot.exists() && result.snapshot.val()?.userId !== input.uid) {
        throw new HttpsError('permission-denied', 'This collaboration session belongs to another user.');
    }
    if (!result.committed || typeof result.snapshot.val()?.token !== 'string') {
        throw new HttpsError('unavailable', 'Could not authorize the collaboration connection.');
    }
    const record = result.snapshot.val();
    return { connectionEpoch: record.token, generation: record.generation };
}
/** Clients refresh `lastSeen` on their lobby record at this interval (see sharing-service.ts). */
export const ACTIVE_SESSION_HEARTBEAT_MS = 2 * 60_000;
/** Lobby records not refreshed for this long are stale: a crashed tab, an old client, or a forged record. */
export const ACTIVE_SESSION_STALE_MS = 10 * 60_000;
/**
 * Removes stale `activeSessions` lobby records so they cannot keep collaboration
 * on, block room compaction, or defer generation resets indefinitely. Each
 * deletion re-checks staleness in a transaction, so a heartbeat that lands
 * between the scan and the delete wins.
 */
export async function pruneStaleActiveSessions(database = getDatabase(), now = Date.now(), staleMs = ACTIVE_SESSION_STALE_MS) {
    const isStale = (record) => !record || typeof record !== 'object' || typeof record.lastSeen !== 'number' || record.lastSeen < now - staleMs;
    const snapshot = await database.ref('activeSessions').get();
    const boards = (snapshot.val() ?? {});
    let scanned = 0, removed = 0;
    for (const [boardId, sessions] of Object.entries(boards)) {
        for (const [sessionId, record] of Object.entries(sessions ?? {})) {
            scanned++;
            if (!isStale(record))
                continue;
            const result = await database.ref(`activeSessions/${boardId}/${sessionId}`).transaction((current) => {
                if (current === null)
                    return null;
                return isStale(current) ? null : undefined;
            });
            if (result.committed && !result.snapshot.exists())
                removed++;
        }
    }
    return { scanned, removed };
}
export const pruneStaleLobbySessions = onSchedule({ schedule: 'every 10 minutes', region: rtdbRegion, timeoutSeconds: 120 }, async () => {
    const { scanned, removed } = await pruneStaleActiveSessions();
    if (removed)
        console.log(`Removed ${removed} stale lobby sessions of ${scanned}.`);
});
