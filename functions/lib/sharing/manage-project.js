/** `manageProject({ projectId, action, ... })`: repair, rename, share or delete an owned project. */
import { getFirestore } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { claimProject } from '../v2/project-claims.js';
import { syncAccessFunctionRegion } from '../v2/params.js';
import { refreshProjectStorageAccess } from '../v2/storage-access.js';
import { mirrorCurrentPolicy, mutatePolicy, syncPolicyView } from './policy.js';
import { fail, id, identity, ownerFromToken, policyMetadata, restrictedSharing, sanitizePolicy, timestamp, verifiedEmail, } from './request.js';
/**
 * Private namespace ownership is authoritative for legacy/imported projects. An existing global
 * policy owned elsewhere must never be reassigned.
 */
async function repairProject(uid, projectId) {
    const db = getFirestore();
    const ref = db.doc(`users/${uid}/projects/${projectId}`);
    await db.runTransaction(async (tx) => {
        const [snapshot, policy] = await Promise.all([tx.get(ref), tx.get(db.doc(`projectShares/${projectId}`))]);
        const project = snapshot.data();
        if (!project || project.deletedAt || (policy.exists && policy.data()?.ownerId !== uid))
            fail('Owned project repair required.');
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
/**
 * Project ids are chosen by clients and projectShares is global: the claim registry decides who
 * owns an id (first owner wins, v2/project-claims.ts). Rename, re-share and delete are owner-only;
 * editors (invited or link) can still add boards through createProjectBoard.
 */
async function requireClaim(projectId, uid) {
    const claim = await claimProject(projectId, uid, 'callable');
    if (claim.ownerId === uid)
        return;
    if (claim.ownerId)
        fail('Only the project owner can manage this project.');
    fail(claim.reason === 'no-project' ? 'Project management access required.' : 'This project id is already in use.');
}
async function ownedProject(uid, projectId) {
    const project = (await getFirestore().doc(`users/${uid}/projects/${projectId}`).get()).data();
    if (!project || project.ownerId !== uid || project.deletedAt)
        fail('Project management access required.');
    return project;
}
/**
 * Replaces a `projectShares/{projectId}` document owned by someone other than the claim owner (a
 * squatter policy published before the claim registry) with a fresh restricted policy owned by
 * the claim owner. Such a policy never granted or blocked access to the owner's boards (rules and
 * functions ignore foreign project policies), so nothing of it is kept. The access revision keeps
 * increasing so the RTDB mirror accepts the new policy. Returns whether a policy was replaced.
 */
async function reclaimForeignPolicy(projectId, ownerId, project, request) {
    const db = getFirestore();
    const ref = db.doc(`projectShares/${projectId}`);
    const previousOwner = await db.runTransaction(async (tx) => {
        const current = (await tx.get(ref)).data();
        if (!current || current.ownerId === ownerId)
            return null;
        tx.set(ref, {
            projectId,
            name: project.name,
            ownerId,
            ...ownerFromToken(request),
            createdAt: project.createdAt ?? timestamp(),
            updatedAt: timestamp(),
            ...restrictedSharing(),
            accessRevision: Number(current.accessRevision ?? 0) + 1,
            pending: false,
        });
        return String(current.ownerId ?? '');
    });
    if (previousOwner === null)
        return false;
    console.warn('project-policy-reclaimed', { projectId });
    await syncPolicyView('project', projectId);
    await mirrorCurrentPolicy('project', projectId);
    await refreshProjectStorageAccess(projectId, [ownerId, previousOwner]);
    return true;
}
async function renameProject(uid, projectId, rawName) {
    const name = String(rawName ?? '')
        .trim()
        .slice(0, 200);
    if (!name)
        throw new HttpsError('invalid-argument', 'Enter a project name.');
    const db = getFirestore();
    const ref = db.doc(`users/${uid}/projects/${projectId}`);
    await db.runTransaction(async (tx) => {
        const latest = await tx.get(ref);
        const share = await tx.get(db.doc(`projectShares/${projectId}`));
        if (share.exists && share.data()?.ownerId !== uid)
            fail('Only the project owner can manage this project.');
        if (latest.data()?.deletedAt)
            fail('Project was deleted.');
        tx.update(ref, { name, updatedAt: timestamp(), revision: Number(latest.data()?.revision ?? 0) + 1 });
        if (share.exists)
            tx.update(share.ref, { name, updatedAt: timestamp() });
    });
    await syncPolicyView('project', projectId);
    return { ok: true };
}
/** Before a project is deleted, every board gets its own policy (kept bound to the project). */
async function registerProjectBoards(ownerId, projectId) {
    const db = getFirestore();
    const boards = await db.collection(`users/${ownerId}/projects/${projectId}/boards`).get();
    for (const board of boards.docs) {
        const share = db.doc(`boardShares/${board.id}`);
        if ((await share.get()).exists)
            await share.update({ projectId });
        else
            await share.create({
                boardId: board.id,
                projectId,
                ownerId,
                boardName: board.data().name,
                ...restrictedSharing(),
                inheritProjectAccess: true,
                accessRevision: 1,
                pending: false,
            });
        await mirrorCurrentPolicy('board', board.id);
        await syncPolicyView('board', board.id);
    }
}
function writeProjectPolicy(call, patch) {
    const { request, uid, projectId, project } = call;
    return mutatePolicy('project', projectId, uid, patch, {
        initial: { projectId, name: project.name, ownerId: uid, ...ownerFromToken(request), createdAt: project.createdAt, ...restrictedSharing() },
        actor: { uid, email: verifiedEmail(request) },
        // The client's revision belonged to the void policy that was just replaced.
        expectedRevision: call.reclaimed ? undefined : request.data.expectedRevision,
    });
}
async function deleteProject(call) {
    await registerProjectBoards(call.uid, call.projectId);
    await writeProjectPolicy(call, { deletedAt: timestamp() });
    await getFirestore()
        .doc(`users/${call.uid}/projects/${call.projectId}`)
        .update({ deletedAt: timestamp(), updatedAt: timestamp() });
    return { ok: true };
}
export const manageProject = onCall({ region: syncAccessFunctionRegion }, async (request) => {
    const uid = identity(request);
    const projectId = id(request.data?.projectId);
    const action = request.data?.action;
    if (action === 'repair')
        return repairProject(uid, projectId);
    await requireClaim(projectId, uid);
    const project = await ownedProject(uid, projectId);
    // A policy for this id published by anyone but the claim owner (before claims existed) is void.
    const reclaimed = await reclaimForeignPolicy(projectId, uid, project, request);
    const call = { request, uid, projectId, project, reclaimed };
    if (action === 'rename')
        return renameProject(uid, projectId, request.data.name);
    if (action === 'share')
        return { ok: true, policy: policyMetadata(await writeProjectPolicy(call, sanitizePolicy(request.data.policy ?? {}))) };
    if (action === 'delete')
        return deleteProject(call);
    throw new HttpsError('invalid-argument', 'Unknown project action.');
});
