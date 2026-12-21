/**
 * Read-only access to legacy (v1) board content for migration: the chunked head revision and its
 * history (legacy-scene-read.ts), or the embedded scene on the board documents for boards that
 * were never chunked. Nothing here writes to legacy documents.
 */
import { getFirestore, Timestamp, type DocumentData, type QueryDocumentSnapshot } from 'firebase-admin/firestore'
import { CHECKPOINT_INTERVAL_MS, VERSION_TTL_MS } from './format.js'
import { loadLegacySceneRevision, type LegacyScene } from './legacy-scene-read.js'
import { millis } from './versions.js'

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

/** v1's LWW rule: the higher version wins, or the lower nonce on a tie. */
function winsOver(element: Record<string, unknown>, previous: Record<string, unknown>): boolean {
  const version = Number(element.version ?? 0)
  const previousVersion = Number(previous.version ?? 0)
  if (version !== previousVersion) return version > previousVersion
  return Number(element.versionNonce ?? 0) < Number(previous.versionNonce ?? 0)
}

const hasId = (element: unknown): element is Record<string, unknown> & { id: string } =>
  isObject(element) && typeof element.id === 'string' && element.id !== ''

/** Per element id the LWW winner. */
function mergeElements(...sides: unknown[][]): Record<string, unknown>[] {
  const merged = new Map<string, Record<string, unknown>>()
  for (const element of sides.flat().filter(hasId)) {
    const previous = merged.get(element.id)
    if (!previous || winsOver(element, previous)) merged.set(element.id, element)
  }
  return [...merged.values()]
}

const NESTED_ARRAY_KEYS = new Set(['_agenticWhiteboardNestedArray', '__agentic_whiteboard_nested_array__'])

/**
 * A board document's value as v1 read it (v1 `workspaceValue`): Firestore cannot store an array
 * inside an array, so v1 stored each inner array (line and arrow `points`) as a one-key map; every
 * v1 reader turned it back into the array. Copying the map form breaks every line and arrow (and
 * Excalidraw 0.18.1 then draws nothing: verify-boards on dev, 2026-12-22).
 */
export function unwrapNestedArrays(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(unwrapNestedArrays)
  if (value && typeof value === 'object') {
    const entries = Object.entries(value)
    if (entries.length === 1 && NESTED_ARRAY_KEYS.has(entries[0][0]) && Array.isArray(entries[0][1]))
      return entries[0][1].map(unwrapNestedArrays)
    return Object.fromEntries(entries.map(([key, item]) => [key, unwrapNestedArrays(item)]))
  }
  return value
}

/** The private board's and the share's embedded scenes, merged as the v1 client merged them. */
function mergeEmbedded(rawLeft: unknown, rawRight: unknown): LegacyScene | null {
  const left = unwrapNestedArrays(rawLeft)
  const right = unwrapNestedArrays(rawRight)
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

/** Millis of an ISO string or a Timestamp; NaN otherwise. */
const toMillis = (value: unknown): number => (typeof value === 'string' ? Date.parse(value) : millis(value))
const stringOrNull = (value: unknown) => (typeof value === 'string' ? value : null)

/** A history entry still inside the retention window, or null (malformed, undated or expired). */
function historyCandidate(data: DocumentData, nowMs: number): LegacyVersionCandidate | null {
  const createdAtMs = toMillis(data.serverCreatedAt)
  if (typeof data.sceneRevisionId !== 'string' || !Number.isSafeInteger(data.sceneGeneration) || !Number.isFinite(createdAtMs))
    return null
  const expiresAtMs = toMillis(data.expiresAt)
  if (Number.isFinite(expiresAtMs) && expiresAtMs <= nowMs) return null
  return {
    revisionId: data.sceneRevisionId,
    generation: data.sceneGeneration,
    createdAtMs,
    createdBy: stringOrNull(data.actorUid),
    named: false,
    label: null,
    expiresAtMs: Number.isFinite(expiresAtMs) ? expiresAtMs : createdAtMs + VERSION_TTL_MS,
    notesRevisionId: stringOrNull(data.notesRevisionId),
  }
}

/** A named version (never expires), or null when malformed. */
function namedCandidate(data: DocumentData, nowMs: number): LegacyVersionCandidate | null {
  if (typeof data.revisionId !== 'string' || !Number.isSafeInteger(data.generation)) return null
  const createdAtMs = toMillis(data.createdAt)
  return {
    revisionId: data.revisionId,
    generation: data.generation,
    createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : nowMs,
    createdBy: stringOrNull(data.createdBy),
    named: true,
    label: typeof data.name === 'string' ? data.name.slice(0, 200) : null,
    expiresAtMs: null,
    notesRevisionId: stringOrNull(data.notesRevisionId),
  }
}

const candidatesOf = (docs: QueryDocumentSnapshot[], build: (data: DocumentData) => LegacyVersionCandidate | null) =>
  docs.flatMap((doc) => build(doc.data()) ?? [])

/**
 * Keeps the last state of each editing burst (next change at least CHECKPOINT_INTERVAL_MS later)
 * and otherwise at most one state per interval. Input and output are oldest first.
 */
function thinToCheckpoints(chronological: LegacyVersionCandidate[]): LegacyVersionCandidate[] {
  const kept: LegacyVersionCandidate[] = []
  for (const [index, candidate] of chronological.entries()) {
    const next = chronological[index + 1]
    const last = kept[kept.length - 1]
    const burstEnd = !next || next.createdAtMs - candidate.createdAtMs >= CHECKPOINT_INTERVAL_MS
    const intervalDue = !last || candidate.createdAtMs - last.createdAtMs >= CHECKPOINT_INTERVAL_MS
    if (burstEnd || intervalDue) kept.push(candidate)
  }
  return kept
}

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
  // Several entries (renames, notes) can share one scene revision; keep the newest.
  const automatic = candidatesOf(history.docs, (data) => historyCandidate(data, nowMs))
  const byRevision = new Map(automatic.map((candidate) => [candidate.revisionId, candidate]))
  const chronological = [...byRevision.values()]
    .filter((candidate) => candidate.revisionId !== head.headRevisionId)
    .sort((a, b) => a.createdAtMs - b.createdAtMs)
  // A named version replaces an automatic one of the same revision.
  const merged = new Map<string, LegacyVersionCandidate>()
  const namedVersions = candidatesOf(named.docs, (data) => namedCandidate(data, nowMs))
  for (const candidate of [...thinToCheckpoints(chronological), ...namedVersions])
    if (candidate.named || !merged.has(candidate.revisionId)) merged.set(candidate.revisionId, candidate)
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
