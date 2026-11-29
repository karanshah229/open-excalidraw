// Unit tests: the sync status a session reports when it has no head yet, and the anonymous profile
// hash. Both were rewritten for Sonar (complexity, `|= 0`); these pin them to the old behaviour.
import assert from 'node:assert/strict'
import test from 'node:test'
import type { ReadOnlyReason, SyncStatus } from '../../apps/whiteboard/src/features/board-core/board-session'
import type { CloudState } from '../../apps/whiteboard/src/features/board-core/cloud-scene-store'
import { cloudSyncStatus } from '../../apps/whiteboard/src/features/board-core/session-status'
import { CITIES, COLLAB_COLORS, getAnonymousProfile } from '../../apps/whiteboard/src/features/collaboration/anonymous-user'

/** The status kind before the rewrite, kept verbatim as the reference. */
function referenceKind(
  cloud: CloudState,
  sessionReadOnly: ReadOnlyReason | null,
  online: boolean,
  pending: boolean,
): SyncStatus['kind'] {
  if (sessionReadOnly === 'blocked' || cloud.phase === 'blocked') return 'blocked'
  if (sessionReadOnly === 'invalid-scene' || cloud.phase === 'conflict') return 'conflict'
  if (sessionReadOnly === 'reconnecting') return 'reconnecting'
  if (!cloud.hasBase && cloud.creating) return !online ? 'offline' : cloud.phase === 'error' ? 'error' : 'saving'
  if (!cloud.hasBase) return online ? 'error' : 'offline'
  if (cloud.phase === 'saving' || cloud.phase === 'error') return cloud.phase
  if (cloud.phase === 'offline' || !online || sessionReadOnly === 'not-downloaded') return 'offline'
  return pending ? 'saved-locally' : 'synced'
}

/** Every combination of one value from each list (cartesian product), first list outermost. */
function product(lists: readonly (readonly unknown[])[]): unknown[][] {
  return lists.reduce<unknown[][]>((acc, list) => acc.flatMap((prefix) => list.map((value) => [...prefix, value])), [[]])
}

void test('cloudSyncStatus kind matches the previous logic for every combination', () => {
  const phases = ['idle', 'saving', 'error', 'offline', 'blocked', 'conflict'] as CloudState['phase'][]
  const readOnly: (ReadOnlyReason | null)[] = [null, 'blocked', 'invalid-scene', 'reconnecting', 'not-downloaded']
  const both = [true, false]
  // Same order as nested loops over phase, hasBase, creating, sessionReadOnly, online, pending.
  const combinations = product([phases, both, both, readOnly, both, both]) as [
    CloudState['phase'], boolean, boolean, ReadOnlyReason | null, boolean, boolean,
  ][]
  let cases = 0
  for (const [phase, hasBase, creating, sessionReadOnly, online, pending] of combinations) {
    const cloud = { phase, hasBase, creating, pending, revision: null, error: null } as unknown as CloudState
    const input = { cloud, sessionReadOnly, readOnly: sessionReadOnly, online, localPending: false }
    const label = JSON.stringify({ phase, hasBase, creating, sessionReadOnly, online, pending })
    assert.equal(cloudSyncStatus(input).kind, referenceKind(cloud, sessionReadOnly, online, pending), label)
    cases++
  }
  assert.equal(cases, 480)
})

/** The profile before the rewrite, kept as the reference (`hash |= 0` written as `hash = hash | 0`). */
function referenceProfile(uid: string): { displayName: string; color: string } {
  let hash = 0
  for (let i = 0; i < uid.length; i++) {
    hash = (hash << 5) - hash + uid.charCodeAt(i)
    hash = hash | 0
  }
  const positiveHash = Math.abs(hash)
  return {
    displayName: `Anonymous ${CITIES[positiveHash % CITIES.length]}`,
    color: COLLAB_COLORS[(positiveHash >> 3) % COLLAB_COLORS.length],
  }
}

void test('getAnonymousProfile gives every uid the same name and colour as before', () => {
  const uids = ['', 'a', 'zZ9', 'x'.repeat(200), '\u{1F600}é￿']
  let seed = 7
  const random = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 2 ** 32
  for (let n = 0; n < 5000; n++) {
    const length = 1 + Math.floor(random() * 40)
    uids.push(Array.from({ length }, () => String.fromCharCode(Math.floor(random() * 0xffff))).join(''))
  }
  for (const uid of uids) assert.deepEqual(getAnonymousProfile(uid), referenceProfile(uid), JSON.stringify(uid))
})
