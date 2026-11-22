/**
 * Per-board retention work for the daily v2 cleanup (ADR 008 §2.2, bug ledger B30):
 * 1. expired versions: object first (unless still referenced), then the document;
 * 2. orphaned scene objects older than ORPHAN_GRACE_MS, referenced by neither head nor version;
 * 3. orphaned image files older than ORPHAN_GRACE_MS, referenced by neither the head object nor
 *    any retained version (so previews/restores of retained versions keep their images);
 * 4. abandoned RTDB room records already contained in the head.
 *
 * Fails closed: if any referencing set cannot be computed exactly, the matching sweep is skipped
 * for this board and an error is thrown so the run logs it (other boards continue).
 */
import { Timestamp } from 'firebase-admin/firestore'
import {
  fileObjectPrefix,
  isSceneObjectPathFor,
  ORPHAN_GRACE_MS,
  parseFileObjectPath,
  sceneObjectPrefix,
  type SceneElement,
} from './format.js'
import { deleteVersionNotes } from './notes.js'
import { cleanupRoom, type RoomCleanupResult } from './room-cleanup.js'
import { deleteObjectIfExists, listObjectsPage, loadSceneObject, type StoredObjectInfo } from './storage-io.js'
import { headRef, readHead, versionsCollection, type AdminSceneHead, type AdminSceneVersion } from './versions.js'

export type BoardCleanupLimits = {
  /** Expired versions processed per board per run. */
  maxExpiredVersions: number
  /** Storage objects listed per prefix per board per run. */
  maxListedObjects: number
  /** Deletions (scene objects + files) per board per run. */
  maxDeletions: number
}
export const DEFAULT_BOARD_LIMITS: BoardCleanupLimits = { maxExpiredVersions: 200, maxListedObjects: 2000, maxDeletions: 500 }

export type BoardCleanupResult = {
  boardId: string
  expiredVersionsDeleted: number
  expiredObjectsDeleted: number
  orphanSceneObjectsDeleted: number
  orphanFilesDeleted: number
  room: RoomCleanupResult | { state: 'skipped' }
  /** True when a listing hit its limit; the rest is handled on a later run. */
  truncated: boolean
}

export class FailClosedError extends Error {}

async function listUpTo(prefix: string, max: number): Promise<{ objects: StoredObjectInfo[]; truncated: boolean }> {
  const objects: StoredObjectInfo[] = []
  let pageToken: string | undefined
  do {
    const page = await listObjectsPage(prefix, Math.min(1000, max - objects.length), pageToken)
    objects.push(...page.objects)
    pageToken = page.nextPageToken
  } while (pageToken && objects.length < max)
  return { objects, truncated: Boolean(pageToken) }
}

