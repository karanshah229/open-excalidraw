/**
 * Pure liveness decisions for the purge of deleted boards and projects (purge-deleted.ts).
 *
 * All deletion markers present must agree, so a partial operator restore (B73: clearing
 * `deletedAt` on the project, or `active: true` on the board) already keeps the content:
 * - board deleted: private board metadata `active === false` AND its `boardShares` policy (bound to
 *   the same owner and project) has `deletedAt`; the policy's `deletedAt` is the deletion time;
 * - project deleted: private project metadata `deletedAt` AND the owner's own `projectShares`
 *   policy (if any) has `deletedAt`; the later of the two is the deletion time.
 */
import type { DocumentData } from 'firebase-admin/firestore'
import { DAY_MS, isBoardId, VERSION_TTL_DAYS } from './format.js'
import { millis } from './versions.js'

/** Grace period between a soft delete and the purge: the version retention, so an operator can still restore. */
export const PURGE_GRACE_DAYS = VERSION_TTL_DAYS
export const PURGE_GRACE_MS = PURGE_GRACE_DAYS * DAY_MS

export type Doc = DocumentData | undefined
export type BoardBinding = { ownerId: string; projectId: string }

function rawMillis(value: unknown): number {
  if (typeof value === 'string') return Date.parse(value)
  if (typeof value === 'number') return value
  return value instanceof Date ? value.getTime() : millis(value)
}

/** Millis of an ISO string, Firestore Timestamp, Date or number; null when absent or unparseable. */
export function deletionTimeMs(value: unknown): number | null {
  if (value == null || value === '') return null
  const ms = rawMillis(value)
  return Number.isFinite(ms) ? ms : null
}

/** The latest of the deletion times, or null when any of them is unknown. */
function latestDeletionMs(values: unknown[]): number | null {
  const times = values.map(deletionTimeMs)
  return times.every((ms) => ms !== null) ? Math.max(...(times as number[])) : null
}

export type BoardSources = {
  boardId: string
  share: Doc
  head: Doc
  /** Binding of the enumeration that found the board (its project), used only without share and head. */
  hint?: BoardBinding
  projectMeta: Doc
  boardMeta: Doc
  projectShare: Doc
}

export type BoardDeletion =
  | { state: 'eligible'; binding: BoardBinding; scope: 'board' | 'project'; deletedAtMs: number }
  | { state: 'purged'; binding: BoardBinding }
  | { state: 'in-grace'; binding: BoardBinding; deletedAtMs: number }
  | { state: 'live' | 'skipped'; reason: string; binding?: BoardBinding }

const nonEmpty = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null)
const bindingOf = (data: Doc): { ownerId: string; projectId: string | null } | null => {
  const ownerId = nonEmpty(data?.ownerId)
  return ownerId ? { ownerId, projectId: nonEmpty(data?.projectId) } : null
}

const sameBinding = (a: { ownerId: string; projectId: string | null }, b: { ownerId: string; projectId: string | null }) =>
  a.ownerId === b.ownerId && a.projectId === b.projectId

/** The binding every source agrees on, or why there is none. */
export function resolveBinding(sources: Pick<BoardSources, 'share' | 'head' | 'hint'>): BoardBinding | { reason: string } {
  const share = bindingOf(sources.share)
  const head = bindingOf(sources.head)
  if (share && head && !sameBinding(share, head)) return { reason: 'binding-mismatch' }
  const binding = share ?? head ?? sources.hint ?? null
  if (!binding) return { reason: 'no-binding' }
  if (!binding.projectId) return { reason: 'no-project' }
  if (sources.hint && !sameBinding(sources.hint, binding)) return { reason: 'not-in-project' }
  return { ownerId: binding.ownerId, projectId: binding.projectId }
}

type DeletionMarker = { scope: 'board' | 'project'; deleted: boolean; ms: number | null }

