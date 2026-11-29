/**
 * Version history (ADR 008 §2.2).
 *
 * Cloud: versions are created server-side from head writes; the client only
 * lists (`revision desc`, paginated), previews (downloads the object) and
 * restores. Local-only boards use capped local checkpoints.
 *
 * - Listing and previewing never write (B26).
 * - Offline listing of a cloud board rejects with `HistoryOfflineError` instead
 *   of crashing the board (B27); the editor shows a message.
 * - Restore is a normal edit: `replaceSceneTransform` bumps every restored
 *   element above the current version and tombstones absent ones, then the
 *   scene is saved with reason `restore`. The caller applies `result.scene`
 *   with `captureUpdate: NEVER` and clears undo (`result.clearUndo`).
 * - Viewers can preview but never restore or checkpoint (B28).
 */
import type { BoardHistory, BoardRole, BoardScene, HistoryPage, RestoreResult, SceneFile } from './board-session'
import type { CloudBackend } from './cloud-backend'
import { fileObjectPath, timestampToMillis, type SaveReason, type SceneElement, type SceneObject } from './format'
import type { LocalSceneStore } from './local-scene-store'
import { mergeElements, replaceSceneTransform } from './merge'
import { decodeSceneObjectOffThread } from './scene-decode'
import { bytesToDataUrl, systemClock, type Clock, type Connectivity } from './runtime'

export class HistoryOfflineError extends Error {
  readonly code = 'history/offline'
  constructor() {
    super('Version history needs a connection for cloud boards')
    this.name = 'HistoryOfflineError'
  }
}

export class HistoryPermissionError extends Error {
  readonly code = 'history/permission-denied'
  constructor() {
    super('Viewers cannot restore or create versions')
    this.name = 'HistoryPermissionError'
  }
}

export interface HistorySaveOptions {
  reason: SaveReason
  label?: string | null
  force?: boolean
}

/** What the history client needs from the session. */
export interface HistoryHost<E extends SceneElement> {
  getRole(): BoardRole
  /** The scene as the editor shows it (merged with the persisted base). */
  getCurrentScene(): BoardScene<E>
  /** Applies `scene` locally and saves it; resolves when durable. */
  save(scene: BoardScene<E>, options: HistorySaveOptions): Promise<void>
}

function assertCanWrite(host: HistoryHost<SceneElement>): void {
  if (host.getRole() === 'viewer') throw new HistoryPermissionError()
}

function restoreScene<E extends SceneElement>(
  current: BoardScene<E>,
  version: BoardScene<E>,
  now: number,
): BoardScene<E> {
  return {
    elements: replaceSceneTransform(current.elements, version.elements, { now }),
    appState: { ...version.appState },
    // Keep current files too: undo of later edits is cleared, but the files map is cheap.
    files: { ...current.files, ...version.files },
  }
}

function runRestore<E extends SceneElement>(
  host: HistoryHost<E>,
  version: BoardScene<E>,
  clock: Clock,
): Promise<RestoreResult<E>> {
  try {
    assertCanWrite(host)
    const scene = restoreScene(host.getCurrentScene(), version, clock.now())
    const saved = host.save(scene, { reason: 'restore' })
    saved.catch(() => {}) // surfaced through status$; callers may await `saved`
    return Promise.resolve({ scene, clearUndo: true, saved })
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)))
  }
}

export interface CloudHistoryOptions<E extends SceneElement> {
  boardId: string
  backend: CloudBackend
  host: HistoryHost<E>
  /** Persisted base elements (so restore also tombstones head elements the editor has not rendered yet). */
  baseElements: () => readonly E[]
  knownFiles: () => Readonly<Record<string, SceneFile>>
  connectivity?: Connectivity
  clock?: Clock
}

