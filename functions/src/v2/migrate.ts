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
 * The legacy content path is migrate-legacy.ts.
 *
 * Speed (a first open waits for this call): the documents a board needs are read in one batch, a
 * board without legacy content gets its empty head with a plain create, and the board's access
 * (share policy, storage access) is published while the head is written. A board created on this
 * device sends its metadata (`create`, see create-board.ts), so the call also replaces the client's
 * own metadata transactions on the way to the canvas.
 */
import { getFirestore, type DocumentData, type DocumentReference, type Transaction } from 'firebase-admin/firestore'
import { HttpsError, onCall, type CallableRequest } from 'firebase-functions/v2/https'
import { verifiedEmailOf } from '../access-role.js'
import { mirrorCurrentPolicy, publishBoardPolicy } from '../project-access.js'
import { authorizeScene, type SceneActor, type SceneBinding } from '../scene-access.js'
import { ensureFirstOpenMetadata, parseFirstOpenMetadata, type FirstOpenOutcome } from './create-board.js'
import { isBoardId } from './format.js'
import {
  discardUploads,
  emptyFilesReport,
  flattenNotes,
  legacyToSceneObject,
  newHead,
  summarizeHead,
  uploadScene,
  type Authorize,
  type MigrationOptions,
  type MigrationResult,
} from './migrate-common.js'
import { migrateLegacyBoard } from './migrate-legacy.js'
import { enforceAppCheck, syncAccessFunctionRegion } from './params.js'
import { refreshStorageAccess } from './storage-access.js'
import { headRef, readHead, type AdminSceneHead } from './versions.js'

export type { HeadSummary, MigrationOptions, MigrationResult } from './migrate-common.js'

type Prefetched = Map<string, DocumentData | undefined>

/**
 * Reads served from one batched read (`getAll`, one round trip) instead of one document at a time.
 * A path outside the batch is read normally. Passed to `authorizeScene` as its transaction-like
 * reader, so its decision is unchanged.
 */
type DocumentReader = { data(path: string): Promise<DocumentData | undefined>; asTransaction(): Transaction }

