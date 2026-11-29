/**
 * The cloud reads of a board's first open, around the access decision (board-access.ts): the head
 * and its scene object are read in parallel with the access reads, and the lazy migration makes
 * sure the board has a head before the session loads (`prepareV2Scene`).
 *
 * A board created on this device (first-open.ts) does not wait for its head: the editor opens this
 * device's copy at once and the head is created in the background (`CreatingBoard`; the session
 * queues saves until it exists, board-core/session-creation.ts).
 */
import { preconnectFirebaseRtdb } from '../../../../lib/firebase'
import { firestoreValue, workspaceApi } from '../../../workspace/workspace-api'
import {
  ensureV2Head,
  readV2Deltas,
  readV2Head,
  readV2Object,
  type MigrationCreate,
  type MigrationOutcome,
} from '../../../scenes/scene-reader-v2'
import type { SceneDeltaRecord } from '../../../board-core/cloud-backend'
import type { InitialCloudHead } from '../../../board-core/cloud-scene-store'
import type { SceneHead } from '../../../board-core/format'
import { initialFromMigration } from '../../../board-core/scene-reader-core'
import {
  resolveV2BoardAccess,
  type AllowedV2Access,
  type AuthUser,
  type LocalBoard,
  type PrefetchedHead,
  type V2Access,
} from './board-access'
import { creatingBoard, type CreatingBoard } from './board-creation'
import { firstOpenCreate, hasLocalScene } from './first-open'
import { openMark } from './open-marks'
import { prefetchRoomElements } from './room-prefetch'

export interface V2OpenPrefetch {
  /** The head read from the server while access was resolved (never rejects). */
  head: Promise<PrefetchedHead> | null
  /** The head's scene object, downloading since the head arrived; undefined if it could not be read. */
  object: Promise<InitialCloudHead | undefined> | null
  /** The board's pending deltas, read in parallel with the head; undefined if they could not be read. */
  deltas?: Promise<SceneDeltaRecord[] | undefined> | null
  /**
   * A board created on this device (never synced): the first-open call that writes its metadata
   * and empty head, started together with the access reads. Resolves null when it failed.
   */
  created?: Promise<MigrationOutcome | null> | null
  /**
   * That board's metadata as the call sends it, when the board is genuinely new on this device (no
   * local v1 scene): the editor then opens without waiting for the call (`CreatingBoard`).
   */
  createdFresh?: MigrationCreate | null
}

interface OpenReads {
  head: Promise<PrefetchedHead>
  object: Promise<InitialCloudHead | undefined>
  deltas: Promise<SceneDeltaRecord[] | undefined> | null
  created: Promise<MigrationOutcome | null> | null
  createdFresh: MigrationCreate | null
}

/**
 * First open of a board: access, plus the head read from the server in parallel with the access
 * reads, and the head's scene object downloading as soon as the head arrives. Both reads are
 * started only once the board is known to be a cloud board (guest boards never touch the
 * network, B47/B70), and the rules decide whether they succeed. Nothing is shown from them until
 * access was granted: the editor hands them to the session only for an allowed board.
 *
 * Also started then: the live room's first read (room-prefetch.ts) and, for a board created on
 * this device, the first-open call with its metadata (first-open.ts). The server authorizes that
 * call itself; it is what `prepareV2Scene` would otherwise run after the metadata sync.
 */
export async function openV2Board(
  boardId: string,
  authUser: AuthUser,
): Promise<{ access: V2Access; prefetch: V2OpenPrefetch }> {
  openMark('access-start')
  const started: { reads: OpenReads | null } = { reads: null }
  const access = await resolveV2BoardAccess(boardId, authUser, {
    ownerSkipsParent: true,
    prefetchHead: (context) => {
      started.reads = startOpenReads(boardId, context)
      return started.reads.head
    },
    createdHere: () => Boolean(started.reads?.createdFresh),
  })
  openMark('access-done')
  const reads = started.reads
  return {
    access,
    prefetch: {
      head: reads?.head ?? null,
      object: reads?.object ?? null,
      deltas: reads?.deltas ?? null,
      created: reads?.created ?? null,
      createdFresh: reads?.createdFresh ?? null,
    },
  }
}