function boardMarker(boardMeta: DocumentData, share: Doc): DeletionMarker {
  const deleted = boardMeta.active === false && Boolean(share?.deletedAt)
  return { scope: 'board', deleted, ms: deleted ? deletionTimeMs(share!.deletedAt) : null }
}

function projectMarker(projectMeta: DocumentData, projectShare: Doc, ownerId: string): DeletionMarker {
  // Only the owner's own project policy counts (project ids are client-chosen).
  const own = projectShare?.ownerId === ownerId ? projectShare : undefined
  const deleted = Boolean(projectMeta.deletedAt) && (!own || Boolean(own.deletedAt))
  if (!deleted) return { scope: 'project', deleted, ms: null }
  return { scope: 'project', deleted, ms: latestDeletionMs(own ? [projectMeta.deletedAt, own.deletedAt] : [projectMeta.deletedAt]) }
}

/** The earliest known deletion (the board's on a tie: the sort is stable), or undefined when no time is known. */
const earliestDeletion = (markers: DeletionMarker[]) =>
  markers.filter((marker): marker is DeletionMarker & { ms: number } => marker.ms !== null).sort((a, b) => a.ms - b.ms)[0]

/**
 * Pure liveness decision (unit-tested through the emulator suite). `cutoffMs` is now minus the
 * grace period: a deletion at or before it may be purged.
 */
export function evaluateBoardDeletion(sources: BoardSources, cutoffMs: number): BoardDeletion {
  if (!isBoardId(sources.boardId)) return { state: 'skipped', reason: 'invalid-board-id' }
  const binding = resolveBinding(sources)
  if ('reason' in binding) return { state: 'skipped', reason: binding.reason }
  const { share, projectMeta, boardMeta } = sources
  if (share?.purgedAt) return { state: 'purged', binding }
  if (!projectMeta || !boardMeta) return { state: 'skipped', reason: 'metadata-missing', binding }
  if (projectMeta.ownerId != null && projectMeta.ownerId !== binding.ownerId)
    return { state: 'skipped', reason: 'owner-mismatch', binding }
  const markers = [boardMarker(boardMeta, share), projectMarker(projectMeta, sources.projectShare, binding.ownerId)]
  if (!markers.some((marker) => marker.deleted)) {
    // One board marker without the other (an interrupted delete or a partial restore) counts as live.
    const partial = boardMeta.active === false || Boolean(share?.deletedAt)
    return { state: 'live', reason: partial ? 'partially-deleted' : 'not-deleted', binding }
  }
  const earliest = earliestDeletion(markers)
  if (!earliest) return { state: 'skipped', reason: 'unknown-deletion-time', binding }
  if (earliest.ms > cutoffMs) return { state: 'in-grace', binding, deletedAtMs: earliest.ms }
  return { state: 'eligible', binding, scope: earliest.scope, deletedAtMs: earliest.ms }
}

export type ProjectDeletion =
  | { state: 'eligible'; ownerId: string; deletedAtMs: number }
  | { state: 'purged' | 'live' | 'skipped' | 'in-grace'; reason: string; ownerId?: string }

export function evaluateProjectDeletion(projectId: string, share: Doc, meta: Doc, cutoffMs: number): ProjectDeletion {
  const ownerId = typeof share?.ownerId === 'string' ? share.ownerId : ''
  if (!ownerId || !/^[\w-]{1,128}$/.test(projectId)) return { state: 'skipped', reason: 'no-owner' }
  if (share?.purgedAt) return { state: 'purged', reason: 'purged', ownerId }
  if (!meta) return { state: 'skipped', reason: 'metadata-missing', ownerId }
  if (!meta.deletedAt || !share?.deletedAt) return { state: 'live', reason: 'not-deleted', ownerId }
  const since = latestDeletionMs([meta.deletedAt, share.deletedAt])
  if (since === null) return { state: 'skipped', reason: 'unknown-deletion-time', ownerId }
  if (since > cutoffMs) return { state: 'in-grace', reason: 'in-grace', ownerId }
  return { state: 'eligible', ownerId, deletedAtMs: since }
}
