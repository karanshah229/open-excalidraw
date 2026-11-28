/**
 * Lazy per-board migration to the v2 core (ADR 008 §3): `migrateBoardToV2({ boardId, projectId? })`.
 *
 * Migrated: the committed legacy head scene (chunked `boardScenes` revision, or the embedded
 * scene on the board documents for boards that were never chunked), its image bytes (copied to
 * `boards/{id}/files/{fileId}`), and legacy history newer than 30 days thinned to v2 checkpoint
 * granularity (named versions always included). Not migrated: uncheckpointed RTDB deltas, the
 * deletion ledger and other non-scene top-level fields, branches/receipts. Speaker notes: the
 * current legacy note snapshot is copied into `slideNotes/{id}/notes/*` (flattenLegacyNotes,
 * idempotent, also on later calls) and each migrated version gets a copy of the text of its legacy
 * note snapshot. Any user with read access may migrate. Legacy documents are only read, never changed.
 *
 * Speed (a first open waits for this call): the documents a board needs are read in one batch, a
 * board without legacy content gets its empty head with a plain create, and the board's access
 * (share policy, storage access) is published while the head is written. A board created on this
 * device sends its metadata (`create`, see create-board.ts), so the call also replaces the client's
 * own metadata transactions on the way to the canvas.
 */
import { randomUUID } from 'node:crypto'
import { getFirestore, Timestamp, type DocumentData, type DocumentReference, type Transaction } from 'firebase-admin/firestore'
import { HttpsError, onCall, type CallableRequest } from 'firebase-functions/v2/https'
import { authorizeScene, type SceneActor, type SceneBinding } from '../scene-access.js'
import {
  createSceneObject,
  encodeSceneObject,
  FORMAT_VERSION,
  isBoardId,
  pickPersistedAppState,
  SCENE_CONTENT_TYPE,
  sceneObjectPath,
  sha256Hex,
  type SceneObject,
} from './format.js'
import { ensureFirstOpenMetadata, parseFirstOpenMetadata, type FirstOpenOutcome } from './create-board.js'
import { copyLegacyVersionNotes, flattenLegacyNotes } from './legacy-notes.js'
import { listLegacyVersionCandidates, loadLegacyRevision, readLegacyBoard } from './legacy-reader.js'
import { migrateSceneFiles, type FileMigrationReport } from './migrate-files.js'
import { enforceAppCheck, syncAccessFunctionRegion } from './params.js'
import { publishBoardPolicy } from '../project-access.js'
import { refreshStorageAccess } from './storage-access.js'
import { createObject, deleteObjectIfExists } from './storage-io.js'
import { headRef, millis, readHead, versionRef, type AdminSceneHead, type AdminSceneVersion } from './versions.js'

export const MAX_MIGRATED_VERSIONS = 50
const SCENE_FIELDS = new Set(['elements', 'appState', 'files'])

export type HeadSummary = {
  ownerId: string
  projectId: string | null
  revision: number
  objectPath: string
  sha256: string
  sizeBytes: number
  elementCount: number
  updatedAtMs: number
}

export type MigrationResult = {
  migrated: boolean
  head: HeadSummary
  source?: 'chunked' | 'embedded' | 'none'
  versionsMigrated?: number
  versionsFailed?: number
  versionsSkippedForTime?: number
  files?: FileMigrationReport
  droppedFields?: string[]
}

export type MigrationOptions = {
  actor: SceneActor
  projectId?: string | null
  /** Admin batch migration only: the operator is trusted, no share checks. */
  skipAuthorization?: boolean
  nowMs?: number
  maxVersions?: number
  /** Stop converting older versions after this long (the head is always migrated). */
  versionBudgetMs?: number
  /**
   * Documents already read (and written) by this call, by path (`undefined` = missing), e.g. by the
   * first-open metadata transaction; they replace the batched first read.
   */
  prefetched?: Map<string, DocumentData | undefined>
  /**
   * Called once the caller is authorized, with the board's binding, and awaited before the call
   * returns. It runs while the head is written (the callable publishes the board's access there).
   */
  onAuthorized?: (binding: SceneBinding) => Promise<unknown>
}

/**
 * Reads served from one batched read (`getAll`, one round trip) instead of one document at a time.
 * A path outside the batch is read normally. Passed to `authorizeScene` as its transaction-like
 * reader, so its decision is unchanged.
 */
type DocumentReader = { data(path: string): Promise<DocumentData | undefined>; asTransaction(): Transaction }

function documentReader(docs: Map<string, DocumentData | undefined>): DocumentReader {
  const db = getFirestore()
  const data = async (path: string) => (docs.has(path) ? docs.get(path) : (await db.doc(path).get()).data())
  return {
    data,
    asTransaction: () =>
      ({
        get: async (ref: DocumentReference) => {
          const value = await data(ref.path)
          return { exists: value !== undefined, data: () => value }
        },
      }) as unknown as Transaction,
  }
}

