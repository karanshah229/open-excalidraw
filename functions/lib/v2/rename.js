/**
 * Board rename for editors of a v2 board: `renameBoardV2({ boardId, name })`.
 *
 * v1 let a board's owner or editor rename it through `updateBoardContent`, which wrote the name to
 * the owner's board metadata document and the share policy (`boardShares.boardName`). v2 has no
 * legacy head, so this callable performs the same two writes with the same authorization
 * (`authorizeScene` with editing rights: owner or editor, never viewers or presenters), bound to the
 * v2 head's owner and project. Owners keep renaming through their workspace (metadata sync).
 */
import { getFirestore } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { authorizeScene } from '../scene-access.js';
import { isBoardId } from './format.js';
import { enforceAppCheck, syncAccessFunctionRegion } from './params.js';
import { headRef, readHead } from './versions.js';
export const MAX_BOARD_NAME_LENGTH = 500;
export const renameBoardV2 = onCall({ region: syncAccessFunctionRegion, enforceAppCheck: enforceAppCheck.value() }, async (request) => {
    if (!request.auth)
        throw new HttpsError('unauthenticated', 'Sign in to rename this board.');
    const { boardId, name } = (request.data ?? {});
    if (!isBoardId(boardId))
        throw new HttpsError('invalid-argument', 'Invalid board identifier.');
    // Same bounds as v1's updateBoardContent.
    if (typeof name !== 'string' || !name.trim() || name.length > MAX_BOARD_NAME_LENGTH)
        throw new HttpsError('invalid-argument', 'Board name must contain 1 to 500 characters.');
    const actor = {
        uid: request.auth.uid,
        email: request.auth.token.email_verified === true ? String(request.auth.token.email ?? '').toLowerCase() : undefined,
    };
    const db = getFirestore();
    return db.runTransaction(async (tx) => {
        const head = readHead((await tx.get(headRef(boardId))).data());
        if (!head)
            throw new HttpsError('failed-precondition', 'Open the board once before renaming it.');
        const binding = { ownerId: head.ownerId, projectId: head.projectId ?? null };
        await authorizeScene(boardId, binding, actor, tx);
        const share = await tx.get(db.doc(`boardShares/${boardId}`));
        const updatedAt = new Date().toISOString();
        if (binding.projectId)
            tx.update(db.doc(`users/${binding.ownerId}/projects/${binding.projectId}/boards/${boardId}`), {
                name,
                updatedAt,
            });
        if (share.exists)
            tx.update(share.ref, { boardName: name, updatedAt });
        return { name };
    });
});
