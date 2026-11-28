export type AccessRole = 'owner' | 'editor' | 'viewer' | 'presentation'
export type AccessPolicy = Record<string, any>
/** The caller's email (lowercase) when the token marks it verified, else undefined. */
export function verifiedEmailOf(token: Record<string, unknown> | undefined): string | undefined {
  return token?.email_verified === true && typeof token.email === 'string' ? token.email.toLowerCase() : undefined
}
export const roleRank: Record<AccessRole, number> = { owner: 4, editor: 3, viewer: 2, presentation: 1 }
export function strongestRole(...roles: (AccessRole | null | undefined)[]): AccessRole | null {
  return roles.reduce<AccessRole | null>(
    (best, role) => (role && roleRank[role] !== undefined && (!best || roleRank[role] > roleRank[best]) ? role : best),
    null,
  )
}
export function policyRole(policy: AccessPolicy | undefined, uid?: string, email?: string): AccessRole | null {
  if (!policy || policy.deletedAt || policy.active === false) return null
  if (uid && policy.ownerId === uid) return 'owner'
  if (policy.pending) return null
  const direct =
    email && policy.invitedEmails?.includes(email) ? (policy.collaborators?.[email]?.role ?? 'viewer') : null
  const general = policy.generalAccess === 'anyone_with_link' ? (policy.generalRole ?? 'viewer') : null
  return strongestRole(direct, general)
}
/** Deleted, or pending for anyone but its owner: the policy grants nothing and blocks the board. */
export const blocksAccess = (policy: AccessPolicy, uid?: string) =>
  Boolean(policy.deletedAt) || policy.active === false || Boolean(policy.pending && policy.ownerId !== uid)

export function boardRole(
  policy: AccessPolicy,
  uid?: string,
  email?: string,
  parent?: AccessPolicy,
): AccessRole | null {
  // A project policy owned by someone else is not this board's parent (project ids are client-chosen
  // and projectShares is global): ignore it rather than letting it grant or block access.
  const ownParent = parent?.ownerId === policy.ownerId ? parent : undefined
  if (blocksAccess(policy, uid) || (ownParent && blocksAccess(ownParent, uid))) return null
  const inherited = policy.inheritProjectAccess === false ? null : policyRole(ownParent, uid, email)
  return strongestRole(policyRole(policy, uid, email), inherited)
}