/**
 * The documents a first open needs, in one round trip: the head, the legacy head, the share policy
 * and, for the binding the caller names (its own project), the project and board metadata and the
 * project policy. Those are exactly what `authorizeScene` reads for an owner's board.
 */
async function firstReads(boardId: string, uid: string, projectId: string | null) {
  const db = getFirestore()
  const paths = [headRef(boardId).path, `boardScenes/${boardId}`, `boardShares/${boardId}`]
  if (projectId)
    paths.push(
      `users/${uid}/projects/${projectId}`,
      `users/${uid}/projects/${projectId}/boards/${boardId}`,
      `projectShares/${projectId}`,
    )
  const snapshots = await db.getAll(...paths.map((path) => db.doc(path)))
  return new Map(snapshots.map((snapshot) => [snapshot.ref.path, snapshot.data()]))
}

export function summarizeHead(head: AdminSceneHead): HeadSummary {
  return {
    ownerId: head.ownerId,
    projectId: head.projectId ?? null,
    revision: head.revision,
    objectPath: head.objectPath,
    sha256: head.sha256,
    sizeBytes: head.sizeBytes,
    elementCount: head.elementCount,
    updatedAtMs: millis(head.updatedAt),
  }
}

/**
 * Legacy content to a v2 scene object: persisted appState subset (as the client saves it), file
 * metadata only, and numeric version/versionNonce on every element (the v2 contract requires them;
 * Excalidraw always sets them, very old embedded scenes might not).
 */
export function legacyToSceneObject(scene: { elements?: unknown[]; appState?: unknown; files?: unknown }): SceneObject {
  const elements = (Array.isArray(scene.elements) ? scene.elements : []).map((element) => {
    const value = element as Record<string, unknown>
    return {
      ...value,
      version: Number.isFinite(value?.version) ? value.version : 1,
      versionNonce: Number.isFinite(value?.versionNonce) ? value.versionNonce : 0,
    }
  })
  return createSceneObject({
    elements,
    appState: pickPersistedAppState((scene.appState as Record<string, unknown>) ?? {}),
    files: (scene.files as Record<string, unknown>) ?? {},
  })
}

async function uploadScene(boardId: string, revision: number, scene: SceneObject, uploaded: string[]) {
  const bytes = encodeSceneObject(scene)
  const path = sceneObjectPath(boardId, revision, randomUUID())
  await createObject(path, bytes, SCENE_CONTENT_TYPE, { migratedFrom: 'legacy' })
  uploaded.push(path)
  return { path, sha256: sha256Hex(bytes), sizeBytes: bytes.byteLength }
}