export function createCloudHistory<E extends SceneElement>(options: CloudHistoryOptions<E>): BoardHistory<E> {
  const clock = options.clock ?? systemClock
  const requireOnline = () => {
    if (options.connectivity && !options.connectivity.online()) throw new HistoryOfflineError()
  }

  const loadObject = async (versionId: string): Promise<BoardScene<E>> => {
    requireOnline()
    const revision = Number(versionId)
    const version = await options.backend.readVersion(options.boardId, revision)
    if (!version) throw new Error(`Version ${versionId} not found`)
    const object = (await decodeSceneObjectOffThread(
      await options.backend.getObject(version.objectPath, version.sha256),
    )) as SceneObject<E>
    const known = options.knownFiles()
    const files: Record<string, SceneFile> = {}
    await Promise.all(
      object.fileIds.map(async (id) => {
        if (known[id]?.dataURL) {
          files[id] = known[id]
          return
        }
        const meta = object.files[id]
        try {
          const bytes = await options.backend.getObject(fileObjectPath(options.boardId, id))
          const mimeType = meta?.mimeType ?? 'application/octet-stream'
          files[id] = { id, mimeType, dataURL: bytesToDataUrl(bytes, mimeType), created: meta?.created ?? 0 }
        } catch (error) {
          console.warn(`[board-core] history image ${id} missing`, error)
        }
      }),
    )
    return { elements: object.elements, appState: object.appState, files }
  }

  return {
    async list({ cursor = null, limit = 20 } = {}): Promise<HistoryPage> {
      requireOnline()
      const versions = await options.backend.listVersions(options.boardId, {
        limit,
        beforeRevision: cursor == null ? null : Number(cursor),
      })
      return {
        items: versions.map((version) => ({
          id: String(version.revision),
          revision: version.revision,
          createdAt: timestampToMillis(version.createdAt),
          createdBy: version.createdBy ?? null,
          elementCount: version.elementCount,
          reason: version.reason,
          label: version.label ?? null,
        })),
        nextCursor: versions.length === limit ? String(versions[versions.length - 1].revision) : null,
      }
    },

    load: loadObject,

    async restore(versionId) {
      const version = await loadObject(versionId)
      const host: HistoryHost<E> = {
        ...options.host,
        getRole: () => options.host.getRole(),
        getCurrentScene: () => {
          const current = options.host.getCurrentScene()
          return { ...current, elements: mergeElements(current.elements, options.baseElements()) }
        },
        save: (scene, saveOptions) => options.host.save(scene, saveOptions),
      }
      return runRestore(host, version, clock)
    },

    async checkpoint(label) {
      assertCanWrite(options.host)
      requireOnline()
      // A forced `named` revision with the current content (pending edits are
      // merged into it). The checkpoint trigger lists the named object itself as
      // `versions/{newRevision}` with this label and no expiry (v2-backend.md).
      await options.host.save(options.host.getCurrentScene(), { reason: 'named', label, force: true })
    },
  }
}

export interface LocalHistoryOptions<E extends SceneElement> {
  local: LocalSceneStore<E>
  host: HistoryHost<E>
  clock?: Clock
}

export function createLocalHistory<E extends SceneElement>(options: LocalHistoryOptions<E>): BoardHistory<E> {
  const clock = options.clock ?? systemClock

  const loadCheckpoint = async (id: string): Promise<BoardScene<E>> => {
    const checkpoint = await options.local.getCheckpoint(id)
    if (!checkpoint) throw new Error(`Checkpoint ${id} not found`)
    const record = await options.local.read()
    const files: Record<string, SceneFile> = {}
    for (const fileId of checkpoint.fileIds) {
      const file = record?.scene.files[fileId]
      if (file) files[fileId] = file
    }
    return { elements: checkpoint.elements, appState: checkpoint.appState, files }
  }

  return {
    async list({ cursor = null, limit = 20 } = {}) {
      const all = await options.local.listCheckpoints()
      const start = cursor == null ? 0 : Number(cursor)
      const page = all.slice(start, start + limit)
      return {
        items: page.map((item) => ({
          id: item.id,
          revision: null,
          createdAt: item.createdAt,
          createdBy: null,
          elementCount: item.elementCount,
          reason: item.reason,
          label: item.label,
        })),
        nextCursor: start + limit < all.length ? String(start + limit) : null,
      }
    },
    load: loadCheckpoint,
    async restore(id) {
      return runRestore(options.host, await loadCheckpoint(id), clock)
    },
    async checkpoint(label) {
      assertCanWrite(options.host)
      await options.local.addCheckpoint(options.host.getCurrentScene(), 'named', label)
    },
  }
}
