import { signInAnonymously, updateProfile, type Auth, type User } from 'firebase/auth'
export { signInAnonymously, updateProfile }
import type { CollabUser } from './types'

export const CITIES = [
  'Mumbai',
  'Tokyo',
  'Berlin',
  'Paris',
  'Sydney',
  'Toronto',
  'Nairobi',
  'Oslo',
  'Kyoto',
  'Austin',
  'London',
  'Singapore',
  'Seoul',
  'Amsterdam',
  'Rio',
  'Stockholm',
  'Zurich',
  'Dublin',
  'Vienna',
  'Montreal',
] as const

export const COLLAB_COLORS = [
  '#E11D48', // rose-600
  '#2563EB', // blue-600
  '#059669', // emerald-600
  '#D97706', // amber-600
  '#7C3AED', // violet-600
  '#DB2777', // pink-600
  '#0891B2', // cyan-600
  '#4F46E5', // indigo-600
  '#EA580C', // orange-600
  '#16A34A', // green-600
] as const

// Several board effects can need authentication during the first render. Firebase
// may create different anonymous users for concurrent sign-in calls; the first
// caller would then hold a UID that no longer matches the authenticated RTDB
// connection. Deduplicate that bootstrap per Auth instance.
const pendingAnonymousSignIns = new WeakMap<Auth, Promise<User | null>>()

/**
 * Deterministically maps a string ID (e.g. Firebase UID) to a city name and color.
 * Guarantees that the same user/visitor gets the identical anonymous avatar across refreshes.
 */
export function getAnonymousProfile(uid: string): { displayName: string; color: string } {
  // A 32-bit string hash (hash * 31 + code); storing into an Int32Array wraps it to 32 bits.
  const hash = new Int32Array(1)
  // UTF-16 code units on purpose: code points would give non-ASCII ids a different avatar than before.
  for (let i = 0; i < uid.length; i++) hash[0] = Math.imul(hash[0], 31) + uid.charCodeAt(i) // NOSONAR (S7758)
  const positiveHash = Math.abs(hash[0])
  const cityIndex = positiveHash % CITIES.length
  const colorIndex = (positiveHash >> 3) % COLLAB_COLORS.length

  return {
    displayName: `Anonymous ${CITIES[cityIndex]}`,
    color: COLLAB_COLORS[colorIndex],
  }
}

/**
 * Generates a unique, tab-scoped session ID to prevent multi-tab self-collision.
 */
export function generateSessionId(): string {
  return crypto.randomUUID
    ? crypto.randomUUID()
    : `tab_${Array.from(crypto.getRandomValues(new Uint8Array(4)), (byte) => byte.toString(16).padStart(2, '0')).join('')}`
}

/**
 * Ensures an authenticated Firebase User exists.
 * Gracefully falls back to null if Anonymous auth is not yet enabled in the Firebase Console.
 */
export async function ensureAuthenticatedUser(auth: Auth): Promise<User | null> {
  if (auth.currentUser) {
    return auth.currentUser
  }

  const pending = pendingAnonymousSignIns.get(auth)
  if (pending) return pending

  const signIn = signInAnonymously(auth)
    .then((credential) => credential.user)
    .catch((err: any) => {
      console.warn(
        '[Collab] Anonymous auth not enabled in Firebase Console yet. Running in local session mode:',
        err?.message,
      )
      return null
    })
    .finally(() => pendingAnonymousSignIns.delete(auth))
  pendingAnonymousSignIns.set(auth, signIn)
  return signIn
}

/**
 * Resolves a full CollabUser for a Firebase User and specific tab session.
 */
export function resolveCollabUser(user: User, sessionId: string): CollabUser {
  const isExplicitName = Boolean(user.displayName && !user.displayName.startsWith('Anonymous '))
  const isNonAnonymous = !user.isAnonymous || isExplicitName

  if (!isNonAnonymous) {
    const profile = getAnonymousProfile(user.uid)
    return {
      uid: user.uid,
      sessionId,
      displayName: profile.displayName,
      color: profile.color,
      avatarUrl: undefined,
      isAnonymous: true,
    }
  }

  const profile = getAnonymousProfile(user.uid)
  const realName = user.displayName?.trim() || (user.email ? user.email.split('@')[0] : '') || profile.displayName

  return {
    uid: user.uid,
    sessionId,
    displayName: realName,
    color: profile.color,
    avatarUrl: user.photoURL || undefined,
    isAnonymous: false,
  }
}
