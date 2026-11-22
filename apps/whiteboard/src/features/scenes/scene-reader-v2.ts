/**
 * Firebase wiring of the v2 scene reads/writes used outside a live editor
 * session, plus the switch that makes the legacy `sceneService` v2-aware when
 * `VITE_BOARD_CORE=v2` (so modules outside this ownership, such as
 * `sharing-service`, read v2 heads without changes).
 *
 * Read policy:
 * - a board with a v2 head is read from the head (Storage object + image bytes);
 * - a board without a v2 head but with a legacy `boardScenes` head is read
 *   through the legacy reader (read-only; readers never migrate);
 * - migration (`ensureV2Head`) runs on open: owners/editors always, viewers for boards with legacy content.
 */
import type { BoardScene as StorageBoardScene } from '@agentic-whiteboard/storage'
import { doc, getDocFromServer, onSnapshot } from 'firebase/firestore'
import { getFirebaseAuth, getFirestoreDb } from '../../lib/firebase'
import { ensureAuthenticatedUser } from '../collaboration/anonymous-user'
import { projectCall } from '../sharing/project-service'
import type { BoardScene, SceneFile } from '../board-core/board-session'
import { sceneHeadPath, type SceneHead } from '../board-core/format'
import { defaultBoardCoreServices, type BoardCoreServices } from '../board-core/services'
import { commitWholeScene, legacyIdentity, readHeadScene, type HeadScene } from '../board-core/scene-reader-core'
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

/** A legacy chunked head exists (the board still needs migration). */
export async function legacySceneExists(boardId: string): Promise<boolean> {
  const db = getFirestoreDb()
  if (!db) return false
  try {
    return (await getDocFromServer(doc(db, 'boardScenes', boardId))).exists()
  } catch {
    return false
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
  /** No metadata yet (brand-new board) or the caller may not migrate (viewer). */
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

/** Saves a whole scene as one LWW edit (Make a copy, compatibility commits). */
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

// ---- v1 compatibility (the legacy `sceneService` surface) ----

type LegacyLoaded = {
  scene: StorageBoardScene
  revisionId: string
  generation: number
  chunks: never[]
}

function toStorageScene(scene: BoardScene): StorageBoardScene {
  return {
    elements: scene.elements as unknown as StorageBoardScene['elements'],
    appState: { ...scene.appState } as StorageBoardScene['appState'],
    files: scene.files as StorageBoardScene['files'],
  }
}

function toLegacyLoaded(result: HeadScene): LegacyLoaded {
  const identity = legacyIdentity(result.head)!
  return { scene: toStorageScene(result.scene), ...identity, chunks: [] }
}

function toLegacyHead(head: SceneHead | null) {
  const identity = legacyIdentity(head)
  if (!identity) return undefined
  return {
    headRevisionId: identity.revisionId,
    generation: identity.generation,
    sceneFormatVersion: 2,
  }
}

interface LegacySceneService {
  load(boardId: string): Promise<unknown>
  loadFresh(boardId: string): Promise<unknown>
  loadUnshared(boardId: string, options?: { forceFresh?: boolean }): Promise<unknown>
  subscribeHead(boardId: string, onChange: (head?: any) => void, onError?: (error: unknown) => void): () => void
  ensure(boardId: string, projectId?: string): Promise<unknown>
  commit(boardId: string, source: StorageBoardScene, options?: Record<string, unknown>): Promise<unknown>
}

/**
 * Makes the legacy service read v2 heads (falling back to the legacy reader
 * for boards that were not migrated yet), never bootstrap legacy heads, and
 * write through the v2 path. Applied once at module load in v2 mode.
 */
export function installV2SceneService(service: LegacySceneService): void {
  const legacy = {
    load: service.load.bind(service),
    loadUnshared: service.loadUnshared.bind(service),
    subscribeHead: service.subscribeHead.bind(service),
  }
  const read = async (boardId: string, legacyRead: () => Promise<unknown>) => {
    const v2 = await loadV2Scene(boardId)
    if (v2) return toLegacyLoaded(v2)
    return (await legacySceneExists(boardId)) ? legacyRead() : null
  }
  service.load = (boardId) => read(boardId, () => legacy.load(boardId))
  service.loadFresh = (boardId) => read(boardId, () => legacy.load(boardId))
  service.loadUnshared = (boardId, options) => read(boardId, () => legacy.loadUnshared(boardId, options))
  service.ensure = async () => ({ headRevisionId: '', generation: 1, sceneFormatVersion: 2 })
  service.subscribeHead = (boardId, onChange, onError) => {
    const db = getFirestoreDb()
    if (!db) return () => {}
    return onSnapshot(
      doc(db, sceneHeadPath(boardId)),
      (snapshot) => onChange(toLegacyHead(snapshot.exists() ? (snapshot.data() as SceneHead) : null)),
      (error) => onError?.(error),
    )
  }
  service.commit = async (boardId, source) => {
    const head = await readV2Head(boardId)
    const uid = getFirebaseAuth()?.currentUser?.uid ?? null
    const committed = await commitV2Scene(
      boardId,
      { elements: source.elements as never, appState: source.appState as never, files: (source.files ?? {}) as never },
      { ownerId: head?.ownerId ?? uid, projectId: head?.projectId ?? null },
    )
    const loaded = await loadV2Scene(boardId)
    return loaded ? toLegacyLoaded(loaded) : { scene: source, ...legacyIdentity(committed), chunks: [] }
  }
}