export async function migrateBoard(boardId: string, options: MigrationOptions): Promise<MigrationResult> {
  if (!isBoardId(boardId)) throw new HttpsError('invalid-argument', 'Invalid board identifier.')
  if (options.projectId != null && !isBoardId(options.projectId))
    throw new HttpsError('invalid-argument', 'Invalid project identifier.')
  const started = Date.now()
  const nowMs = options.nowMs ?? started
  const reader = documentReader(
    options.prefetched ?? (await firstReads(boardId, options.actor.uid, options.projectId ?? null)),
  )
  // The access publication (onAuthorized) runs while the head is written; awaited before returning.
  let publishing: Promise<unknown> | null = null
  const authorized = async (binding: SceneBinding) => {
    if (!options.skipAuthorization)
      await authorizeScene(boardId, binding, options.actor, reader.asTransaction(), false)
    if (options.onAuthorized && !publishing) {
      publishing = options.onAuthorized(binding)
      publishing.catch(() => {})
    }
  }
  const finish = async <T>(result: T): Promise<T> => {
    await publishing
    return result
  }

  const existing = readHead(await reader.data(headRef(boardId).path))
  if (existing) {
    await authorized({ ownerId: existing.ownerId, projectId: existing.projectId ?? null })
    // Notes are flattened from a legacy head only (flattenLegacyNotes finds nothing without one).
    if (await reader.data(`boardScenes/${boardId}`)) await flattenNotes(boardId)
    return finish({ migrated: false, head: summarizeHead(existing) })
  }

  // No legacy content at all (a brand-new board): no legacy head and no embedded scene.
  const legacyHead = await reader.data(`boardScenes/${boardId}`)
  const share = await reader.data(`boardShares/${boardId}`)
  if (!legacyHead && !share?.scene) {
    // Same binding as readLegacyBoard: share first, then the request.
    const binding: SceneBinding = {
      ownerId: share?.ownerId ?? options.actor.uid,
      projectId: share?.projectId ?? options.projectId ?? null,
    }
    const privateBoard = binding.projectId
      ? await reader.data(`users/${binding.ownerId}/projects/${binding.projectId}/boards/${boardId}`)
      : undefined
    if (binding.projectId && !privateBoard?.scene)
      return finish(await migrateEmptyBoard(boardId, binding, options, authorized))
  }

  const legacy = await readLegacyBoard(boardId, options.actor.uid, options.projectId)
  // Read access is enough: migration only converts existing content, server-side and idempotently.
  await authorized(legacy.binding)
  if (!legacy.binding.projectId && !legacy.head && legacy.source === 'none')
    throw new HttpsError('failed-precondition', 'Board has no metadata to migrate.')

  const files: FileMigrationReport = { copied: [], alreadyPresent: [], missing: [], rejected: [] }
  const legacyScene = legacy.scene ?? { elements: [], appState: {}, files: {} }
  const droppedFields = Object.keys(legacyScene).filter((key) => !SCENE_FIELDS.has(key))
  const headScene = legacyToSceneObject(legacyScene)
  await migrateSceneFiles(boardId, legacy.binding.ownerId, (legacyScene.files as Record<string, unknown>) ?? {}, files)

  const candidates =
    legacy.source === 'chunked' && legacy.head
      ? await listLegacyVersionCandidates(boardId, legacy.head, nowMs, options.maxVersions ?? MAX_MIGRATED_VERSIONS)
      : []
  // Revisions 1..K are reserved for versions (oldest = 1), the head gets K + 1. Gaps left by
  // versions that fail to load are harmless: version ids only need to be unique and below the head.
  const headRevision = candidates.length + 1
  const uploaded: string[] = []
  try {
    const headObject = await uploadScene(boardId, headRevision, headScene, uploaded)
    const versions: AdminSceneVersion[] = []
    const noteLinks: [revision: number, notesRevisionId: string][] = []
    let versionsFailed = 0
    let versionsSkippedForTime = 0
    const budget = options.versionBudgetMs ?? 150_000
    for (let index = 0; index < candidates.length; index++) {
      const candidate = candidates[index]
      if (Date.now() - started > budget) {
        versionsSkippedForTime = candidates.length - index
        break
      }
      try {
        const scene = await loadLegacyRevision(boardId, candidate.revisionId, candidate.generation)
        const object = legacyToSceneObject(scene)
        await migrateSceneFiles(boardId, legacy.binding.ownerId, (scene.files as Record<string, unknown>) ?? {}, files)
        const revision = candidates.length - index
        const stored = await uploadScene(boardId, revision, object, uploaded)
        versions.push({
          formatVersion: FORMAT_VERSION,
          revision,
          objectPath: stored.path,
          sha256: stored.sha256,
          sizeBytes: stored.sizeBytes,
          elementCount: object.elements.length,
          fileIds: object.fileIds,
          createdAt: Timestamp.fromMillis(candidate.createdAtMs),
          createdBy: candidate.createdBy,
          reason: candidate.named ? 'named' : 'edit',
          keptBecause: 'migrated',
          label: candidate.label,
          expiresAt: candidate.expiresAtMs === null ? null : Timestamp.fromMillis(candidate.expiresAtMs),
        })
        if (candidate.notesRevisionId) noteLinks.push([revision, candidate.notesRevisionId])
      } catch (error) {
        // Best effort: revisions swept by the legacy cleanup (risks R1–R3) cannot be loaded.
        versionsFailed++
        console.warn('v2-migrate-version-failed', boardId, candidate.revisionId, String(error))
      }
    }

    const head = newHead(legacy.binding, headRevision, headObject, headScene, options.actor.uid)
    const winner = await getFirestore().runTransaction(async (tx) => {
      const current = readHead((await tx.get(headRef(boardId))).data())
      if (current) return current
      tx.create(headRef(boardId), head)
      for (const version of versions) tx.set(versionRef(boardId, version.revision), version)
      return null
    })
    await flattenNotes(boardId)
    if (winner) {
      // A concurrent migration won; our objects are unreferenced.
      await Promise.allSettled(uploaded.map((path) => deleteObjectIfExists(path)))
      return finish({ migrated: false, head: summarizeHead(winner) })
    }
    // Speaker notes of migrated versions (best effort, history previews only).
    await Promise.allSettled(
      noteLinks.map(([revision, notesRevisionId]) => copyLegacyVersionNotes(boardId, String(revision), notesRevisionId)),
    )
    return finish({
      migrated: true,
      head: summarizeHead(head),
      source: legacy.source,
      versionsMigrated: versions.length,
      versionsFailed,
      versionsSkippedForTime,
      files,
      droppedFields,
    })
  } catch (error) {
    await Promise.allSettled(uploaded.map((path) => deleteObjectIfExists(path)))
    throw error
  }
}

