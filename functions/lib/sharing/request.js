/** Request validation and policy building blocks shared by the sharing callables. */
import { HttpsError } from 'firebase-functions/v2/https';
import { verifiedEmailOf } from '../access-role.js';
export const timestamp = () => new Date().toISOString();
export const SHARE_ROLES = ['viewer', 'editor', 'presentation'];
export function fail(message) {
    throw new HttpsError('permission-denied', message);
}
export function id(value) {
    if (typeof value !== 'string' || !/^[\w-]{1,100}$/.test(value))
        throw new HttpsError('invalid-argument', 'Invalid ID.');
    return value;
}
/** The signed-in, non-anonymous caller. */
export function identity(request) {
    if (!request.auth || request.auth.token.firebase?.sign_in_provider === 'anonymous') {
        throw new HttpsError('unauthenticated', 'Sign in to manage your workspace.');
    }
    return request.auth.uid;
}
export const verifiedEmail = (request) => verifiedEmailOf(request.auth?.token);
/**
 * A collaborator email: exactly one "@" with text before it, no whitespace, "|" or "/" (member
 * view documents are keyed by email), and a "." inside the domain with text on both sides. Same
 * result as /^[^\s@|/]+@[^\s@|/]+\.[^\s@|/]+$/, without that pattern's backtracking.
 */
export function isCollaboratorEmail(value) {
    const at = value.indexOf('@');
    if (at < 1 || value.includes('@', at + 1) || /[\s|/]/.test(value))
        return false;
    return value.slice(at + 2, -1).includes('.');
}
function validShareRole(role) {
    if (!SHARE_ROLES.includes(String(role)))
        throw new HttpsError('invalid-argument', 'Unknown sharing role.');
    return role;
}
export function sanitizePolicy(input) {
    const collaborators = {};
    for (const [email, value] of Object.entries(input.collaborators ?? {})) {
        const normalized = email.trim().toLowerCase();
        if (!isCollaboratorEmail(normalized))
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
/** The policy as returned to the owner (never the legacy embedded scene). */
export function policyMetadata(policy) {
    const { scene: _scene, ...metadata } = policy;
    return metadata;
}
/** Owner name and email of a new policy, from the caller's token. */
export const ownerFromToken = (request) => ({
    ownerName: request.auth?.token.name ?? 'Owner',
    ownerEmail: request.auth?.token.email ?? '',
});
/** The sharing fields of a new policy: private, nobody invited. */
export const restrictedSharing = () => ({
    generalAccess: 'restricted',
    generalRole: 'viewer',
    collaborators: {},
    invitedEmails: [],
});