export async function cleanupBoard(
  boardId: string,
  nowMs: number = Date.now(),
  limits: BoardCleanupLimits = DEFAULT_BOARD_LIMITS,
): Promise<BoardCleanupResult> {
  const result: BoardCleanupResult = {
    boardId,
    expiredVersionsDeleted: 0,
    expiredObjectsDeleted: 0,
    orphanSceneObjectsDeleted: 0,
    orphanFilesDeleted: 0,
    room: { state: 'skipped' },
    truncated: false,
  }
  let deletionsLeft = limits.maxDeletions
  const head: AdminSceneHead | null = readHead((await headRef(boardId).get()).data())
  const versions = versionsCollection(boardId)

  // 1. Expired versions. Never delete the head's object or one another retained version uses.
  const expired = await versions
    .where('expiresAt', '<=', Timestamp.fromMillis(nowMs))
    .orderBy('expiresAt')
    .limit(limits.maxExpiredVersions)
    .get()
  if (!expired.empty) {
    const all = await versions.select('objectPath', 'expiresAt').get()
    const expiredIds = new Set(expired.docs.map((doc) => doc.id))
    const retainedPaths = new Set(all.docs.filter((doc) => !expiredIds.has(doc.id)).map((doc) => doc.get('objectPath')))
    for (const doc of expired.docs) {
      if (deletionsLeft <= 0) {
        result.truncated = true
        break
      }
      const path = doc.get('objectPath')
      if (isSceneObjectPathFor(boardId, path) && path !== head?.objectPath && !retainedPaths.has(path)) {
        if (await deleteObjectIfExists(path)) result.expiredObjectsDeleted++
        deletionsLeft--
      }
      // Object first, then the document: a crash in between leaves a doc whose object is gone,
      // which the next run deletes again (idempotent).
      await doc.ref.delete()
      result.expiredVersionsDeleted++
      // The version's speaker-note snapshot goes with it (best effort; an orphan is harmless).
      await deleteVersionNotes(boardId, doc.id).catch(() => {})
    }
  }

  // Retained versions after step 1 (one read of the whole collection; boards keep ~30 days).
  const retained = (await versions.get()).docs.map((doc) => doc.data() as AdminSceneVersion)
  const referencedObjects = new Set<string>(retained.map((version) => version.objectPath))
  if (head) referencedObjects.add(head.objectPath)

  // Lazily decoded head object, shared by the file sweep and the room cleanup.
  let headScene: Promise<Awaited<ReturnType<typeof loadSceneObject>>> | null = null
  const loadHeadScene = () => (headScene ??= head ? loadSceneObject(head.objectPath) : Promise.resolve(null))

  // 2. Orphaned scene objects.
  const scenes = await listUpTo(sceneObjectPrefix(boardId), limits.maxListedObjects)
  result.truncated ||= scenes.truncated
  for (const object of scenes.objects) {
    if (deletionsLeft <= 0) {
      result.truncated = true
      break
    }
    if (!isSceneObjectPathFor(boardId, object.path) || referencedObjects.has(object.path)) continue
    if (!Number.isFinite(object.createdAtMs) || nowMs - object.createdAtMs < ORPHAN_GRACE_MS) continue
    if (await deleteObjectIfExists(object.path)) result.orphanSceneObjectsDeleted++
    deletionsLeft--
  }

  // 3. Orphaned image files (B30). Only computed when an old enough candidate exists.
  const files = await listUpTo(fileObjectPrefix(boardId), limits.maxListedObjects)
  result.truncated ||= files.truncated
  const candidates = files.objects.filter(
    (object) =>
      parseFileObjectPath(object.path)?.boardId === boardId &&
      Number.isFinite(object.createdAtMs) &&
      nowMs - object.createdAtMs >= ORPHAN_GRACE_MS,
  )
  if (candidates.length) {
    const referencedFiles = new Set<string>()
    if (head) {
      const loaded = await loadHeadScene()
      if (!loaded) throw new FailClosedError(`Head object of ${boardId} is missing; file sweep skipped.`)
      for (const id of loaded.scene.fileIds) referencedFiles.add(id)
    }
    for (const version of retained) {
      let ids = Array.isArray(version.fileIds) ? version.fileIds : null
      if (!ids) {
        // Older or undecodable version docs: read the object itself, fail closed if impossible.
        const loaded = await loadSceneObject(version.objectPath).catch(() => null)
        if (!loaded)
          throw new FailClosedError(`Version ${version.revision} of ${boardId} has unknown file references.`)
        ids = loaded.scene.fileIds
      }
      for (const id of ids) referencedFiles.add(id)
    }
    for (const object of candidates) {
      if (deletionsLeft <= 0) {
        result.truncated = true
        break
      }
      const fileId = parseFileObjectPath(object.path)!.fileId
      if (referencedFiles.has(fileId)) continue
      if (await deleteObjectIfExists(object.path)) result.orphanFilesDeleted++
      deletionsLeft--
    }
  }

  // 4. Abandoned room (only for boards with a v2 head; legacy rooms live elsewhere).
  if (head) {
    result.room = await cleanupRoom(boardId, async () => {
      const loaded = await loadHeadScene()
      if (!loaded) throw new FailClosedError(`Head object of ${boardId} is missing; room cleanup skipped.`)
      return new Map<string, SceneElement>(loaded.scene.elements.map((element) => [element.id, element]))
    })
  }
  return result
}
