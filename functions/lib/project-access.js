import { policyRole, strongestRole } from './access-role.js';
export { policyRole } from './access-role.js';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { getDatabase } from 'firebase-admin/database';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { defineString } from 'firebase-functions/params';
import { onDocumentWritten } from 'firebase-functions/v2/firestore';
import { refreshProjectStorageAccess, refreshStorageAccess } from './v2/storage-access.js';
import { claimProject } from './v2/project-claims.js';
const region = defineString('SYNC_ACCESS_FUNCTION_REGION');
const triggerRegion = defineString('FIRESTORE_FUNCTION_REGION');
const timestamp = () => new Date().toISOString();
const fail = (message) => {
    throw new HttpsError('permission-denied', message);
};
function id(value) {
    if (typeof value !== 'string' || !/^[\w-]{1,100}$/.test(value))
        throw new HttpsError('invalid-argument', 'Invalid ID.');
    return value;
}
function identity(request) {
    if (!request.auth || request.auth.token.firebase?.sign_in_provider === 'anonymous') {
        throw new HttpsError('unauthenticated', 'Sign in to manage your workspace.');
    }
    return request.auth.uid;
}
function verifiedEmail(request) {
    return request.auth?.token.email_verified === true ? String(request.auth.token.email ?? '').toLowerCase() : undefined;
}
function validShareRole(role) {
    if (!['viewer', 'editor', 'presentation'].includes(String(role)))
        throw new HttpsError('invalid-argument', 'Unknown sharing role.');
    return role;
}
function sanitizePolicy(input) {
    const collaborators = {};
    for (const [email, value] of Object.entries(input.collaborators ?? {})) {
        const normalized = email.trim().toLowerCase();
        // `/` is excluded because member view documents are keyed by email.
        if (!/^[^\s@|/]+@[^\s@|/]+\.[^\s@|/]+$/.test(normalized))
            throw new HttpsError('invalid-argument', 'Invalid email.');
        collaborators[normalized] = {
            email: normalized,
            role: validShareRole(value.role ?? 'viewer'),
            addedAt: value.addedAt ?? timestamp(),
        };
    }
    return {
        generalAccess: input.generalAccess === 'anyone_with_link' ? 'anyone_with_link' : 'restricted',
        generalRole: validShareRole(input.generalRole ?? 'viewer'),
        collaborators,
        invitedEmails: Object.keys(collaborators),
    };
}
export function accessProjection(policy) {
    const emails = Object.keys(policy.collaborators ?? {}).filter((email) => policy.invitedEmails?.includes(email));
    return {
        version: Number(policy.accessRevision ?? 0) * 2 + (policy.pending ? 0 : 1),
        ownerId: policy.ownerId ?? '',
        projectId: policy.projectId ?? '',
        inheritProjectAccess: policy.inheritProjectAccess !== false,
        blocked: Boolean(policy.deletedAt || policy.pending),
        ownerActive: !policy.deletedAt,
        publicRead: policy.generalAccess === 'anyone_with_link',
        publicWrite: policy.generalAccess === 'anyone_with_link' && policy.generalRole === 'editor',
        // Strings avoid invalid RTDB email keys; delimiters make membership exact.
        readerEmails: `|${emails.join('|')}|`,
        editorEmails: `|${emails.filter((email) => policy.collaborators[email].role === 'editor').join('|')}|`,
    };
}
async function mirrorPolicy(kind, targetId, policy) {
    const projection = accessProjection(policy);
    await getDatabase()
        .ref(`${kind}Access/${targetId}`)
        .transaction((current) => {
        // Callables and repair triggers may mirror the same revision concurrently.
        if (current && Number(current.version ?? -1) > projection.version)
            return;
        if (current && Object.entries(projection).every(([key, value]) => current[key] === value))
            return;
        return projection;
    });
}
export async function mirrorCurrentPolicy(kind, targetId) {
    const snapshot = await getFirestore().doc(`${kind}Shares/${targetId}`).get();
    if (snapshot.exists)
        await mirrorPolicy(kind, targetId, snapshot.data());
}
function same(left, right) {
    if (left === right)
        return true;
    if (!left || !right || typeof left !== 'object' || typeof right !== 'object')
        return false;
    const a = Object.keys(left), b = Object.keys(right);
    return (a.length === b.length &&
        a.every((key) => Object.hasOwn(right, key) && same(left[key], right[key])));
}
/**
 * `boardShares` / `projectShares` stay the authoritative, server-written policy
 * (rules and functions authorize invitees from their `invitedEmails` and
 * `collaborators`), but clients other than the owner can no longer read them.
 * Everyone with access reads a PII-free view instead, plus their own member
 * record. Allowlist, so future policy fields are private by default.
 */
