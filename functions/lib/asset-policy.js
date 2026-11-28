import { boardRole, verifiedEmailOf } from './access-role.js';
/** Missing flags are legacy active records; tombstones never grant image access. */
export function isAssetParentActive(data) {
    return Boolean(data && data.active !== false && !data.deletedAt);
}
/** Board grants and inherited project grants share one effective role resolver. */
export function canAccessAsset(config, identity, write, parent) {
    const role = boardRole(config, identity?.uid, verifiedEmailOf(identity?.token), parent);
    return Boolean(role && (!write || role === 'owner' || role === 'editor'));
}
export function canReadSpeakerNotes(config, identity, parent) {
    if (canAccessAsset(config, identity, true, parent))
        return true;
    if (!canAccessAsset(config, identity, false, parent))
        return false;
    const email = verifiedEmailOf(identity?.token);
    const grants = (policy) => (policy.generalAccess === 'anyone_with_link' && policy.generalRole === 'presentation') ||
        (email && policy.invitedEmails?.includes(email) && policy.collaborators?.[email]?.role === 'presentation');
    return Boolean(grants(config) || (parent && config.inheritProjectAccess !== false && grants(parent)));
}
