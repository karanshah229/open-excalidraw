/**
 * Read-only access to legacy (v1) board content for migration. Reuses the existing server-side
 * reader (`loadSceneRevision` in board-scenes.ts) and deletion-ledger merge; nothing here writes
 * to legacy documents.
 */
import { createHash } from 'node:crypto'
import { getFirestore, Timestamp, type DocumentData, type Transaction } from 'firebase-admin/firestore'
import { loadSceneRevision } from '../board-scenes.js'
import type { ScenePayload } from '../scene-codec.js'
import { reconcileElementsAndDeletionLedger } from '../scene-deletion-ledger.js'
import { CHECKPOINT_INTERVAL_MS, VERSION_TTL_MS } from './format.js'

export type LegacyBinding = { ownerId: string; projectId: string | null }

export type LegacyBoard = {
  binding: LegacyBinding
  /** `chunked`: boardScenes head with a committed revision; `embedded`: scene stored on board docs. */
  source: 'chunked' | 'embedded' | 'none'
  head: DocumentData | undefined
  scene: ScenePayload | null
  /** Identity of the legacy content that was read; see legacyFence(). */
  fence: string
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

function mergeEmbedded(left: unknown, right: unknown): ScenePayload | null {
  const a = isObject(left) ? left : null
  const b = isObject(right) ? right : null
  if (!a && !b) return null
  const merged = reconcileElementsAndDeletionLedger(
    (a?.elements as unknown[]) ?? [],
    (b?.elements as unknown[]) ?? [],
    [],
    [],
  )
  return {
    ...(a ?? {}),
    ...(b ?? {}),
    elements: merged.elements,
    appState: { ...((a?.appState as object) ?? {}), ...((b?.appState as object) ?? {}) },
    files: { ...((a?.files as object) ?? {}), ...((b?.files as object) ?? {}) },
  }
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex')

/**
 * Everything a legacy writer can change that the migration copies: the chunked head revision,
 * generation and restore lock, and the embedded scenes on the board documents. migrateBoard
 * re-reads it inside the transaction that creates the v2 head, so a legacy write that lands
 * while the migration converts content makes the migration retry instead of losing that write.
 */
export function legacyFence(
  head: DocumentData | undefined,
  share: DocumentData | undefined,
  privateBoard: DocumentData | undefined,
): string {
  return JSON.stringify({
    headRevisionId: head?.headRevisionId ?? null,
    generation: head?.generation ?? null,
    restoreOperationId: head?.restoreOperationId ?? null,
    shareScene: digest(share?.scene),
    boardScene: digest(privateBoard?.scene),
  })
}

function legacyRefs(boardId: string, binding: LegacyBinding) {
  const db = getFirestore()
  return {
    head: db.doc(`boardScenes/${boardId}`),
    share: db.doc(`boardShares/${boardId}`),
    privateBoard: binding.projectId
      ? db.doc(`users/${binding.ownerId}/projects/${binding.projectId}/boards/${boardId}`)
      : null,
  }
}

/** The fence as seen inside `tx` (reads only; call before any transactional write). */
export async function readLegacyFence(tx: Transaction, boardId: string, binding: LegacyBinding): Promise<string> {
  const refs = legacyRefs(boardId, binding)
  const head = await tx.get(refs.head)
  const share = await tx.get(refs.share)
  const privateBoard = refs.privateBoard ? await tx.get(refs.privateBoard) : null
  return legacyFence(head.data(), share.data(), privateBoard?.data())
}

/** Binding resolution mirrors ensureScene: share first, then the legacy head, then the request. */
export async function readLegacyBoard(boardId: string, fallbackOwnerId: string, requestedProjectId?: string | null) {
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
  const privateRef = legacyRefs(boardId, binding).privateBoard
  const privateBoard = privateRef ? (await privateRef.get()).data() : undefined
  const fence = legacyFence(head, share, privateBoard)
  if (head?.headRevisionId) {
    const { scene } = await loadSceneRevision(boardId, head)
    return { binding, source: 'chunked', head, scene, fence } satisfies LegacyBoard
  }
  const scene = mergeEmbedded(privateBoard?.scene, share?.scene)
  return { binding, source: scene ? 'embedded' : 'none', head, scene, fence } satisfies LegacyBoard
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
  return (await loadSceneRevision(boardId, { headRevisionId: revisionId, generation })).scene
}