/**
 * The editor's open sequence. A refresh (live re-resolution) only re-reads access. A first open
 * also reads the head and object (`openV2Board`) and runs the lazy migration (`prepareV2Scene`),
 * whose head goes to `onInitialHead` for the session's first load; after a migration the access is
 * read again. Stops early (returning the access read so far) once `isActive` turns false.
 *
 * A board created on this device (`backgroundCreation`) skips the wait: its creation goes to
 * `onCreation` and the access returns at once; the editor re-reads the access once the head exists.
 */
export async function openForEditor(
  boardId: string,
  authUser: AuthUser,
  options: {
    refresh: boolean
    isActive: () => boolean
    onInitialHead: (initial: PreparedV2Scene['initial']) => void
    /** A board created on this device opens before its head exists; the session takes this creation. */
    onCreation?: (creation: CreatingBoard) => void
  },
): Promise<V2Access> {
  if (options.refresh) return resolveV2BoardAccess(boardId, authUser)
  const { access, prefetch } = await openV2Board(boardId, authUser)
  if (!options.isActive() || access.kind !== 'allowed') return access
  const creation = options.onCreation ? backgroundCreation(boardId, access, prefetch) : null
  if (creation) {
    options.onCreation!(creation)
    openMark('prepared')
    return access
  }
  const { migrated, initial } = await prepareV2Scene(boardId, access, prefetch)
  if (!options.isActive()) return access
  options.onInitialHead(initial)
  openMark('prepared')
  if (!migrated) return access
  // The call also mirrored the access to the Realtime Database: the room read can start now (a
  // listener started before the call was denied).
  prefetchRoomElements(boardId)
  // The first-open migration also creates a new board's share policy (migrateBoardToV2). Pick it
  // up now, so the session starts with the live room instead of being rebuilt when the policy
  // listener fires a moment later (which reloaded the editor right after open).
  return access.mode === 'cloud' && !access.isShared ? resolveV2BoardAccess(boardId, authUser) : access
}

function startOpenReads(boardId: string, { uid, local }: { uid: string; local: LocalBoard | null }): OpenReads {
  preconnectFirebaseRtdb()
  prefetchRoomElements(boardId)
  const create = local ? firstOpenCreate(local, uid, firestoreValue) : null
  const created = create && local ? startFirstOpenCreate(boardId, local, create) : null
  const head = readV2Head(boardId).then(
    (value) => {
      openMark('head')
      return value
    },
    () => undefined,
  )
  const object = head.then((value) => (value ? readObject(boardId, value) : undefined))
  // Delta saves: the scene is the head's object plus the pending deltas, read alongside the head.
  // Not for a board being created here: it has no head (the rules would deny the read) and no deltas.
  const deltas = created ? null : readV2Deltas(boardId)
  const createdFresh = created && local && !hasLocalScene(local.document) ? create : null
  return { head, object, deltas, created, createdFresh }
}

async function readObject(boardId: string, head: SceneHead): Promise<InitialCloudHead | undefined> {
  const object = await readV2Object(boardId, head)
  openMark('object')
  return object
}

function startFirstOpenCreate(
  boardId: string,
  local: LocalBoard,
  create: MigrationCreate,
): Promise<MigrationOutcome | null> {
  return ensureV2Head(boardId, local.document.projectId, { knownMissing: true, create }).catch((error) => {
    console.warn('[board-core] first-open call failed; using the metadata sync', error)
    return null
  })
}

/**
 * The fast open of a board created on this device: only its owner, only a cloud board that is not
 * shared yet and not in a deleted project, and only when the opener knows the board is new here
 * (`firstOpenCreate` matched and the board has no local v1 scene). Everything else, legacy boards
 * that need a migration included, keeps waiting for `prepareV2Scene`.
 */
function backgroundCreation(boardId: string, access: AllowedV2Access, prefetch: V2OpenPrefetch): CreatingBoard | null {
  if (access.mode !== 'cloud' || access.role !== 'owner' || access.isShared || access.projectDeleted) return null
  const create = prefetch.createdFresh
  if (!prefetch.created || !create) return null
  return creatingBoard(prefetch.created, {
    create: () => ensureV2Head(boardId, access.projectId, { create }),
    migrate: () => migrateOnOpen(boardId, access, false),
  })
}

