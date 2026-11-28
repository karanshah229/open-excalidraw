/**
 * Unsynced v1 local edits of a cloud board, for the one-time import on the first v2 open of that
 * board on this device (`legacyLocalScene` on the v2 session, which merges them LWW on top of the
 * cloud scene and saves them through v2).
 *
 * v1 kept unsynced edits in two places; both are only read here, never changed:
 * - shared boards (non-owners): `agentic-whiteboard:shared-drafts`, one draft per account and
 *   board, deleted once the cloud acknowledged it, so a draft that still exists is unsynced;
 * - owned boards: the local history store (`@agentic-whiteboard/storage`), whose outbox keeps an
 *   entry with `changedFields.scene` until the cloud head acknowledged it. The latest local scene
 *   is the committed local content.
 *
 * Only scenes with unsynced scene changes are returned, so a synced local copy (which may still
 * hold elements that were deleted elsewhere since) is never merged back.
 */
import { boardHistoryStore, type BoardScene as StorageBoardScene } from '@agentic-whiteboard/storage'
import type { BoardScene, SceneFile } from '../../../board-core/board-session'
import type { SceneElement } from '../../../board-core/format'
import { mergeElements } from '../../../board-core/merge'

export interface V1DraftSources {
  readSharedDraft(boardId: string, uid: string): Promise<{ scene: StorageBoardScene } | undefined>
  listOutbox(boardId: string): Promise<{ changedFields?: { scene?: boolean }; headAcknowledged?: boolean }[]>
  readCommittedScene(boardId: string): Promise<StorageBoardScene | undefined>
}

/** Read-only access to v1's shared-board drafts (`agentic-whiteboard:shared-drafts`, keyed `uid:boardId`). */
function readSharedSceneDraft(boardId: string, uid: string): Promise<{ scene: StorageBoardScene } | undefined> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('agentic-whiteboard:shared-drafts', 1)
    let missing = false
    // No database: this device never ran v1. Abort the upgrade so nothing is created.
    open.onupgradeneeded = () => {
      missing = true
      open.transaction!.abort()
    }
    open.onerror = () => (missing ? resolve(undefined) : reject(open.error ?? new Error('IndexedDB open failed')))
    open.onsuccess = () => {
      const db = open.result
      const request = db.transaction('drafts').objectStore('drafts').get(`${uid}:${boardId}`)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error ?? new Error('IndexedDB read failed'))
      request.transaction!.oncomplete = () => db.close()
    }
  })
}

const defaultSources: V1DraftSources = {
  readSharedDraft: (boardId, uid) => readSharedSceneDraft(boardId, uid),
  listOutbox: (boardId) => boardHistoryStore.listOutbox(boardId),
  readCommittedScene: async (boardId) => (await boardHistoryStore.getCommittedContent(boardId))?.document.scene,
}

/** Files the v2 save can upload: inline bytes only (v1 asset references are already in the cloud). */
function inlineFiles(files: StorageBoardScene['files'] | undefined): Record<string, SceneFile> {
  const result: Record<string, SceneFile> = {}
  for (const [id, file] of Object.entries(files ?? {})) {
    const value = file as unknown as Partial<SceneFile>
    if (typeof value?.dataURL === 'string' && value.dataURL.startsWith('data:'))
      result[id] = { ...(value as SceneFile), id }
  }
  return result
}

async function sharedDraft(
  boardId: string,
  uid: string | null,
  sources: V1DraftSources,
): Promise<StorageBoardScene | undefined> {
  if (!uid) return undefined
  return (await sources.readSharedDraft(boardId, uid).catch(() => undefined))?.scene
}

/** The v1 history store's committed scene, when an edit to it was never acknowledged by the cloud. */
async function unsyncedCommittedScene(
  boardId: string,
  sources: V1DraftSources,
): Promise<StorageBoardScene | undefined> {
  try {
    const outbox = await sources.listOutbox(boardId)
    if (!outbox.some((entry) => entry.changedFields?.scene && !entry.headAcknowledged)) return undefined
    return (await sources.readCommittedScene(boardId)) ?? undefined
  } catch {
    return undefined // No local history for this account/board.
  }
}

export async function readV1CloudDraft(
  boardId: string,
  uid: string | null,
  sources: V1DraftSources = defaultSources,
): Promise<BoardScene | null> {
  const scenes = [await sharedDraft(boardId, uid, sources), await unsyncedCommittedScene(boardId, sources)].filter(
    (scene): scene is StorageBoardScene => Boolean(scene?.elements?.length),
  )
  if (!scenes.length) return null
  let elements: SceneElement[] = []
  let files: Record<string, SceneFile> = {}
  for (const scene of scenes) {
    elements = mergeElements(elements, scene.elements as unknown as SceneElement[])
    files = { ...files, ...inlineFiles(scene.files) }
  }
  return { elements, appState: {}, files }
}
