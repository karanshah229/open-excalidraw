/**
 * `listSharedProjects`: workspace discovery for the signed-in caller.
 *
 * Request: `{ projectId?, includeOwnedPolicies?, includeDirectBoards? }`.
 * Response: `{ projects, boards, directBoards?, ownedPolicies? }`
 * - `projects` / `boards`: projects shared with the caller's verified email (or the one
 *   `projectId`) and their visible boards.
 * - `directBoards` (only with `includeDirectBoards: true` and no `projectId`; `[]` without a
 *   verified email): boards whose own policy invites the caller's verified email, minus boards
 *   the caller owns and boards already listed in `boards`. Link-only boards the caller merely
 *   visited are not listed. Skipped: deleted or pending policies, deleted parent projects,
 *   inactive board metadata, and boards whose owner's own project policy is deleted or pending.
 *   Each entry: `{ id, projectId, name, active: true, createdAt, updatedAt, revision,
 *   baseRevision, syncStatus: 'synced', syncAttempts: 0, nextSyncAt: null, lastSyncError: null,
 *   role: 'editor' | 'viewer' | 'presentation', inheritProjectAccess, ownerId, ownerName,
 *   project: { id, name: 'Shared boards', ownerId, ownerName, members: [], createdAt, updatedAt,
 *   isShared: true } }`. The parent project's real name is never disclosed and the invitation
 *   grants nothing on the project or its other boards.
 */
import { getFirestore } from 'firebase-admin/firestore';
import { onCall } from 'firebase-functions/v2/https';
import { policyRole, strongestRole } from '../access-role.js';
import { syncAccessFunctionRegion } from '../v2/params.js';
import { id, identity, verifiedEmail } from './request.js';
/** Policy fields a listing may return. Server-owned policy documents establish ownership. */
const POLICY_FIELDS = [
    'boardId',
    'boardName',
    'projectId',
    'name',
    'ownerId',
    'ownerName',
    'ownerEmail',
    'ownerPhotoURL',
    'generalAccess',
    'generalRole',
    'invitedEmails',
    'collaborators',
    'inheritProjectAccess',
    'accessRevision',
    'pending',
    'deletedAt',
    'createdAt',
    'updatedAt',
];
const PARENT_FIELDS = ['name', 'deletedAt', 'pending', 'active', 'createdAt', 'updatedAt', 'revision', 'ownerId'];
/** Sync bookkeeping the client expects on every listed board. */
const syncedFields = (revision) => ({
    revision,
    baseRevision: revision,
    syncStatus: 'synced',
    syncAttempts: 0,
    nextSyncAt: null,
    lastSyncError: null,
});
/** A single homepage call returns owned sharing metadata without drawing payloads. */
async function readOwnedPolicies(uid) {
    const db = getFirestore();
    const [projects, boards] = await Promise.all([
        db.collection('projectShares').where('ownerId', '==', uid).select(...POLICY_FIELDS).get(),
        db.collection('boardShares').where('ownerId', '==', uid).select(...POLICY_FIELDS).get(),
    ]);
    return {
        projects: projects.docs.map((snapshot) => ({ ...snapshot.data(), projectId: snapshot.id })),
        boards: boards.docs.map((snapshot) => ({ ...snapshot.data(), boardId: snapshot.id })),
    };
}
async function readProjectPolicies(targetId, caller) {
    const db = getFirestore();
    if (targetId)
        return [await db.doc(`projectShares/${targetId}`).get()];
    if (!caller.uid || !caller.email)
        return [];
    return (await db.collection('projectShares').where('invitedEmails', 'array-contains', caller.email).get()).docs;
}
async function readBoardInvitations(email) {
    const db = getFirestore();
    return (await db.collection('boardShares').where('invitedEmails', 'array-contains', email).select(...POLICY_FIELDS).get()).docs;
}
function projectEntry(projectId, policy, role) {
    return {
        id: projectId,
        name: policy.name,
        ownerId: policy.ownerId,
        ownerName: policy.ownerName,
        members: [],
        createdAt: policy.createdAt,
        updatedAt: policy.updatedAt,
        role,
        isShared: true,
        // Invitee emails are owner-only; editors no longer manage project sharing.
        ...(role === 'owner'
            ? {
                sharePolicy: {
                    generalAccess: policy.generalAccess,
                    generalRole: policy.generalRole,
                    collaborators: policy.collaborators ?? {},
                    invitedEmails: policy.invitedEmails ?? [],
                    ownerEmail: policy.ownerEmail ?? '',
                    accessRevision: policy.accessRevision ?? 0,
                },
            }
            : {}),
    };
}
/** One board of a shared project, or null when its own policy hides it from the caller. */
function sharedBoardEntry(board, config, projectId, projectRole, caller) {
    if (!config || config.deletedAt || config.pending)
        return null;
    const directRole = policyRole(config, caller.uid, caller.email);
    const inherits = config.inheritProjectAccess !== false;
    if (!inherits && !directRole)
        return null;
    const data = board.data();
    return {
        id: board.id,
        projectId,
        name: config.boardName ?? data.name,
        active: true,
        createdAt: data.createdAt,
        updatedAt: config.updatedAt ?? data.updatedAt,
        ...syncedFields(data.revision ?? 0),
        inheritProjectAccess: inherits,
        role: strongestRole(directRole, inherits ? projectRole : null),
    };
}
/** A project shared with the caller and its visible boards; null when it is not listed. */
async function listSharedProject(snapshot, caller, targetId) {
    const policy = snapshot.data();
    if (!policy)
        return null;
    const role = policyRole(policy, caller.uid, caller.email);
    if (!role || (!targetId && policy.ownerId === caller.uid))
        return null;
    const db = getFirestore();
    const boardSnapshots = await db
        .collection(`users/${policy.ownerId}/projects/${snapshot.id}/boards`)
        .where('active', '==', true)
        .select('name', 'createdAt', 'updatedAt', 'revision')
        .get();
    const configs = boardSnapshots.empty
        ? []
        : await db.getAll(...boardSnapshots.docs.map((board) => db.doc(`boardShares/${board.id}`)), { fieldMask: POLICY_FIELDS });
    const boards = boardSnapshots.docs.flatMap((board, index) => {
        const entry = sharedBoardEntry(board, configs[index].data(), snapshot.id, role, caller);
        return entry ? [entry] : [];
    });
    return { project: projectEntry(snapshot.id, policy, role), boards };
}
/** One batched read of every invitation's parent project, board metadata and project policy. */
async function readInvitationParents(invitations) {
    const db = getFirestore();
    const withProject = invitations.filter((snapshot) => snapshot.data().projectId);
    const refs = withProject.flatMap((snapshot) => {
        const { ownerId, projectId } = snapshot.data();
        return [
            db.doc(`users/${ownerId}/projects/${projectId}`),
            db.doc(`users/${ownerId}/projects/${projectId}/boards/${snapshot.id}`),
            db.doc(`projectShares/${projectId}`),
        ];
    });
    const snapshots = refs.length ? await db.getAll(...refs, { fieldMask: PARENT_FIELDS }) : [];
    return new Map(withProject.map((snapshot, index) => [snapshot.id, snapshots.slice(index * 3, index * 3 + 3)]));
}
/**
 * The live board metadata of an invitation (`{}` for a board without a project), or null when the
 * board is hidden: deleted parent project, inactive board, or the owner's project policy deleted or
 * pending. A project policy owned by someone else is not this board's parent.
 */