export interface PreparedV2Scene {
  /** The migration call ran (it also publishes a new board's share policy: re-resolve access). */
  migrated: boolean
  /**
   * The current head as just read or written, for the session's first load (no re-read), with its
   * object when it was prefetched (still downloading: a promise) or is known (a new empty board).
   */
  initial: InitialCloudHead | Promise<InitialCloudHead | null> | null
}

/**
 * Lazy migration on open (ADR §3): make sure the board has a head before the session loads. A new
 * private board's metadata is flushed first (rules bind the head to it), then the server migrates
 * the legacy scene or writes an empty head. Any reader may migrate (the server only converts what
 * exists); if that fails for a viewer, the board fails to load. Owners and editors open without a
 * head and retry on their next open.
 *
 * `prefetch`: the head (and its object) read while access was resolved (`openV2Board`), if any.
 */
export async function prepareV2Scene(
  boardId: string,
  access: AllowedV2Access,
  prefetch?: V2OpenPrefetch,
): Promise<PreparedV2Scene> {
  if (access.mode !== 'cloud' || access.projectDeleted || !navigator.onLine) return { migrated: false, initial: null }
  if (access.role === 'owner' && prefetch?.created) {
    // A board created on this device: the call started with the access reads wrote its metadata
    // and empty head (it is awaited before the head read is used: the head that read may have seen
    // is the one this call wrote). A failure, or a server without `create` support (it answers
    // "skipped" while the metadata is missing), falls back to the metadata sync and the call below.
    const outcome = await prefetch.created
    if (outcome && outcome.status !== 'skipped') return preparedFrom(outcome)
  }
  const prefetched = prefetch?.head ? await prefetch.head : undefined
  if (prefetched) return { migrated: false, initial: initialWithObject(prefetched, prefetch?.object, prefetch?.deltas) }
  const current = prefetched === undefined ? await readV2Head(boardId).catch(() => undefined) : prefetched
  if (current) return { migrated: false, initial: { head: current } }
  // `undefined`: the read failed, so the migration call reads the head again first.
  return preparedFrom(await migrateOnOpen(boardId, access, current === null))
}

/**
 * The prefetched head with its object still downloading and its deltas still being read; a failed
 * prefetch of either leaves that read to the session's load.
 */
function initialWithObject(
  head: SceneHead,
  object: Promise<InitialCloudHead | undefined> | null | undefined,
  deltas: Promise<SceneDeltaRecord[] | undefined> | null | undefined,
): PreparedV2Scene['initial'] {
  if (!object && !deltas) return { head }
  return Promise.all([object, deltas]).then(([loaded, records]) => ({
    ...(loaded ?? { head }),
    ...(records ? { deltas: records } : {}),
  }))
}

function preparedFrom(outcome: MigrationOutcome): PreparedV2Scene {
  openMark('migrated')
  if (outcome.status === 'skipped') return { migrated: false, initial: null }
  // The server wrote an empty scene for a board without legacy content: nothing to download.
  const migrated = outcome.status === 'migrated'
  return { migrated, initial: initialFromMigration(outcome.head, migrated && outcome.empty) }
}

export async function migrateOnOpen(
  boardId: string,
  access: AllowedV2Access,
  knownMissing: boolean,
): Promise<MigrationOutcome> {
  if (access.role !== 'owner' && access.role !== 'editor') {
    const outcome = await ensureV2Head(boardId, access.projectId, { knownMissing })
    if (outcome.status === 'skipped' || !outcome.head)
      throw new Error(`Board could not be migrated (${outcome.status}).`)
    return outcome
  }
  if (access.role === 'owner' && !access.isShared) {
    openMark('metadata-start')
    await workspaceApi.ensureBoardInCloud(boardId)
    openMark('metadata-done')
  }
  // ensureV2Head resolves "skipped" for the legitimate no-head cases (offline, metadata not in the
  // cloud yet, no access). A thrown error is a failed migration: opening the board anyway would
  // show it empty (and "synced") while its content is still only in the legacy store, so retry
  // once and otherwise let the editor show "Could not load board".
  return ensureV2Head(boardId, access.projectId, { knownMissing }).catch(async (error) => {
    console.warn('[board-core] lazy migration failed; retrying once', error)
    await new Promise((resolve) => setTimeout(resolve, 1500))
    return ensureV2Head(boardId, access.projectId)
  })
}
