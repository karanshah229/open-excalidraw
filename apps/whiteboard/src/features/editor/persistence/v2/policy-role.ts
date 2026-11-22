/**
 * Effective board role from the sharing policies, without importing the
 * Firebase-bound sharing service (keeps it unit-testable). Same rules as
 * `sharing-service.ts` `policyRole` / `strongestRole`: owner by uid; otherwise
 * the strongest of the public link role and the verified-email invitation,
 * combined with the inherited project role unless inheritance is switched off.
 */
export type ShareRoleName = 'viewer' | 'editor' | 'presentation'
export type EffectiveRole = 'owner' | ShareRoleName

export interface PolicyLike {
  ownerId?: string
  pending?: boolean
  deletedAt?: unknown
  generalAccess?: 'restricted' | 'anyone_with_link'
  generalRole?: ShareRoleName
  invitedEmails?: string[]
  collaborators?: Record<string, { role?: ShareRoleName }>
  inheritProjectAccess?: boolean
}

export interface PolicyUser {
  uid: string | null
  /** Verified email only (unverified emails never grant access). */
  email?: string | null
}

const RANK: Record<EffectiveRole, number> = { owner: 4, editor: 3, viewer: 2, presentation: 1 }

export function strongest(a: EffectiveRole | null, b: EffectiveRole | null): EffectiveRole | null {
  return a && (!b || RANK[a] >= RANK[b]) ? a : b
}

export function roleFromPolicy(policy: PolicyLike | null | undefined, user: PolicyUser): EffectiveRole | null {
  if (!policy || policy.deletedAt) return null
  if (user.uid && policy.ownerId === user.uid) return 'owner'
  if (policy.pending) return null
  const email = user.email?.trim().toLowerCase()
  const publicRole = policy.generalAccess === 'anyone_with_link' ? (policy.generalRole ?? 'viewer') : null
  const invited =
    email && policy.invitedEmails?.includes(email) ? (policy.collaborators?.[email]?.role ?? 'viewer') : null
  return strongest(publicRole, invited || null)
}

export function effectiveShareRole(
  policy: PolicyLike | null,
  parent: PolicyLike | null,
  user: PolicyUser | string | null,
): EffectiveRole | null {
  const who: PolicyUser = typeof user === 'string' || user === null ? { uid: user } : user
  if (!policy) return null
  if (who.uid && policy.ownerId === who.uid) return 'owner'
  const inherited = policy.inheritProjectAccess !== false ? roleFromPolicy(parent, who) : null
  return strongest(roleFromPolicy(policy, who), inherited)
}