function invitationBoard(config, parents) {
    if (!config.projectId)
        return {};
    const [parentSnapshot, boardSnapshot, projectPolicy] = parents;
    const ownPolicy = projectPolicy.data()?.ownerId === config.ownerId ? projectPolicy.data() : undefined;
    if (ownPolicy?.deletedAt || ownPolicy?.pending)
        return null;
    const parent = parentSnapshot.data();
    const board = boardSnapshot.data();
    if (!parent || parent.deletedAt || board?.active !== true)
        return null;
    return { board };
}
/** A direct board invitation does not grant access to its project or sibling boards. */
function directBoardEntry(boardId, config, role, board) {
    const projectId = config.projectId ?? `shared-${config.ownerId}`;
    const ownerName = config.ownerName ?? 'Owner';
    return {
        id: boardId,
        projectId,
        name: config.boardName ?? board?.name ?? 'Untitled board',
        active: true,
        createdAt: board?.createdAt ?? config.createdAt,
        updatedAt: config.updatedAt ?? board?.updatedAt,
        ...syncedFields(board?.revision ?? 0),
        role,
        inheritProjectAccess: config.inheritProjectAccess !== false,
        ownerId: config.ownerId,
        ownerName,
        project: {
            id: projectId,
            // Do not disclose a private parent project's name through a board invitation.
            name: 'Shared boards',
            ownerId: config.ownerId,
            ownerName,
            members: [],
            createdAt: config.createdAt,
            updatedAt: config.updatedAt,
            isShared: true,
        },
    };
}
/** Boards the caller was invited to directly (by verified email), not through a shared project. */
async function listDirectBoards(invitations, caller, listed) {
    const visible = invitations.filter((snapshot) => {
        const config = snapshot.data();
        return policyRole(config, caller.uid, caller.email) && config.ownerId !== caller.uid && !listed.some((board) => board.id === snapshot.id);
    });
    const parents = await readInvitationParents(visible);
    return visible.flatMap((snapshot) => {
        const config = snapshot.data();
        const live = invitationBoard(config, parents.get(snapshot.id));
        return live ? [directBoardEntry(snapshot.id, config, policyRole(config, caller.uid, caller.email), live.board)] : [];
    });
}
export const listSharedProjects = onCall({ region: syncAccessFunctionRegion }, async (request) => {
    const targetId = request.data?.projectId ? id(request.data.projectId) : undefined;
    const caller = { uid: request.auth?.uid, email: verifiedEmail(request) };
    // Present whenever requested without a projectId; empty for callers without a verified email.
    const wantsDirect = Boolean(request.data?.includeDirectBoards) && !targetId;
    const [ownedPolicies, policies, invitations] = await Promise.all([
        request.data?.includeOwnedPolicies ? readOwnedPolicies(identity(request)) : undefined,
        readProjectPolicies(targetId, caller),
        wantsDirect && caller.uid && caller.email ? readBoardInvitations(caller.email) : [],
    ]);
    const projects = [];
    const boards = [];
    for (const snapshot of policies) {
        const listed = await listSharedProject(snapshot, caller, targetId);
        if (!listed)
            continue;
        projects.push(listed.project);
        boards.push(...listed.boards);
    }
    const response = { projects, boards };
    if (wantsDirect)
        response.directBoards = await listDirectBoards(invitations, caller, boards);
    if (ownedPolicies)
        response.ownedPolicies = ownedPolicies;
    return response;
});
