/**
 * Firebase wiring of the scene reads and writes used outside a live editor
 * session, and the lazy migration on open (`ensureV2Head`): a board without a
 * head (never migrated, or brand new) is migrated server-side by any user
 * with read access.
 */
import { getFirebaseAuth } from '../../lib/firebase'
import { ensureAuthenticatedUser } from '../collaboration/anonymous-user'
import { projectCall } from '../sharing/project-service'
import type { BoardScene, SceneFile } from '../board-core/board-session'
import type { SceneHead } from '../board-core/format'
import { defaultBoardCoreServices, type BoardCoreServices } from '../board-core/services'
import {
  commitWholeScene,
  migratedHeadFromReply,
  readHeadScene,
  watchHeadScene,
  type HeadScene,
  type MigrationReply,
} from '../board-core/scene-reader-core'
import type { SceneDeltaRecord } from '../board-core/cloud-backend'
import { classifyError } from '../board-core/runtime'
import { readCurrentObject, type InitialCloudHead } from '../board-core/cloud-scene-store'

let cachedServices: BoardCoreServices | null | undefined
export function boardCoreServices(): BoardCoreServices | null {
  if (cachedServices === undefined) cachedServices = defaultBoardCoreServices()
  return cachedServices
}

async function readyIdentity(allowAnonymous = true): Promise<void> {
  const auth = getFirebaseAuth()
  if (!auth) return
  await auth.authStateReady()
  if (!auth.currentUser && allowAnonymous) await ensureAuthenticatedUser(auth)
}

export async function readV2Head(boardId: string): Promise<SceneHead | null> {
  const services = boardCoreServices()
  if (!services) return null
  await readyIdentity()
  try {
    return await services.cloud.readHead(boardId, 'server')
  } catch (error) {
    if (classifyError(error) === 'not-found') return null
    throw error
  }
}

/**
 * Downloads the scene object of a head just read (no image bytes; the session hydrates them).
 * Moves on to the current head when the checkpoint trigger already deleted that object.
 * Undefined when it cannot be read: the session's load then downloads it itself.
 */
export async function readV2Object(boardId: string, head: SceneHead): Promise<InitialCloudHead | undefined> {
  const services = boardCoreServices()
  if (!services) return undefined
  try {
    return await readCurrentObject(services.cloud, boardId, head)
  } catch {
    return undefined
  }
}

/**
 * The board's pending deltas (delta saves), read in parallel with the head on open; the session
 * merges them before it shows the board. Undefined when they cannot be read (a board without a
 * head yet is denied): the session's load then reads them itself.
 */
export async function readV2Deltas(boardId: string): Promise<SceneDeltaRecord[] | undefined> {
  const services = boardCoreServices()
  if (!services) return undefined
  try {
    await readyIdentity()
    return await services.cloud.listDeltas(boardId)
  } catch {
    return undefined
  }
}

/** Live changes of the scene `loadV2Scene` reads (a new head or delta); see `watchHeadScene`. */
export function watchV2Scene(boardId: string, onChange: () => void, onError: (error: unknown) => void): () => void {
  const services = boardCoreServices()
  return services ? watchHeadScene(services.cloud, boardId, onChange, onError) : () => {}
}

/** Reads the v2 head scene (base and pending deltas) with image bytes; null when the board has no v2 head. */
export async function loadV2Scene(
  boardId: string,
  knownFiles: Readonly<Record<string, SceneFile>> = {},
): Promise<HeadScene | null> {
  const services = boardCoreServices()
  if (!services) return null
  await readyIdentity()
  return readHeadScene(services.cloud, boardId, { knownFiles })
}

export type MigrationOutcome =
  | { status: 'present'; head: SceneHead }
  /** `empty`: the server wrote this head for a board without legacy content, so its scene is known to be empty. */
  | { status: 'migrated'; head: SceneHead | null; empty?: boolean }
  /** Offline, no metadata yet, or the caller may not read the board. */
  | { status: 'skipped'; reason: string }

/** Metadata of a board created on this device, written by the call when missing (see first-open.ts). */
export interface MigrationCreate {
  project: Record<string, unknown>
  board: Record<string, unknown>
}

const migrations = new Map<string, Promise<MigrationOutcome>>()

/**
 * Editor open (ADR §3): when `sceneHeads/{id}` is missing, ask the server to
 * migrate the board. For a board with metadata but no legacy content the
 * server writes an empty head bound to the real owner and project (B20), so
 * the first client save is a normal CAS update. Single-flight per board.
 *
 * `knownMissing`: the caller has just read the head from the server and found none, so the
 * read is not repeated (the callable is idempotent and answers with the existing head anyway).
 * `create`: the board was created on this device and its metadata may not be in the cloud yet; the
 * call writes what is missing first (a server without that support ignores it and answers
 * "skipped" while the metadata is missing).
 */
export function ensureV2Head(
  boardId: string,
  projectId?: string | null,
  options: { knownMissing?: boolean; create?: MigrationCreate } = {},
): Promise<MigrationOutcome> {
  const active = migrations.get(boardId)
  if (active) return active
  const run = (async (): Promise<MigrationOutcome> => {
    const existing = options.knownMissing ? null : await readV2Head(boardId)
    if (existing) return { status: 'present', head: existing }
    if (!navigator.onLine) return { status: 'skipped', reason: 'offline' }
    let reply: MigrationReply | null
    try {
      reply = await projectCall<MigrationReply>('migrateBoardToV2', {
        boardId,
        ...(projectId ? { projectId } : {}),
        ...(options.create && projectId ? { create: options.create } : {}),
      })
    } catch (error) {
      const code = String((error as { code?: string })?.code ?? '')
      if (/permission-denied|failed-precondition|not-found|unauthenticated/.test(code))
        return { status: 'skipped', reason: code }
      throw error
    }
    const written = migratedHeadFromReply(reply, getFirebaseAuth()?.currentUser?.uid ?? null)
    if (written) return { status: 'migrated', head: written.head, empty: written.empty }
    return { status: 'migrated', head: await readV2Head(boardId) }
  })().finally(() => {
    if (migrations.get(boardId) === run) migrations.delete(boardId)
  })
  migrations.set(boardId, run)
  return run
}

/** Saves a whole scene as one LWW edit (Make a copy). */
export async function commitV2Scene(
  boardId: string,
  scene: BoardScene,
  binding: { ownerId: string | null; projectId: string | null },
  initial?: InitialCloudHead | null,
): Promise<SceneHead | null> {
  const services = boardCoreServices()
  if (!services) throw new Error('Cloud storage is not configured.')
  await readyIdentity(false)
  return commitWholeScene(services.cloud, boardId, scene, { ...binding, initial })
}
