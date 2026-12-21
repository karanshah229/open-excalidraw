/**
 * Batch migration for operators (ADR 008 §3 "Batch"). Not a deployed function: the operator script
 * scripts/v2/migrate-all.mjs runs it with Application Default Credentials. Uses the same core as
 * the callable, with authorization skipped (trusted operator).
 *
 * Boards are discovered from legacy chunked heads (`boardScenes`) and, optionally, from private
 * board documents (`users/{uid}/projects/{pid}/boards/{boardId}`) and shares (`boardShares`) that
 * still embed a scene. A board can exist only as a share with a scene (no private document, no
 * chunked head: verify-boards on dev, 2026-12-22); v1 opened it from the share.
 */
import { FieldPath, getFirestore, type QueryDocumentSnapshot } from 'firebase-admin/firestore'
import { ownerBoardOf, pagedQuery } from './iterate.js'
import { migrateBoard, type MigrationResult } from './migrate.js'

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

/** The batch so far: entries, boards seen, and the limit. */
class MigrationBatch {
  readonly entries: MigrateAllEntry[] = []
  private readonly seen = new Set<string>()

  constructor(private readonly options: MigrateAllOptions) {}

  get full(): boolean {
    return this.entries.length >= (this.options.limit ?? Number.MAX_SAFE_INTEGER)
  }

  private record(entry: MigrateAllEntry) {
    this.entries.push(entry)
    this.options.onProgress?.(entry)
  }

  private async status(boardId: string, ownerId: string, projectId: string | null): Promise<MigrateAllEntry> {
    if ((await getFirestore().doc(`sceneHeads/${boardId}`).get()).exists) return { boardId, status: 'already-v2' }
    if (this.options.dryRun) return { boardId, status: 'would-migrate' }
    const result = await migrateBoard(boardId, { actor: { uid: ownerId }, projectId, skipAuthorization: true })
    return { boardId, status: result.migrated ? 'migrated' : 'already-v2', result }
  }

  /** Migrates one board once; one failing board never stops the batch. */
  async migrate(boardId: string, ownerId: string, projectId: string | null): Promise<void> {
    if (this.seen.has(boardId) || this.full) return
    this.seen.add(boardId)
    try {
      this.record(await this.status(boardId, ownerId, projectId))
    } catch (error) {
      this.record({ boardId, status: 'failed', error: String(error) })
    }
  }
}

const hasEmbeddedScene = (doc: QueryDocumentSnapshot) => {
  const elements = doc.get('scene.elements')
  return Array.isArray(elements) && elements.length > 0
}

async function migrateEmbeddedBoards(batch: MigrationBatch): Promise<void> {
  const boards = await getFirestore().collectionGroup('boards').get()
  for (const doc of boards.docs.filter(hasEmbeddedScene)) {
    const owner = ownerBoardOf(doc.ref)
    if (owner) await batch.migrate(doc.id, owner.ownerId, owner.projectId)
    if (batch.full) return
  }
}

async function migrateSharedEmbeddedBoards(batch: MigrationBatch): Promise<void> {
  const shares = getFirestore().collection('boardShares').orderBy(FieldPath.documentId())
  for await (const doc of pagedQuery(shares, 100)) {
    const ownerId = doc.get('ownerId')
    if (typeof ownerId === 'string' && hasEmbeddedScene(doc)) await batch.migrate(doc.id, ownerId, doc.get('projectId') ?? null)
    if (batch.full) return
  }
}

export async function migrateAllBoardsToV2(
  options: MigrateAllOptions = {},
): Promise<{ entries: MigrateAllEntry[]; nextCursor: string | null }> {
  const batch = new MigrationBatch(options)
  const legacyHeads = getFirestore().collection('boardScenes').orderBy(FieldPath.documentId())
  for await (const doc of pagedQuery(legacyHeads, 100, options.startAfter)) {
    const data = doc.data()
    if (typeof data.ownerId === 'string') await batch.migrate(doc.id, data.ownerId, data.projectId ?? null)
    if (batch.full) return { entries: batch.entries, nextCursor: doc.id }
  }
  if (options.includeEmbeddedBoards) {
    await migrateEmbeddedBoards(batch)
    if (!batch.full) await migrateSharedEmbeddedBoards(batch)
  }
  return { entries: batch.entries, nextCursor: null }
}
