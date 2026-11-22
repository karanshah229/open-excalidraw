/**
 * Batch migration for operators (ADR 008 §3 "Batch"). Not a deployed function: the orchestrator
 * wires it into a script that runs with Application Default Credentials before legacy code is
 * deleted. Uses the same core as the callable, with authorization skipped (trusted operator).
 *
 * Boards are discovered from legacy chunked heads (`boardScenes`) and, optionally, from private
 * board documents (`users/{uid}/projects/{pid}/boards/{boardId}`) that still embed a scene.
 */
import { FieldPath, getFirestore } from 'firebase-admin/firestore'
import { migrateBoard, type MigrationResult } from './migrate.js'
import { markLegacyRoomMigrated } from './rollout-gate.js'

export type MigrateAllOptions = {
  /** Report what would be migrated without writing. */
  dryRun?: boolean
  /** Stop after this many boards (across sources). */
  limit?: number
  /** Resume after this legacy board id (boardScenes source). */
  startAfter?: string
  includeEmbeddedBoards?: boolean
  onProgress?: (entry: MigrateAllEntry) => void
}
export type MigrateAllEntry =
  | { boardId: string; status: 'migrated' | 'already-v2' | 'would-migrate'; result?: MigrationResult }
  | { boardId: string; status: 'failed'; error: string }

export async function migrateAllBoardsToV2(options: MigrateAllOptions = {}) {
  const db = getFirestore()
  const limit = options.limit ?? Number.MAX_SAFE_INTEGER
  const entries: MigrateAllEntry[] = []
  const seen = new Set<string>()
  const record = (entry: MigrateAllEntry) => {
    entries.push(entry)
    options.onProgress?.(entry)
  }
  const migrateOne = async (boardId: string, ownerId: string, projectId: string | null) => {
    if (seen.has(boardId) || entries.length >= limit) return
    seen.add(boardId)
    try {
      if ((await db.doc(`sceneHeads/${boardId}`).get()).exists) {
        // Re-assert the legacy RTDB fence (idempotent) for boards migrated lazily.
        if (!options.dryRun) await markLegacyRoomMigrated(boardId)
        return record({ boardId, status: 'already-v2' })
      }
      if (options.dryRun) return record({ boardId, status: 'would-migrate' })
      const result = await migrateBoard(boardId, { actor: { uid: ownerId }, projectId, skipAuthorization: true })
      record({ boardId, status: result.migrated ? 'migrated' : 'already-v2', result })
    } catch (error) {
      // One failing board never stops the batch.
      record({ boardId, status: 'failed', error: String(error) })
    }
  }

  let cursor = options.startAfter ?? null
  for (;;) {
    let query = db.collection('boardScenes').orderBy(FieldPath.documentId()).limit(100)
    if (cursor) query = query.startAfter(cursor)
    const page = await query.get()
    for (const doc of page.docs) {
      const data = doc.data()
      if (typeof data.ownerId === 'string') await migrateOne(doc.id, data.ownerId, data.projectId ?? null)
      if (entries.length >= limit) return { entries, nextCursor: doc.id }
    }
    if (page.size < 100) break
    cursor = page.docs[page.docs.length - 1].id
  }

  if (options.includeEmbeddedBoards) {
    const boards = await db.collectionGroup('boards').get()
    for (const doc of boards.docs) {
      const project = doc.ref.parent.parent
      const user = project?.parent.parent
      if (!project || !user || project.parent.id !== 'projects' || user.parent.id !== 'users') continue
      const elements = doc.get('scene.elements')
      if (!Array.isArray(elements) || elements.length === 0) continue
      await migrateOne(doc.id, user.id, project.id)
      if (entries.length >= limit) break
    }
  }
  return { entries, nextCursor: null as string | null }
}
