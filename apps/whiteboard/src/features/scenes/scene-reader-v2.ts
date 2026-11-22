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
import { commitWholeScene, readHeadScene, type HeadScene } from '../board-core/scene-reader-core'
import { classifyError } from '../board-core/runtime'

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

/** Reads the v2 head scene with image bytes; null when the board has no v2 head. */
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
  | { status: 'migrated'; head: SceneHead | null }
  /** Offline, no metadata yet, or the caller may not read the board. */
  | { status: 'skipped'; reason: string }

const migrations = new Map<string, Promise<MigrationOutcome>>()

/**
 * Editor open (ADR §3): when `sceneHeads/{id}` is missing, ask the server to
 * migrate the board. For a board with metadata but no legacy content the
 * server writes an empty head bound to the real owner and project (B20), so
 * the first client save is a normal CAS update. Single-flight per board.
 */
export function ensureV2Head(boardId: string, projectId?: string | null): Promise<MigrationOutcome> {
  const active = migrations.get(boardId)
  if (active) return active
  const run = (async (): Promise<MigrationOutcome> => {
    const existing = await readV2Head(boardId)
    if (existing) return { status: 'present', head: existing }
    if (!navigator.onLine) return { status: 'skipped', reason: 'offline' }
    try {
      await projectCall('migrateBoardToV2', { boardId, ...(projectId ? { projectId } : {}) })
    } catch (error) {
      const code = String((error as { code?: string })?.code ?? '')
      if (/permission-denied|failed-precondition|not-found|unauthenticated/.test(code))
        return { status: 'skipped', reason: code }
      throw error
    }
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
): Promise<SceneHead | null> {
  const services = boardCoreServices()
  if (!services) throw new Error('Cloud storage is not configured.')
  await readyIdentity(false)
  return commitWholeScene(services.cloud, boardId, scene, binding)
}