function newHead(
  binding: SceneBinding,
  revision: number,
  object: { path: string; sha256: string; sizeBytes: number },
  scene: SceneObject,
  uid: string,
): AdminSceneHead {
  return {
    formatVersion: FORMAT_VERSION,
    ownerId: binding.ownerId,
    projectId: binding.projectId,
    revision,
    objectPath: object.path,
    sha256: object.sha256,
    sizeBytes: object.sizeBytes,
    elementCount: scene.elements.length,
    updatedAt: Timestamp.now(),
    updatedBy: uid,
    reason: 'migrate',
    label: null,
  }
}

/** gRPC ALREADY_EXISTS: `create` found the document. */
const ALREADY_EXISTS = 6

/**
 * A board without legacy content (a brand-new board): an empty head bound to the board's owner and
 * project (B20), written with a plain create (no versions, no notes to flatten). A concurrent
 * migration that created the head first wins; this call's object is then removed.
 */
async function migrateEmptyBoard(
  boardId: string,
  binding: SceneBinding,
  options: MigrationOptions,
  authorized: (binding: SceneBinding) => Promise<void>,
): Promise<MigrationResult> {
  await authorized(binding)
  const scene = legacyToSceneObject({ elements: [], appState: {}, files: {} })
  const uploaded: string[] = []
  try {
    const object = await uploadScene(boardId, 1, scene, uploaded)
    const head = newHead(binding, 1, object, scene, options.actor.uid)
    try {
      await headRef(boardId).create(head)
    } catch (error) {
      if ((error as { code?: unknown })?.code !== ALREADY_EXISTS) throw error
      const winner = readHead((await headRef(boardId).get()).data())
      if (!winner) throw error
      await Promise.allSettled(uploaded.map((path) => deleteObjectIfExists(path)))
      return { migrated: false, head: summarizeHead(winner) }
    }
    return {
      migrated: true,
      head: summarizeHead(head),
      source: 'none',
      versionsMigrated: 0,
      versionsFailed: 0,
      versionsSkippedForTime: 0,
      files: { copied: [], alreadyPresent: [], missing: [], rejected: [] },
      droppedFields: [],
    }
  } catch (error) {
    await Promise.allSettled(uploaded.map((path) => deleteObjectIfExists(path)))
    throw error
  }
}

/** Best effort: every later migrate call (each v2 open of the board) retries a failed flatten. */
async function flattenNotes(boardId: string) {
  await flattenLegacyNotes(boardId).catch((error) => console.warn('v2-migrate-notes-failed', boardId, String(error)))
}

function actorOf(request: CallableRequest): SceneActor {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in to migrate this board.')
  return {
    uid: request.auth.uid,
    email:
      request.auth.token.email_verified === true ? String(request.auth.token.email ?? '').toLowerCase() : undefined,
  }
}

/**
 * Every open of a board without a head lands here. Before answering, the board's share policy must
 * exist (the editor then starts with the live room instead of restarting its session when the
 * metadata trigger lands a second later) and Storage must be able to authorize it. Runs once the
 * caller is authorized, while the head is written.
 */
function publishAccess(boardId: string, binding: SceneBinding): Promise<unknown> {
  return binding.projectId
    ? publishBoardPolicy(binding.ownerId, binding.projectId, boardId)
    : refreshStorageAccess(boardId)
}

export const migrateBoardToV2 = onCall(
  { region: syncAccessFunctionRegion, enforceAppCheck: enforceAppCheck.value(), timeoutSeconds: 300, memory: '1GiB' },
  async (request) => {
    const data = (request.data ?? {}) as { boardId?: unknown; projectId?: unknown; create?: unknown }
    if (!isBoardId(data.boardId)) throw new HttpsError('invalid-argument', 'Invalid board identifier.')
    const boardId = data.boardId
    const projectId = data.projectId == null ? null : String(data.projectId)
    const actor = actorOf(request)
    // A board created on this device: its missing project/board metadata first (create-board.ts).
    let metadata: FirstOpenOutcome['status'] | undefined
    let prefetched: Map<string, DocumentData | undefined> | undefined
    if (data.create != null) {
      if (!isBoardId(projectId)) throw new HttpsError('invalid-argument', 'Invalid project identifier.')
      const outcome = await ensureFirstOpenMetadata(
        boardId,
        projectId,
        actor.uid,
        parseFirstOpenMetadata(data.create, { boardId, projectId }, actor.uid),
      )
      metadata = outcome.status
      // The transaction read the head, legacy head, policies and metadata: no second read.
      prefetched = outcome.docs
    }
    const result = await migrateBoard(boardId, {
      actor,
      projectId,
      prefetched,
      onAuthorized: (binding) => publishAccess(boardId, binding),
    })
    return metadata ? { ...result, metadata } : result
  },
)
