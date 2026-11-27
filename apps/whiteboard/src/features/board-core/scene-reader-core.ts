/**
 * One-shot v2 scene reads and writes for code outside a live `BoardSession`:
 * workspace thumbnails, bulk export, the presentation page, share hydration
 * and "Make a copy". Framework-free over the `CloudBackend`
 * port so it is unit-testable with the in-memory backend.
 */
import type { BoardScene, SceneFile } from './board-session'
import type { CloudBackend } from './cloud-backend'
import { CloudSceneStore, readCurrentObject, type InitialCloudHead } from './cloud-scene-store'
import {
  SCENE_FORMAT_VERSION,
  decodeSceneObject,
  fileObjectPath,
  type SaveReason,
  type SceneElement,
  type SceneHead,
  type SceneObject,
} from './format'
import { bytesToDataUrl, classifyError, errorMessage } from './runtime'

export interface HeadScene<E extends SceneElement = SceneElement> {
  head: SceneHead
  scene: BoardScene<E>
  /** Files the object lists whose bytes could not be downloaded (left out of `scene.files`). */
  missingFileIds: string[]
}

/** Downloads image bytes for every file the object references; known bytes are reused (B85). */
export async function hydrateObjectFiles(
  backend: CloudBackend,
  boardId: string,
  object: SceneObject,
  known: Readonly<Record<string, SceneFile>> = {},
): Promise<Record<string, SceneFile>> {
  const files: Record<string, SceneFile> = {}
  await Promise.all(
    object.fileIds.map(async (id) => {
      const meta = object.files[id]
      if (known[id]?.dataURL) {
        files[id] = known[id]
        return
      }
      try {
        const bytes = await backend.getObject(fileObjectPath(boardId, id))
        const mimeType = meta?.mimeType ?? 'application/octet-stream'
        files[id] = { id, mimeType, dataURL: bytesToDataUrl(bytes, mimeType), created: meta?.created ?? 0 }
      } catch (error) {
        // A missing image never blocks the scene; Excalidraw shows a placeholder.
        console.warn(`[board-core] image ${id} could not be loaded`, errorMessage(error))
      }
    }),
  )
  return files
}

/** Reads the head and its object (with image bytes). Null when the board has no v2 head. */
export async function readHeadScene<E extends SceneElement = SceneElement>(
  backend: CloudBackend,
  boardId: string,
  options: { source?: 'server' | 'default'; knownFiles?: Readonly<Record<string, SceneFile>>; head?: SceneHead } = {},
): Promise<HeadScene<E> | null> {
  const current = options.head ?? (await backend.readHead(boardId, options.source ?? 'server'))
  if (!current) return null
  // A head read just before a newer save may point at an object the checkpoint trigger has
  // already deleted; readCurrentObject moves on to the current head.
  const { head, object } = await readCurrentObject<E>(backend, boardId, current)
  const files = await hydrateObjectFiles(backend, boardId, object, options.knownFiles)
  return {
    head,
    scene: { elements: object.elements, appState: object.appState, files },
    missingFileIds: object.fileIds.filter((id) => !files[id]),
  }
}

/**
 * Images a live element shows whose bytes are still unavailable: listed in `missingFileIds` (the
 * cloud read failed) and not supplied by `scene.files` (e.g. retained local bytes). Bulk export
 * fails on these instead of writing a board without its images (B80).
 */
export function unavailableImageIds(scene: BoardScene, missingFileIds: readonly string[]): string[] {
  if (!missingFileIds.length) return []
  const shown = new Set(scene.elements.filter((element) => !element.isDeleted && element.fileId).map((e) => e.fileId))
  return missingFileIds.filter((id) => shown.has(id) && !scene.files[id]?.dataURL)
}

export class SceneCommitError extends Error {
  constructor(
    message: string,
    readonly kind: 'denied' | 'invalid' | 'failed',
  ) {
    super(message)
    this.name = 'SceneCommitError'
  }
}

/**
 * Saves a whole scene through the normal v2 write path (files, object, CAS,
 * conflict merge by LWW). Used for "Make a copy". The first head binds
 * `ownerId`/`projectId` (B20). Rejects on denial instead of retrying forever.
 */