export const shareViewCollection = { board: 'boardShareViews', project: 'projectShareViews' };
const publicPolicyFields = [
    'boardId',
    'projectId',
    'name',
    'boardName',
    'ownerId',
    'ownerName',
    'ownerPhotoURL',
    'sceneId',
    'createdAt',
    'updatedAt',
    'generalAccess',
    'generalRole',
    'inheritProjectAccess',
    'accessRevision',
    'pending',
    'deletedAt',
    'active',
];
export function publicPolicyView(policy) {
    const view = {};
    for (const field of publicPolicyFields)
        if (policy[field] !== undefined)
            view[field] = policy[field];
    return view;
}
/** One record per effective invitee, matching `policyRole`: listed in `invitedEmails`, role defaults to viewer. */
export function policyMembers(policy) {
    const members = {};
    for (const email of (policy.invitedEmails ?? [])) {
        // Document IDs cannot contain `/` or be reserved `__x__` names; such legacy
        // entries keep working through rules but get no client-visible member record.
        if (typeof email !== 'string' ||
            !email ||
            email.includes('/') ||
            /^__.*__$/.test(email) ||
            email === '.' ||
            email === '..')
            continue;
        const collaborator = policy.collaborators?.[email];
        members[email] = {
            email,
            role: ['viewer', 'editor', 'presentation'].includes(collaborator?.role) ? collaborator.role : 'viewer',
            ...(collaborator?.addedAt ? { addedAt: collaborator.addedAt } : {}),
        };
    }
    return members;
}
/** Idempotently rewrites the PII-free view and member records from the current authoritative policy. */
export async function syncPolicyView(kind, targetId) {
    const db = getFirestore(), mainRef = db.doc(`${kind}Shares/${targetId}`), viewRef = db.doc(`${shareViewCollection[kind]}/${targetId}`);
    await db.runTransaction(async (tx) => {
        const [main, view, members] = await Promise.all([
            tx.get(mainRef),
            tx.get(viewRef),
            tx.get(viewRef.collection('members')),
        ]);
        if (!main.exists) {
            if (view.exists)
                tx.delete(viewRef);
            for (const member of members.docs)
                tx.delete(member.ref);
            return;
        }
        const policy = main.data(), nextView = publicPolicyView(policy), nextMembers = policyMembers(policy);
        if (!view.exists || !same(view.data(), nextView))
            tx.set(viewRef, nextView);
        const existing = new Map(members.docs.map((member) => [member.id, member]));
        for (const [email, member] of existing)
            if (!nextMembers[email])
                tx.delete(member.ref);
        for (const [email, member] of Object.entries(nextMembers))
            if (!same(existing.get(email)?.data(), member))
                tx.set(viewRef.collection('members').doc(email), member);
    });
}
export const syncBoardShareView = onDocumentWritten({ document: 'boardShares/{boardId}', region: triggerRegion }, async (event) => {
    await syncPolicyView('board', event.params.boardId);
});
export const syncProjectShareView = onDocumentWritten({ document: 'projectShares/{projectId}', region: triggerRegion }, async (event) => {
    await syncPolicyView('project', event.params.projectId);
});
async function mutatePolicy(kind, targetId, ownerId, patch, initial = {}, actor, expectedRevision) {
    const db = getFirestore(), ref = db.doc(`${kind}Shares/${targetId}`);
    const pendingPolicy = await db.runTransaction(async (tx) => {
        const current = await tx.get(ref), data = current.data() ?? initial;
        if (data.ownerId && data.ownerId !== ownerId)
            fail('Project ownership changed.');
        // Only the owner may re-share or delete; link and invited editors may not manage the item.
        if (actor && actor.uid !== ownerId)
            fail('Only the project owner can manage this project.');
        if (data.deletedAt && !patch.deletedAt)
            fail('This item was deleted.');
        if (current.exists && !data.pending && Object.entries(patch).every(([key, value]) => same(data[key], value)))
            return data;
        if (expectedRevision != null && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0))
            throw new HttpsError('invalid-argument', 'Invalid access revision.');
        const justRegistered = kind === 'board' &&
            expectedRevision === 0 &&
            data.accessRevision === 1 &&
            data.generalAccess === 'restricted' &&
            data.generalRole === 'viewer' &&
            data.inheritProjectAccess !== false &&
            !data.invitedEmails?.length &&
            !Object.keys(data.collaborators ?? {}).length;
        if (expectedRevision != null && expectedRevision !== Number(data.accessRevision ?? 0) && !justRegistered)
            throw new HttpsError('aborted', 'Sharing changed. Refresh permissions and retry.');
        const revision = Number(data.accessRevision ?? 0) + 1;
        // Replace maps, never recursively merge omitted collaborators.
        const next = { ...data, ...patch, ownerId, accessRevision: revision, pending: true, updatedAt: timestamp() };
        tx.set(ref, next);
        return next;
    });
    if (!pendingPolicy.pending) {
        await syncPolicyView(kind, targetId);
        await refreshAccess(kind, targetId, ownerId);
        return pendingPolicy;
    }
    await mirrorPolicy(kind, targetId, pendingPolicy);
    const committedPolicy = await db.runTransaction(async (tx) => {
        const current = await tx.get(ref);
        if (current.data()?.accessRevision !== pendingPolicy.accessRevision)
            throw new HttpsError('aborted', 'Sharing changed. Reload and retry.');
        tx.update(ref, { pending: false });
        return { ...current.data(), pending: false };
    });
    await mirrorPolicy(kind, targetId, committedPolicy);
    // Readers see the committed policy right away; the write trigger repairs any failure here.
    await syncPolicyView(kind, targetId);
    // Storage authorizes from storageAccess/*: update it before returning, so a revoked reader
    // loses Storage access when the callable answers (the write triggers repair any failure).
    await refreshAccess(kind, targetId, ownerId);
    return committedPolicy;
}
async function refreshAccess(kind, targetId, ownerId) {
    if (kind === 'board')
        await refreshStorageAccess(targetId);
    else
        await refreshProjectStorageAccess(targetId, [ownerId]);
}
export const mirrorProjectAccess = onDocumentWritten({ document: 'projectShares/{projectId}', region: triggerRegion }, async (event) => {
    await mirrorCurrentPolicy('project', event.params.projectId);
    await refreshProjectStorageAccess(event.params.projectId, [
        String(event.data?.before?.data()?.ownerId ?? ''),
        String(event.data?.after?.data()?.ownerId ?? ''),
    ]);
});
function policyMetadata(policy) {
    const { scene: _scene, ...metadata } = policy;
    return metadata;
}
export const manageProject = onCall({ region }, async (request) => {
    const uid = identity(request), projectId = id(request.data?.projectId), action = request.data?.action;
    const db = getFirestore();
    if (action === 'repair') {
        // Private namespace ownership is authoritative for legacy/imported projects.
        // An existing global policy owned elsewhere must never be reassigned.
        const ref = db.doc(`users/${uid}/projects/${projectId}`);
        await db.runTransaction(async (tx) => {
            const [snapshot, policy] = await Promise.all([tx.get(ref), tx.get(db.doc(`projectShares/${projectId}`))]);
            if (!snapshot.exists || snapshot.data()?.deletedAt || (policy.exists && policy.data()?.ownerId !== uid))
                fail('Owned project repair required.');
            const project = snapshot.data();
            if (project.ownerId === uid && project.id === projectId)
                return;
            tx.update(ref, {
                id: projectId,
                ownerId: uid,
                members: [
                    { principalId: uid, role: 'owner' },
                    ...(project.members ?? []).filter((member) => member.role !== 'owner' && member.principalId !== uid),
                ],
            });
        });
        return { ok: true };
    }
    // Project ids are chosen by clients and projectShares is global: the claim registry decides who
    // owns an id (first owner wins, v2/project-claims.ts). Rename, re-share and delete are owner-only;
    // editors (invited or link) can still add boards through createProjectBoard.
    const claim = await claimProject(projectId, uid, 'callable');
    if (claim.ownerId !== uid)
        fail(claim.ownerId
            ? 'Only the project owner can manage this project.'
            : claim.reason === 'no-project'
                ? 'Project management access required.'
                : 'This project id is already in use.');
    const ownerId = uid;
    const email = verifiedEmail(request);
    const ref = db.doc(`users/${ownerId}/projects/${projectId}`);
    const snapshot = await ref.get();
    if (!snapshot.exists || snapshot.data()?.ownerId !== ownerId || snapshot.data()?.deletedAt)
        fail('Project management access required.');
    const project = snapshot.data();
    // A policy for this id published by anyone but the claim owner (before claims existed) is void.
    const reclaimed = await reclaimForeignPolicy(projectId, ownerId, project, request);
    if (action === 'rename') {
        const name = String(request.data.name ?? '')
            .trim()
            .slice(0, 200);
        if (!name)
            throw new HttpsError('invalid-argument', 'Enter a project name.');
        await db.runTransaction(async (tx) => {
            const latest = await tx.get(ref), share = await tx.get(db.doc(`projectShares/${projectId}`));
            if (share.exists && share.data()?.ownerId !== uid)
                fail('Only the project owner can manage this project.');
            if (latest.data()?.deletedAt)
                fail('Project was deleted.');
            tx.update(ref, { name, updatedAt: timestamp(), revision: Number(latest.data()?.revision ?? 0) + 1 });
            if (share.exists)
                tx.update(share.ref, { name, updatedAt: timestamp() });
        });
        await syncPolicyView('project', projectId);
    }
    else if (action === 'share' || action === 'delete') {
        if (action === 'delete') {
            const boards = await db.collection(`users/${ownerId}/projects/${projectId}/boards`).get();
            for (const board of boards.docs) {
                const share = db.doc(`boardShares/${board.id}`);
                if (!(await share.get()).exists)
                    await share.create({
                        boardId: board.id,
                        projectId,
                        ownerId,
                        boardName: board.data().name,
                        generalAccess: 'restricted',
                        generalRole: 'viewer',
                        invitedEmails: [],
                        collaborators: {},
                        inheritProjectAccess: true,
                        accessRevision: 1,
                        pending: false,
                    });
                else
                    await share.update({ projectId });
                await mirrorCurrentPolicy('board', board.id);
                await syncPolicyView('board', board.id);
            }
        }
        const committed = await mutatePolicy('project', projectId, ownerId, action === 'delete' ? { deletedAt: timestamp() } : sanitizePolicy(request.data.policy ?? {}), {
            projectId,
            name: project.name,
            ownerId,
            ownerName: request.auth?.token.name ?? 'Owner',
            ownerEmail: request.auth?.token.email ?? '',
            createdAt: project.createdAt,
            generalAccess: 'restricted',
            generalRole: 'viewer',
            collaborators: {},
            invitedEmails: [],
        }, { uid, email }, 
        // The client's revision belonged to the void policy that was just replaced.
        reclaimed ? undefined : request.data.expectedRevision);
        if (action === 'share')
            return { ok: true, policy: policyMetadata(committed) };
        if (action === 'delete')
            await ref.update({ deletedAt: timestamp(), updatedAt: timestamp() });
    }
    else
        throw new HttpsError('invalid-argument', 'Unknown project action.');
    return { ok: true };
});
/**
 * Replaces a `projectShares/{projectId}` document owned by someone other than the claim owner (a
 * squatter policy published before the claim registry) with a fresh restricted policy owned by
 * the claim owner. Such a policy never granted or blocked access to the owner's boards (rules and
 * functions ignore foreign project policies), so nothing of it is kept. The access revision keeps
 * increasing so the RTDB mirror accepts the new policy. Returns whether a policy was replaced.
 */