function documentReader(docs: Prefetched): DocumentReader {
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
async function firstReads(boardId: string, uid: string, projectId: string | null): Promise<Prefetched> {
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

/**
 * The authorization step of every path, plus the access publication (`onAuthorized`): it starts
 * at the first authorization and runs while the head is written; `finish` awaits it.
 */
function authorization(boardId: string, options: MigrationOptions, reader: DocumentReader) {
  let publishing: Promise<unknown> | null = null
  const authorize: Authorize = async (binding) => {
    if (!options.skipAuthorization) await authorizeScene(boardId, binding, options.actor, reader.asTransaction(), false)
    if (options.onAuthorized && !publishing) {
      publishing = options.onAuthorized(binding)
      publishing.catch(() => {})
    }
  }
  const finish = async (result: MigrationResult): Promise<MigrationResult> => {
    await publishing
    return result
  }
  return { authorize, finish }
}

/** A board with a head: nothing to migrate (notes are flattened from a legacy head only). */
async function alreadyMigrated(boardId: string, head: AdminSceneHead, reader: DocumentReader, authorize: Authorize) {
  await authorize({ ownerId: head.ownerId, projectId: head.projectId ?? null })
  if (await reader.data(`boardScenes/${boardId}`)) await flattenNotes(boardId)
  return { migrated: false, head: summarizeHead(head) }
}

/** The binding of a brand-new board (no legacy head, no embedded scene anywhere), or null. */
async function emptyBoardBinding(boardId: string, options: MigrationOptions, reader: DocumentReader): Promise<SceneBinding | null> {
  const legacyHead = await reader.data(`boardScenes/${boardId}`)
  const share = await reader.data(`boardShares/${boardId}`)
  if (legacyHead || share?.scene) return null
  // Same binding as readLegacyBoard: share first, then the request.
  const ownerId: string = share?.ownerId ?? options.actor.uid
  const projectId: string | null = share?.projectId ?? options.projectId ?? null
  if (!projectId) return null
  const privateBoard = await reader.data(`users/${ownerId}/projects/${projectId}/boards/${boardId}`)
  return privateBoard?.scene ? null : { ownerId, projectId }
}

/** gRPC ALREADY_EXISTS: `create` found the document. */
const ALREADY_EXISTS = 6

/** Creates the head with a plain create. A head created first by a concurrent call is returned instead. */
async function createHeadOnce(boardId: string, head: AdminSceneHead): Promise<AdminSceneHead | null> {
  try {
    await headRef(boardId).create(head)
    return null
  } catch (error) {
    if ((error as { code?: unknown })?.code !== ALREADY_EXISTS) throw error
    const winner = readHead((await headRef(boardId).get()).data())
    if (!winner) throw error
    return winner
  }
}

/**
 * A board without legacy content (a brand-new board): an empty head bound to the board's owner and
 * project (B20), written with a plain create (no versions, no notes to flatten). A concurrent
 * migration that created the head first wins; this call's object is then removed.
 */
async function migrateEmptyBoard(
  boardId: string,
  binding: SceneBinding,
  options: MigrationOptions,
  authorize: Authorize,
): Promise<MigrationResult> {
  await authorize(binding)
  const scene = legacyToSceneObject({ elements: [], appState: {}, files: {} })
  const uploaded: string[] = []
  try {
    const head = newHead(binding, 1, await uploadScene(boardId, 1, scene, uploaded), scene, options.actor.uid)
    const winner = await createHeadOnce(boardId, head)
    if (winner) {
      await discardUploads(uploaded)
      return { migrated: false, head: summarizeHead(winner) }
    }
    return {
      migrated: true,
      head: summarizeHead(head),
      source: 'none',
      versionsMigrated: 0,
      versionsFailed: 0,
      versionsSkippedForTime: 0,
      files: emptyFilesReport(),
      droppedFields: [],
    }
  } catch (error) {
    await discardUploads(uploaded)
    throw error
  }
}

export async function migrateBoard(boardId: string, options: MigrationOptions): Promise<MigrationResult> {
  if (!isBoardId(boardId)) throw new HttpsError('invalid-argument', 'Invalid board identifier.')
  if (options.projectId != null && !isBoardId(options.projectId))
    throw new HttpsError('invalid-argument', 'Invalid project identifier.')
  const started = Date.now()
  const reader = documentReader(options.prefetched ?? (await firstReads(boardId, options.actor.uid, options.projectId ?? null)))
  const { authorize, finish } = authorization(boardId, options, reader)
  const existing = readHead(await reader.data(headRef(boardId).path))
  if (existing) return finish(await alreadyMigrated(boardId, existing, reader, authorize))
  const empty = await emptyBoardBinding(boardId, options, reader)
  if (empty) return finish(await migrateEmptyBoard(boardId, empty, options, authorize))
  return finish(await migrateLegacyBoard(boardId, options, authorize, started))
}

function actorOf(request: CallableRequest): SceneActor {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in to migrate this board.')
  return { uid: request.auth.uid, email: verifiedEmailOf(request.auth.token) }
}

/**
 * Every open of a board without a head lands here. Before answering, the board's share policy must
 * exist (the editor then starts with the live room instead of restarting its session when the
 * metadata trigger lands a second later) and Storage must be able to authorize it. Runs once the
 * caller is authorized, while the head is written.
 *
 * A board this call created (`created`) was published by the creating transaction (policy, view,
 * storage access; create-board.ts): only the RTDB mirror is left. Running publishBoardPolicy again
 * here is what raced the publishProjectBoard trigger.
 */
function publishAccess(boardId: string, binding: SceneBinding, created: boolean): Promise<unknown> {
  if (created) return mirrorCurrentPolicy('board', boardId)
  return binding.projectId
    ? publishBoardPolicy(binding.ownerId, binding.projectId, boardId)
    : refreshStorageAccess(boardId)
}

/** A board created on this device: its missing project/board metadata first (create-board.ts). */
async function writeFirstOpenMetadata(boardId: string, projectId: string | null, actor: SceneActor, create: unknown) {
  if (!isBoardId(projectId)) throw new HttpsError('invalid-argument', 'Invalid project identifier.')
  const metadata = parseFirstOpenMetadata(create, { boardId, projectId }, actor.uid)
  return ensureFirstOpenMetadata(boardId, projectId, actor.uid, metadata)
}

export const migrateBoardToV2 = onCall(
  { region: syncAccessFunctionRegion, enforceAppCheck: enforceAppCheck.value(), timeoutSeconds: 300, memory: '1GiB' },
  async (request) => {
    const data = (request.data ?? {}) as { boardId?: unknown; projectId?: unknown; create?: unknown }
    if (!isBoardId(data.boardId)) throw new HttpsError('invalid-argument', 'Invalid board identifier.')
    const boardId = data.boardId
    const projectId = data.projectId == null ? null : String(data.projectId)
    const actor = actorOf(request)
    const firstOpen: FirstOpenOutcome | undefined =
      data.create == null ? undefined : await writeFirstOpenMetadata(boardId, projectId, actor, data.create)
    const result = await migrateBoard(boardId, {
      actor,
      projectId,
      // The metadata transaction read the head, legacy head, policies and metadata: no second read.
      prefetched: firstOpen?.docs,
      onAuthorized: (binding) => publishAccess(boardId, binding, firstOpen?.status === 'created'),
    })
    return firstOpen ? { ...result, metadata: firstOpen.status } : result
  },
)
