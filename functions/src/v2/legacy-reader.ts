/**
 * Read-only access to legacy (v1) board content for migration: the chunked head revision and its
 * history (legacy-scene-read.ts), or the embedded scene on the board documents for boards that
 * were never chunked. Nothing here writes to legacy documents.
 */
import { getFirestore, Timestamp, type DocumentData } from 'firebase-admin/firestore'
import { CHECKPOINT_INTERVAL_MS, VERSION_TTL_MS } from './format.js'
import { loadLegacySceneRevision, type LegacyScene } from './legacy-scene-read.js'

export type LegacyBinding = { ownerId: string; projectId: string | null }

export type LegacyBoard = {
  binding: LegacyBinding
  /** `chunked`: boardScenes head with a committed revision; `embedded`: scene stored on board docs. */
  source: 'chunked' | 'embedded' | 'none'
  head: DocumentData | undefined
  scene: LegacyScene | null
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

/** Per element id the winner by v1's LWW rule: higher version, or lower nonce on a tie. */
function mergeElements(...sides: unknown[][]): Record<string, unknown>[] {
  const merged = new Map<string, Record<string, unknown>>()
  for (const side of sides)
    for (const element of side) {
      if (!isObject(element) || typeof element.id !== 'string' || !element.id) continue
      const previous = merged.get(element.id)
      const version = Number(element.version ?? 0)
      const previousVersion = Number(previous?.version ?? 0)
      if (
        !previous ||
        version > previousVersion ||
        (version === previousVersion && Number(element.versionNonce ?? 0) < Number(previous.versionNonce ?? 0))
      )
        merged.set(element.id, element)
    }
  return [...merged.values()]
}

/** The private board's and the share's embedded scenes, merged as the v1 client merged them. */
function mergeEmbedded(left: unknown, right: unknown): LegacyScene | null {
  const a = isObject(left) ? left : null
  const b = isObject(right) ? right : null
  if (!a && !b) return null
  return {
    ...(a ?? {}),
    ...(b ?? {}),
    elements: mergeElements((a?.elements as unknown[]) ?? [], (b?.elements as unknown[]) ?? []),
    appState: { ...((a?.appState as object) ?? {}), ...((b?.appState as object) ?? {}) },
    files: { ...((a?.files as object) ?? {}), ...((b?.files as object) ?? {}) },
  }
}

/** Binding resolution: share first, then the legacy head, then the request. */
export async function readLegacyBoard(
  boardId: string,
  fallbackOwnerId: string,
  requestedProjectId?: string | null,
): Promise<LegacyBoard> {
  const db = getFirestore()
  const [headSnapshot, shareSnapshot] = await Promise.all([
    db.doc(`boardScenes/${boardId}`).get(),
    db.doc(`boardShares/${boardId}`).get(),
  ])
  const head = headSnapshot.data()
  const share = shareSnapshot.data()
  const binding: LegacyBinding = {
    ownerId: share?.ownerId ?? head?.ownerId ?? fallbackOwnerId,
    projectId: share?.projectId ?? head?.projectId ?? requestedProjectId ?? null,
  }
  if (head?.headRevisionId)
    return { binding, source: 'chunked', head, scene: await loadLegacySceneRevision(boardId, head) }
  const privateBoard = binding.projectId
    ? (await db.doc(`users/${binding.ownerId}/projects/${binding.projectId}/boards/${boardId}`).get()).data()
    : undefined
  const scene = mergeEmbedded(privateBoard?.scene, share?.scene)
  return { binding, source: scene ? 'embedded' : 'none', head, scene }
}

export type LegacyVersionCandidate = {
  revisionId: string
  generation: number
  createdAtMs: number
  createdBy: string | null
  named: boolean
  label: string | null
  expiresAtMs: number | null
  /** Legacy speaker-note snapshot of this version (null when unknown). */
  notesRevisionId: string | null
}

const toMillis = (value: unknown): number =>
  value instanceof Timestamp
    ? value.toMillis()
    : typeof value === 'string'
      ? Date.parse(value)
      : typeof (value as { toMillis?: unknown })?.toMillis === 'function'
        ? (value as { toMillis(): number }).toMillis()
        : NaN

/**
 * Legacy history entries newer than the v2 retention window, thinned to the v2 checkpoint
 * granularity: every named version, the last state of each editing burst (next change at least
 * CHECKPOINT_INTERVAL_MS later), and otherwise at most one state per interval. Newest first,
 * capped at `max`. The current legacy head revision is excluded (it becomes the v2 head).
 */
export async function listLegacyVersionCandidates(
  boardId: string,
  head: DocumentData,
  nowMs: number,
  max: number,
): Promise<LegacyVersionCandidate[]> {
  const db = getFirestore()
  const cutoff = Timestamp.fromMillis(nowMs - VERSION_TTL_MS)
  const versions = db.collection(`boardScenes/${boardId}/versions`)
  const [history, named] = await Promise.all([
    versions.where('serverCreatedAt', '>=', cutoff).orderBy('serverCreatedAt').get(),
    versions.where('kind', '==', 'named').get(),
  ])
  const byRevision = new Map<string, LegacyVersionCandidate>()
  for (const doc of history.docs) {
    const data = doc.data()
    const createdAtMs = toMillis(data.serverCreatedAt)
    if (typeof data.sceneRevisionId !== 'string' || !Number.isSafeInteger(data.sceneGeneration)) continue
    if (!Number.isFinite(createdAtMs)) continue
    const expiresAtMs = toMillis(data.expiresAt)
    if (Number.isFinite(expiresAtMs) && expiresAtMs <= nowMs) continue
    // Several entries (renames, notes) can share one scene revision; keep the newest.
    byRevision.set(data.sceneRevisionId, {
      revisionId: data.sceneRevisionId,
      generation: data.sceneGeneration,
      createdAtMs,
      createdBy: typeof data.actorUid === 'string' ? data.actorUid : null,
      named: false,
      label: null,
      expiresAtMs: Number.isFinite(expiresAtMs) ? expiresAtMs : createdAtMs + VERSION_TTL_MS,
      notesRevisionId: typeof data.notesRevisionId === 'string' ? data.notesRevisionId : null,
    })
  }
  const chronological = [...byRevision.values()]
    .filter((candidate) => candidate.revisionId !== head.headRevisionId)
    .sort((a, b) => a.createdAtMs - b.createdAtMs)
  const kept: LegacyVersionCandidate[] = []
  for (let index = 0; index < chronological.length; index++) {
    const candidate = chronological[index]
    const next = chronological[index + 1]
    const last = kept[kept.length - 1]
    const burstEnd = !next || next.createdAtMs - candidate.createdAtMs >= CHECKPOINT_INTERVAL_MS
    const intervalDue = !last || candidate.createdAtMs - last.createdAtMs >= CHECKPOINT_INTERVAL_MS
    if (burstEnd || intervalDue) kept.push(candidate)
  }
  const namedCandidates: LegacyVersionCandidate[] = []
  for (const doc of named.docs) {
    const data = doc.data()
    if (typeof data.revisionId !== 'string' || !Number.isSafeInteger(data.generation)) continue
    const createdAtMs = toMillis(data.createdAt)
    namedCandidates.push({
      revisionId: data.revisionId,
      generation: data.generation,
      createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : nowMs,
      createdBy: typeof data.createdBy === 'string' ? data.createdBy : null,
      named: true,
      label: typeof data.name === 'string' ? data.name.slice(0, 200) : null,
      expiresAtMs: null,
      notesRevisionId: typeof data.notesRevisionId === 'string' ? data.notesRevisionId : null,
    })
  }
  const merged = new Map<string, LegacyVersionCandidate>()
  for (const candidate of [...kept, ...namedCandidates]) {
    const existing = merged.get(candidate.revisionId)
    if (!existing || candidate.named) merged.set(candidate.revisionId, candidate)
  }
  // Named versions first so the cap never drops them, then newest automatic ones.
  return [...merged.values()]
    .sort((a, b) => Number(b.named) - Number(a.named) || b.createdAtMs - a.createdAtMs)
    .slice(0, max)
    .sort((a, b) => b.createdAtMs - a.createdAtMs)
}

/** Load one legacy revision's scene. Throws if it was swept or is corrupt. */
export async function loadLegacyRevision(boardId: string, revisionId: string, generation: number) {
  return loadLegacySceneRevision(boardId, { headRevisionId: revisionId, generation })
}
