import { HttpsError } from 'firebase-functions/v2/https';
import { blocksAccess, boardRole } from './access-role.js';
import { readData } from './v2/versions.js';
function denied() {
    throw new HttpsError('permission-denied', 'Current board editing access is required.');
}
const live = (value) => Boolean(value && !value.deletedAt && value.active !== false);
const boundTo = (share, binding) => share.ownerId === binding.ownerId && (share.projectId ?? null) === binding.projectId;
/**
 * The owner's project and board metadata must be live; returns the owner's own project policy (the
 * board's parent; project ids are client-chosen, so a policy owned by someone else is ignored).
 */
async function liveParentPolicy(read, boardId, binding, actor) {
    const projectPath = `users/${binding.ownerId}/projects/${binding.projectId}`;
    const parent = await read(projectPath);
    const board = await read(`${projectPath}/boards/${boardId}`);
    const policy = await read(`projectShares/${binding.projectId}`);
    const own = policy?.ownerId === binding.ownerId ? policy : undefined;
    if (!live(parent) || parent.ownerId !== binding.ownerId || !live(board))
        denied();
    if (own && blocksAccess(own, actor.uid))
        denied();
    return own;
}
/**
 * Board access for v2 callables (migration, rename): the board's live metadata, the share binding
 * and role. `editing` requires owner or editor. Reads join `tx` when given.
 */
export async function authorizeScene(boardId, binding, actor, tx, editing = true) {
    const read = (path) => readData(path, tx);
    const share = await read(`boardShares/${boardId}`);
    if (share && (!boundTo(share, binding) || !live(share)))
        denied();
    const { projectId } = binding;
    if (!projectId && !share)
        denied();
    const parentPolicy = projectId ? await liveParentPolicy(read, boardId, { ...binding, projectId }, actor) : undefined;
    const ownerRole = actor.uid === binding.ownerId ? 'owner' : null;
    const role = share ? boardRole(share, actor.uid, actor.email, parentPolicy) : ownerRole;
    if (!role || (editing && role !== 'owner' && role !== 'editor'))
        denied();
}
