/** Board sharing callables: `manageBoardAccess` (owner) and `createProjectBoard` (project editors). */
import { getFirestore } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { policyRole } from '../access-role.js';
import { claimProject } from '../v2/project-claims.js';
import { syncAccessFunctionRegion } from '../v2/params.js';
import { mirrorCurrentPolicy, mutatePolicy, syncPolicyView } from './policy.js';
import { fail, id, identity, ownerFromToken, policyMetadata, restrictedSharing, sanitizePolicy, timestamp, verifiedEmail, } from './request.js';
const region = syncAccessFunctionRegion;
async function ownedBoard(uid, projectId, boardId) {
    const db = getFirestore();
    const [parent, board] = await Promise.all([
        db.doc(`users/${uid}/projects/${projectId}`).get(),
        db.doc(`users/${uid}/projects/${projectId}/boards/${boardId}`).get(),
    ]);
    const project = parent.data();
    const metadata = board.data();
    if (!project || project.ownerId !== uid || project.deletedAt || !metadata || metadata.active === false)
        fail('Board owner access required.');
    return { ref: board.ref, metadata };
}
const BOARD_PATCHES = {
    private: () => ({ ...sanitizePolicy({}), inheritProjectAccess: false }),
    inherit: () => ({ inheritProjectAccess: true }),
    share: (policy) => ({ ...sanitizePolicy(policy ?? {}), inheritProjectAccess: policy?.inheritProjectAccess !== false }),
    delete: () => ({ deletedAt: timestamp() }),
};
/**
 * Only the owner gets here; refresh the owner name collaborators see (policies created by
 * publishProjectBoard may carry the "Owner" placeholder). The board name is owned by
 * publishProjectBoard, which follows the private board document.
 */
function ownerNamePatch(action, request) {
    const name = request.auth?.token.name;
    const tokenName = typeof name === 'string' ? name.slice(0, 120) : '';
    return action !== 'delete' && tokenName ? { ownerName: tokenName } : {};
}
export const manageBoardAccess = onCall({ region }, async (request) => {
    const uid = identity(request);
    const boardId = id(request.data?.boardId);
    const existing = await getFirestore().doc(`boardShares/${boardId}`).get();
    const projectId = id(existing.data()?.projectId ?? request.data?.projectId);
    const board = await ownedBoard(uid, projectId, boardId);
    const action = request.data.action;
    if (action === 'capabilities')
        return { presentationSharing: true };
    if (typeof action !== 'string' || !Object.hasOwn(BOARD_PATCHES, action))
        throw new HttpsError('invalid-argument', 'Unknown board action.');
    const patch = BOARD_PATCHES[action](request.data.policy);
    const committed = await mutatePolicy('board', boardId, uid, { ...patch, ...ownerNamePatch(action, request), projectId }, {
        initial: {
            boardId,
            projectId,
            boardName: board.metadata.name,
            ownerId: uid,
            ...ownerFromToken(request),
            ...restrictedSharing(),
            inheritProjectAccess: true,
            sceneId: boardId,
            createdAt: board.metadata.createdAt,
        },
        expectedRevision: request.data.expectedRevision,
    });
    if (action === 'delete')
        await board.ref.update({ active: false, updatedAt: timestamp() });
    return { ok: true, policy: policyMetadata(committed) };
});
const canEdit = (role) => role === 'owner' || role === 'editor';
/** Private metadata of a board created inside a shared project (no scene: the first open creates the head). */
function sharedProjectBoard(boardId, projectId, uid, rawName) {
    const createdAt = timestamp();
    return {
        id: boardId,
        projectId,
        name: String(rawName ?? 'Untitled')
            .trim()
            .slice(0, 200),
        creatorId: uid,
        active: true,
        createdAt,
        updatedAt: createdAt,
        revision: 0,
        baseRevision: 0,
        syncStatus: 'synced',
        syncAttempts: 0,
        nextSyncAt: null,
        lastSyncError: null,
        formatVersion: 1,
        scene: { elements: [], appState: { viewBackgroundColor: 'transparent' }, files: {} },
    };
}
export const createProjectBoard = onCall({ region }, async (request) => {
    const uid = identity(request);
    const projectId = id(request.data.projectId);
    const boardId = id(request.data.boardId);
    const email = verifiedEmail(request);
    const db = getFirestore();
    const policy = (await db.doc(`projectShares/${projectId}`).get()).data();
    if (!canEdit(policyRole(policy, uid, email)))
        fail('Project editing access required.');
    const ownerId = policy.ownerId;
    // Only the claim owner's policy may add boards to a project id (v2/project-claims.ts).
    if ((await claimProject(projectId, ownerId, 'callable')).ownerId !== ownerId)
        fail('Project editing access required.');
    const ref = db.doc(`users/${ownerId}/projects/${projectId}/boards/${boardId}`);
    const board = sharedProjectBoard(boardId, projectId, uid, request.data.name);
    await db.runTransaction(async (tx) => {
        const parent = await tx.get(db.doc(`projectShares/${projectId}`));
        const existing = await tx.get(ref);
        const privateParent = (await tx.get(db.doc(`users/${ownerId}/projects/${projectId}`))).data();
        if (!privateParent || privateParent.deletedAt || privateParent.ownerId !== ownerId)
            fail('Project was deleted or ownership changed.');
        if (!canEdit(policyRole(parent.data(), uid, email)))
            fail('Project editing access was revoked.');
        if (existing.exists)
            throw new HttpsError('already-exists', 'Board already exists.');
        tx.create(ref, board);
        tx.create(db.doc(`boardShares/${boardId}`), {
            boardId,
            projectId,
            ownerId,
            boardName: board.name,
            ownerName: policy.ownerName,
            createdAt: board.createdAt,
            updatedAt: board.createdAt,
            sceneId: boardId,
            inheritProjectAccess: true,
            ...restrictedSharing(),
            accessRevision: 1,
            pending: false,
        });
    });
    await syncPolicyView('board', boardId);
    // No scene is written here: the first open creates the scene head (migrateBoardToV2, source 'none').
    await mirrorCurrentPolicy('board', boardId);
    return board;
});