export async function commitWholeScene<E extends SceneElement = SceneElement>(
  backend: CloudBackend,
  boardId: string,
  scene: BoardScene<E>,
  options: {
    ownerId: string | null
    projectId: string | null
    reason?: SaveReason
    timeoutMs?: number
    /** The current head (and its object, if known), e.g. as the migration call just wrote it. */
    initial?: InitialCloudHead<E> | null
  },
): Promise<SceneHead | null> {
  const store = new CloudSceneStore<E>({
    boardId,
    backend,
    ownerId: options.ownerId,
    projectId: options.projectId,
    debounceMs: 0,
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  let unsubscribe = () => {}
  try {
    await store.load(options.initial)
    const saved = store.enqueue(scene, { reason: options.reason ?? 'edit', immediate: true })
    const failure = new Promise<never>((_, reject) => {
      const check = () => {
        const state = store.state$.get()
        if (state.phase === 'blocked') reject(new SceneCommitError(state.error ?? 'Access denied', 'denied'))
        else if (state.phase === 'conflict') reject(new SceneCommitError(state.error ?? 'Invalid scene', 'invalid'))
      }
      unsubscribe = store.state$.subscribe(check)
      check()
      timer = setTimeout(
        () => reject(new SceneCommitError(store.state$.get().error ?? 'Timed out saving the scene', 'failed')),
        options.timeoutMs ?? 60_000,
      )
    })
    await Promise.race([saved, failure])
    return store.currentHead
  } catch (error) {
    if (error instanceof SceneCommitError) throw error
    const kind = classifyError(error)
    throw new SceneCommitError(
      errorMessage(error),
      kind === 'denied' ? 'denied' : kind === 'invalid' ? 'invalid' : 'failed',
    )
  } finally {
    if (timer) clearTimeout(timer)
    unsubscribe()
    store.dispose()
  }
}

/** The `migrateBoardToV2` reply (functions/src/v2/migrate.ts `MigrationResult`), as far as the client uses it. */
export interface MigrationReply {
  migrated?: boolean
  source?: 'chunked' | 'embedded' | 'none'
  head?: {
    ownerId?: unknown
    projectId?: unknown
    revision?: unknown
    objectPath?: unknown
    sha256?: unknown
    sizeBytes?: unknown
    elementCount?: unknown
    updatedAtMs?: unknown
  }
}

/**
 * The head a migration produced, for a first load without a re-read; with an empty object when the
 * server wrote an empty scene (a board without legacy content), so nothing is downloaded either.
 */
export function initialFromMigration<E extends SceneElement = SceneElement>(
  head: SceneHead | null | undefined,
  empty: boolean | undefined,
): InitialCloudHead<E> | null {
  if (!head) return null
  if (!empty) return { head }
  return { head, object: { formatVersion: SCENE_FORMAT_VERSION, elements: [], appState: {}, files: {}, fileIds: [] } }
}

/**
 * The head this caller's migration call wrote, rebuilt from the reply (no re-read). Only a head
 * the call itself created is rebuilt: its reason, author and label are then known. A head another
 * migration won (`migrated: false`) or a malformed reply is re-read from the server instead.
 */
export function migratedHeadFromReply(
  reply: MigrationReply | null | undefined,
  uid: string | null,
): { head: SceneHead; empty: boolean } | null {
  const head = reply?.head
  if (!reply?.migrated || !head || !uid) return null
  const { ownerId, projectId, revision, objectPath, sha256, sizeBytes, elementCount, updatedAtMs } = head
  if (
    typeof ownerId !== 'string' ||
    !(projectId === null || typeof projectId === 'string') ||
    !Number.isInteger(revision) ||
    typeof objectPath !== 'string' ||
    typeof sha256 !== 'string' ||
    typeof sizeBytes !== 'number' ||
    !Number.isInteger(elementCount) ||
    typeof updatedAtMs !== 'number'
  )
    return null
  return {
    head: {
      formatVersion: SCENE_FORMAT_VERSION,
      ownerId,
      projectId,
      revision: revision as number,
      objectPath,
      sha256,
      sizeBytes,
      elementCount: elementCount as number,
      updatedAt: updatedAtMs,
      updatedBy: uid,
      reason: 'migrate',
      label: null,
    },
    // No legacy scene at all: the server wrote an empty scene object (no elements, appState or files).
    empty: reply.source === 'none' && elementCount === 0,
  }
}