async function reclaimForeignPolicy(projectId, ownerId, project, request) {
    const db = getFirestore(), ref = db.doc(`projectShares/${projectId}`);
    const previousOwner = await db.runTransaction(async (tx) => {
        const current = await tx.get(ref);
        if (!current.exists || current.data()?.ownerId === ownerId)
            return null;
        tx.set(ref, {
            projectId,
            name: project.name,
            ownerId,
            ownerName: request.auth?.token.name ?? 'Owner',
            ownerEmail: request.auth?.token.email ?? '',
            createdAt: project.createdAt ?? timestamp(),
            updatedAt: timestamp(),
            generalAccess: 'restricted',
            generalRole: 'viewer',
            collaborators: {},
            invitedEmails: [],
            accessRevision: Number(current.data()?.accessRevision ?? 0) + 1,
            pending: false,
        });
        return String(current.data()?.ownerId ?? '');
    });
    if (previousOwner === null)
        return false;
    console.warn('project-policy-reclaimed', { projectId });
    await syncPolicyView('project', projectId);
    await mirrorCurrentPolicy('project', projectId);
    await refreshProjectStorageAccess(projectId, [ownerId, previousOwner]);
    return true;
}
export const manageBoardAccess = onCall({ region }, async (request) => {
    const uid = identity(request), boardId = id(request.data?.boardId), db = getFirestore();
    const existing = await db.doc(`boardShares/${boardId}`).get();
    const projectId = id(existing.data()?.projectId ?? request.data?.projectId);
    const [parent, board] = await Promise.all([
        db.doc(`users/${uid}/projects/${projectId}`).get(),
        db.doc(`users/${uid}/projects/${projectId}/boards/${boardId}`).get(),
    ]);
    if (!parent.exists ||
        parent.data()?.ownerId !== uid ||
        parent.data()?.deletedAt ||
        !board.exists ||
        board.data()?.active === false) {
        fail('Board owner access required.');
    }
    const action = request.data.action;
    if (action === 'capabilities')
        return { presentationSharing: true };
    const patch = action === 'private'
        ? { ...sanitizePolicy({}), inheritProjectAccess: false }
        : action === 'inherit'
            ? { inheritProjectAccess: true }
            : action === 'share'
                ? {
                    ...sanitizePolicy(request.data.policy ?? {}),
                    inheritProjectAccess: request.data.policy?.inheritProjectAccess !== false,
                }
                : action === 'delete'
                    ? { deletedAt: timestamp() }
                    : null;
    if (!patch)
        throw new HttpsError('invalid-argument', 'Unknown board action.');
    // Only the owner gets here; refresh the owner name collaborators see (policies created by
    // publishProjectBoard may carry the "Owner" placeholder). The board name is owned by
    // publishProjectBoard, which follows the private board document.
    const tokenName = typeof request.auth?.token.name === 'string' ? request.auth.token.name.slice(0, 120) : '';
    const names = action !== 'delete' && tokenName ? { ownerName: tokenName } : {};
    const committed = await mutatePolicy('board', boardId, uid, { ...patch, ...names, projectId }, {
        boardId,
        projectId,
        boardName: board.data().name,
        ownerId: uid,
        ownerName: request.auth?.token.name ?? 'Owner',
        ownerEmail: request.auth?.token.email ?? '',
        generalAccess: 'restricted',
        generalRole: 'viewer',
        invitedEmails: [],
        collaborators: {},
        inheritProjectAccess: true,
        sceneId: boardId,
        createdAt: board.data().createdAt,
    }, undefined, request.data.expectedRevision);
    if (action === 'delete')
        await board.ref.update({ active: false, updatedAt: timestamp() });
    return { ok: true, policy: policyMetadata(committed) };
});
/**
 * Workspace discovery for the signed-in caller.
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
export const listSharedProjects = onCall({ region }, async (request) => {
    const db = getFirestore(), targetId = request.data?.projectId ? id(request.data.projectId) : undefined;
    const uid = request.auth?.uid, email = verifiedEmail(request);
    // A single homepage call returns owned sharing metadata without drawing payloads.
    // Server-owned policy documents establish ownership; clients cannot write these fields.
    const fields = [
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
    const ownedPromise = request.data?.includeOwnedPolicies
        ? Promise.all([
            db
                .collection('projectShares')
                .where('ownerId', '==', identity(request))
                .select(...fields)
                .get(),
            db
                .collection('boardShares')
                .where('ownerId', '==', identity(request))
                .select(...fields)
                .get(),
        ]).then(([projects, boards]) => ({
            projects: projects.docs.map((snapshot) => ({ ...snapshot.data(), projectId: snapshot.id })),
            boards: boards.docs.map((snapshot) => ({ ...snapshot.data(), boardId: snapshot.id })),
        }))
        : Promise.resolve(undefined);
    const policiesPromise = targetId
        ? db
            .doc(`projectShares/${targetId}`)
            .get()
            .then((snapshot) => [snapshot])
        : uid && email
            ? db
                .collection('projectShares')
                .where('invitedEmails', 'array-contains', email)
                .get()
                .then((snapshot) => snapshot.docs)
            : Promise.resolve([]);
    const directPromise = request.data?.includeDirectBoards && uid && email && !targetId
        ? db
            .collection('boardShares')
            .where('invitedEmails', 'array-contains', email)
            .select(...fields)
            .get()
        : Promise.resolve(null);
    const [ownedPolicies, policies, directSnapshots] = await Promise.all([ownedPromise, policiesPromise, directPromise]);
    const projects = [], boards = [];
    for (const snapshot of policies) {
        if (!snapshot.exists)
            continue;
        const policy = snapshot.data(), role = policyRole(policy, uid, email);
        if (!role || (!targetId && policy.ownerId === uid))
            continue;
        const boardSnapshots = await db
            .collection(`users/${policy.ownerId}/projects/${snapshot.id}/boards`)
            .where('active', '==', true)
            .select('name', 'createdAt', 'updatedAt', 'revision')
            .get();
        const configs = boardSnapshots.empty
            ? []
            : await db.getAll(...boardSnapshots.docs.map((board) => db.doc(`boardShares/${board.id}`)), { fieldMask: fields });
        projects.push({
            id: snapshot.id,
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
        });
        for (let index = 0; index < boardSnapshots.docs.length; index++) {
            const board = boardSnapshots.docs[index], config = configs[index].data();
            if (!config || config.deletedAt || config.pending)
                continue;
            const directRole = policyRole(config, uid, email);
            if (config.inheritProjectAccess === false && !directRole)
                continue;
            const data = board.data();
            boards.push({
                id: board.id,
                projectId: snapshot.id,
                name: config.boardName ?? data.name,
                active: true,
                createdAt: data.createdAt,
                updatedAt: config.updatedAt ?? data.updatedAt,
                revision: data.revision ?? 0,
                baseRevision: data.revision ?? 0,
                syncStatus: 'synced',
                syncAttempts: 0,
                nextSyncAt: null,
                lastSyncError: null,
                inheritProjectAccess: config.inheritProjectAccess !== false,
                role: strongestRole(directRole, config.inheritProjectAccess !== false ? role : null),
            });
        }
    }
    // Boards the caller was invited to directly (by verified email), not through a shared project.
    // Contract: the listSharedProjects doc comment.
    const directBoards = [];
    const invitations = (directSnapshots?.docs ?? []).filter((snapshot) => {
        const config = snapshot.data();
        return (policyRole(config, uid, email) && config.ownerId !== uid && !boards.some((board) => board.id === snapshot.id));
    });
    // One batched read for every invitation's parent project, board metadata and project policy.
    const parentDocs = invitations.flatMap((snapshot) => {
        const { ownerId, projectId } = snapshot.data();
        return projectId
            ? [
                db.doc(`users/${ownerId}/projects/${projectId}`),
                db.doc(`users/${ownerId}/projects/${projectId}/boards/${snapshot.id}`),
                db.doc(`projectShares/${projectId}`),
            ]
            : [];
    });
    const parentSnapshots = parentDocs.length
        ? await db.getAll(...parentDocs, {
            fieldMask: ['name', 'deletedAt', 'pending', 'active', 'createdAt', 'updatedAt', 'revision', 'ownerId'],
        })
        : [];
    let cursor = 0;
    for (const snapshot of invitations) {
        const config = snapshot.data(), role = policyRole(config, uid, email);
        // A direct board invitation does not grant access to its project or sibling boards.
        let parent, board;
        if (config.projectId) {
            const [parentSnapshot, boardSnapshot, projectPolicy] = parentSnapshots.slice(cursor, cursor + 3);
            cursor += 3;
            // A project policy owned by someone else is not this board's parent.
            const ownPolicy = projectPolicy.data()?.ownerId === config.ownerId ? projectPolicy.data() : undefined;
            if (ownPolicy?.deletedAt || ownPolicy?.pending)
                continue;
            parent = parentSnapshot.data();
            board = boardSnapshot.data();
            if (!parent || parent.deletedAt || !board || board.active !== true)
                continue;
        }
        directBoards.push({
            id: snapshot.id,
            projectId: config.projectId ?? `shared-${config.ownerId}`,
            name: config.boardName ?? board?.name ?? 'Untitled board',
            active: true,
            createdAt: board?.createdAt ?? config.createdAt,
            updatedAt: config.updatedAt ?? board?.updatedAt,
            revision: board?.revision ?? 0,
            baseRevision: board?.revision ?? 0,
            syncStatus: 'synced',
            syncAttempts: 0,
            nextSyncAt: null,
            lastSyncError: null,
            role,
            inheritProjectAccess: config.inheritProjectAccess !== false,
            ownerId: config.ownerId,
            ownerName: config.ownerName ?? 'Owner',
            project: {
                id: config.projectId ?? `shared-${config.ownerId}`,
                // Do not disclose a private parent project's name through a board invitation.
                name: 'Shared boards',
                ownerId: config.ownerId,
                ownerName: config.ownerName ?? 'Owner',
                members: [],
                createdAt: config.createdAt,
                updatedAt: config.updatedAt,
                isShared: true,
            },
        });
    }
    return {
        projects,
        boards,
        // Present whenever requested without a projectId; empty for callers without a verified email.
        ...(request.data?.includeDirectBoards && !targetId ? { directBoards } : {}),
        ...(ownedPolicies ? { ownedPolicies } : {}),
    };
});
export const createProjectBoard = onCall({ region }, async (request) => {
    const uid = identity(request), projectId = id(request.data.projectId), boardId = id(request.data.boardId);
    const db = getFirestore(), policy = (await db.doc(`projectShares/${projectId}`).get()).data();
    const role = policyRole(policy, uid, verifiedEmail(request));
    if (role !== 'owner' && role !== 'editor')
        fail('Project editing access required.');
    // Only the claim owner's policy may add boards to a project id (v2/project-claims.ts).
    if ((await claimProject(projectId, policy.ownerId, 'callable')).ownerId !== policy.ownerId)
        fail('Project editing access required.');
    const ref = db.doc(`users/${policy.ownerId}/projects/${projectId}/boards/${boardId}`);
    const createdAt = timestamp();
    const board = {
        id: boardId,
        projectId,
        name: String(request.data.name ?? 'Untitled')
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
    await db.runTransaction(async (tx) => {
        const parent = await tx.get(db.doc(`projectShares/${projectId}`)), existing = await tx.get(ref), privateParent = await tx.get(db.doc(`users/${policy.ownerId}/projects/${projectId}`));
        if (!privateParent.exists || privateParent.data()?.deletedAt || privateParent.data()?.ownerId !== policy.ownerId)
            fail('Project was deleted or ownership changed.');
        const currentRole = policyRole(parent.data(), uid, verifiedEmail(request));
        if (currentRole !== 'owner' && currentRole !== 'editor')
            fail('Project editing access was revoked.');
        if (existing.exists)
            throw new HttpsError('already-exists', 'Board already exists.');
        tx.create(ref, board);
        tx.create(db.doc(`boardShares/${boardId}`), {
            boardId,
            projectId,
            ownerId: policy.ownerId,
            boardName: board.name,
            ownerName: policy.ownerName,
            createdAt,
            updatedAt: createdAt,
            sceneId: boardId,
            inheritProjectAccess: true,
            generalAccess: 'restricted',
            generalRole: 'viewer',
            invitedEmails: [],
            collaborators: {},
            accessRevision: 1,
            pending: false,
        });
    });
    await syncPolicyView('board', boardId);
    // No scene is written here: the first open creates the scene head (migrateBoardToV2, source 'none').
    await mirrorCurrentPolicy('board', boardId);
    return board;
});
// Publishes offline owner-created boards after their private cloud sync succeeds.
/** The owner's display name for a new policy when no project policy carries one. */
async function ownerDisplayName(uid) {
    try {
        return (await getAuth().getUser(uid)).displayName || null;
    }
    catch {
        return null;
    }
}
export const publishProjectBoard = onDocumentWritten({ document: 'users/{ownerId}/projects/{projectId}/boards/{boardId}', region: triggerRegion }, async (event) => {
    const { ownerId, projectId, boardId } = event.params;
    await publishBoardPolicy(ownerId, projectId, boardId);
});
/**
 * Creates or updates boardShares/{boardId} from the owner's private board document (and its view,
 * RTDB mirror and storage access). Run by the board-metadata trigger, and synchronously by the
 * migration callable on a board's first open so the editor starts with the policy in place
 * instead of restarting its session when the trigger lands a second later. Idempotent.
 */
export async function publishBoardPolicy(ownerId, projectId, boardId) {
    const db = getFirestore(), privateRef = db.doc(`users/${ownerId}/projects/${projectId}/boards/${boardId}`);
    const policyRef = db.doc(`boardShares/${boardId}`);
    const published = await db.runTransaction(async (tx) => {
        const board = await tx.get(privateRef), project = await tx.get(db.doc(`projectShares/${projectId}`)), privateProject = await tx.get(db.doc(`users/${ownerId}/projects/${projectId}`)), existing = await tx.get(policyRef);
        if (!board.exists)
            return false;
        const data = board.data();
        if (existing.exists) {
            const current = existing.data();
            if (current.ownerId !== ownerId)
                return false;
            if (data.active === false && !current.deletedAt) {
                tx.update(policyRef, {
                    deletedAt: timestamp(),
                    accessRevision: Number(current.accessRevision ?? 0) + 1,
                    pending: false,
                    projectId,
                });
                return true;
            }
            const update = {};
            if (!current.projectId)
                update.projectId = projectId;
            // The owner renames through the private board document; collaborators read the name from
            // the policy (and its share view), so keep it current. Editors rename via renameBoardV2.
            if (!current.deletedAt && typeof data.name === 'string' && data.name && current.boardName !== data.name)
                update.boardName = data.name;
            if (!Object.keys(update).length)
                return false;
            tx.update(policyRef, update);
            return true;
        }
        if (!privateProject.exists ||
            privateProject.data()?.deletedAt ||
            // Only the owner's own project policy counts; one claimed by someone else is ignored.
            (project.exists && project.data()?.ownerId === ownerId && project.data()?.deletedAt) ||
            data.active === false)
            return false;
        tx.create(policyRef, {
            boardId,
            projectId,
            ownerId,
            boardName: data.name,
            // Only the owner's own project policy may supply the name (a claimed project id must not).
            ownerName: (project.data()?.ownerId === ownerId ? project.data()?.ownerName : undefined) ??
                (await ownerDisplayName(ownerId)) ??
                'Owner',
            generalAccess: 'restricted',
            generalRole: 'viewer',
            collaborators: {},
            invitedEmails: [],
            inheritProjectAccess: true,
            sceneId: boardId,
            // Metadata written without timestamps (older clients, server-created boards) must not make the
            // policy create fail: Firestore rejects undefined fields.
            createdAt: data.createdAt ?? timestamp(),
            updatedAt: data.updatedAt ?? timestamp(),
            accessRevision: 1,
            pending: false,
        });
        return true;
    });
    // This trigger fires on every private board save; only touch the view when the policy changed.
    if (published)
        await syncPolicyView('board', boardId);
    await mirrorCurrentPolicy('board', boardId);
    await refreshStorageAccess(boardId, { ownerId, projectId });
}
