import type { BoardDocument } from './index'
import type { BoardNotes, CommittedBoardContent, HistorySaveOptions } from './history-types'
import {
  ancestorsOf,
  assertSavable,
  contentDigestOf,
  isSameHead,
  key,
  newVersion,
  pack,
  saveOutboxEntry,
  savedCurrent,
  savedDocument,
  savedNotes,
  type Current,
  type Packed,
  type SavePlan,
  type StoredOutbox,
  type StoredVersion,
} from './history-records'
import { HistoryContentStore } from './history-content'

export type * from './history-types'

type RemoteNotePlan = {
  identity: string
  boardId: string
  slideId: string
  previous: Current
  notes: BoardNotes
  document: BoardDocument
  packed: Packed
  version: StoredVersion
}
type ReplaceOptions = { parentVersionId?: string; retainAncestors: boolean; fence: number; cloudVersionId?: string }
type ReplacePlan = {
  identity: string
  document: BoardDocument
  notes: BoardNotes
  previous: Current | undefined
  options: ReplaceOptions
  packed: Packed
  version: StoredVersion
}

/**
 * The local board history: current content, retained versions and the publication outbox in
 * one IndexedDB database (see HistoryDatabase).
 */
export class BoardHistoryStore extends HistoryContentStore {
  /** Choosing remote content retires head intent, never the user's saved historical tuple. */
  async acceptRemoteNote(boardId: string, slideId: string, text: string): Promise<void> {
    const identity = this.identity()
    for (;;) {
      const previous = await this.readCurrent(identity, boardId)
      if (!previous) return
      if (previous.restoring) throw new Error('BOARD_RESTORE_IN_PROGRESS')
      const notes = { ...previous.notes, [slideId]: text }
      const document = {
        ...previous.document,
        revision: previous.document.revision + 1,
        updatedAt: new Date(this.clock()).toISOString(),
      }
      const packed = await pack(identity, document, notes)
      const version = newVersion({
        identity,
        document,
        now: this.clock(),
        packed,
        uploadStatus: 'pending',
        reason: 'notes',
        lineage: {
          generation: previous.generation,
          branchId: previous.branchId,
          branchSequence: previous.sequence + 1,
          parentLocalVersionId: previous.headVersionId,
          sourceBaseVersionId: document.cloudVersionId,
        },
      })
      const plan = { identity, boardId, slideId, previous, notes, document, packed, version }
      if (await this.transaction('readwrite', (tx) => this.commitRemoteNote(tx, plan))) return
    }
  }

  /** Drops `slideId` from unacknowledged head intents; an entry left with nothing to publish retires. */
  private async retireNoteIntent(tx: IDBTransaction, entries: StoredOutbox[], boardId: string, slideId: string) {
    const affected = entries.filter(
      (item) => item.boardId === boardId && !item.headAcknowledged && item.changedFields.notes?.includes(slideId),
    )
    for (const entry of affected) {
      const changedFields = { ...entry.changedFields, notes: entry.changedFields.notes!.filter((id) => id !== slideId) }
      const noHeadIntent = !changedFields.scene && !changedFields.name && !changedFields.notes.length
      if (noHeadIntent && entry.receipt) await this.remove(tx, 'outbox', entry.key)
      else
        await this.put(tx, 'outbox', {
          ...entry,
          changedFields,
          headAcknowledged: noHeadIntent || entry.headAcknowledged,
          publicationIntent: noHeadIntent ? 'history-only' : entry.publicationIntent,
        })
    }
  }

  private async commitRemoteNote(tx: IDBTransaction, plan: RemoteNotePlan): Promise<boolean> {
    const { identity, boardId, slideId, previous, notes, document, packed, version } = plan
    const current = await this.getCurrent(tx, identity, boardId)
    if (!current || !isSameHead(current, previous)) return false
    const entries = await this.owned<StoredOutbox>(tx, 'outbox', identity)
    await this.retireNoteIntent(tx, entries, boardId, slideId)
    await this.putPayloads(tx, packed)
    await this.add(tx, 'versions', version)
    for (const entry of entries.filter((item) => item.boardId === boardId && item.publicationIntent === 'head')) {
      // Re-read after retiring this slide so those changes cannot be undone.
      const remaining = await this.getByKey<StoredOutbox>(tx, 'outbox', entry.key)
      if (remaining) await this.put(tx, 'outbox', { ...remaining, publicationIntent: 'history-only' })
    }
    const id = version.localVersionId
    await this.add(tx, 'outbox', {
      key: version.key,
      identity,
      boardId,
      localVersionId: id,
      mutationId: id,
      captureMutationId: id,
      headMutationId: crypto.randomUUID(),
      sourceBaseVersionId: document.cloudVersionId,
      generation: previous.generation,
      expectedFence: previous.fence,
      branchId: previous.branchId,
      publicationIntent: 'head',
      changedFields: {},
      fieldBases: {},
      retryState: 'pending',
    } satisfies StoredOutbox)
    await this.put(tx, 'current', {
      ...current,
      notes,
      contentDigest: packed.contentDigest,
      document,
      headVersionId: id,
      sequence: version.branchSequence,
    })
    return true
  }

  /** Seed legacy/current content once, preserving its optimistic revision token. */
  async initialize(document: BoardDocument, notes: BoardNotes = {}): Promise<CommittedBoardContent> {
    const existing = await this.getCommittedContent(document.id)
    if (existing) return existing
    const cloudBaseline = document.syncStatus === 'synced' && Boolean(document.cloudRevisionId)
    return this.save({ ...document, revision: document.revision - 1 }, { notes, reason: 'create', cloudBaseline }, true)
  }

  async save(
    document: BoardDocument,
    options: HistorySaveOptions = {},
    initializing = false,
  ): Promise<CommittedBoardContent> {
    const identity = this.identity()
    for (;;) {
      const previous = await this.readCurrent(identity, document.id)
      if (previous && initializing) return (await this.readCommitted(identity, document.id))!
      const cloudBaseline = Boolean(
        options.cloudBaseline && !previous && document.syncStatus === 'synced' && document.cloudRevisionId,
      )
      assertSavable(previous, document, options)
      const saved = savedDocument(previous, document, options, cloudBaseline, this.clock())
      const notes = savedNotes(previous, options)
      const packed = await pack(identity, saved, notes)
      const version = newVersion({
        identity,
        document: saved,
        now: this.clock(),
        packed,
        uploadStatus: cloudBaseline ? 'published' : 'pending',
        reason: options.reason ?? 'save',
        lineage: {
          generation: previous?.generation ?? saved.cloudGeneration ?? 1,
          branchId: previous?.branchId ?? crypto.randomUUID(),
          branchSequence: (previous?.sequence ?? 0) + 1,
          parentLocalVersionId: previous?.headVersionId,
          sourceBaseVersionId: options.sourceBaseVersionId ?? saved.cloudVersionId,
        },
      })
      const plan: SavePlan = { identity, document, options, previous, saved, notes, packed, version, cloudBaseline }
      const committed = await this.transaction('readwrite', (tx) => this.commitSave(tx, plan))
      if (committed) return committed
    }
  }

  /** Undefined when another writer moved the head since `plan.previous` was read. */
  private async commitSave(tx: IDBTransaction, plan: SavePlan): Promise<CommittedBoardContent | undefined> {
    const { identity, document, previous, packed, version, saved, notes } = plan
    const actual = await this.getCurrent(tx, identity, document.id)
    if (!isSameHead(actual, previous)) return undefined
    if (actual && actual.contentDigest === packed.contentDigest) {
      const existing = (await this.getVersion(tx, identity, document.id, actual.headVersionId))!
      return { document: actual.document, notes: actual.notes, version: this.publicVersion(existing, actual) }
    }
    await this.putPayloads(tx, packed)
    await this.add(tx, 'versions', version)
    const entries = await this.owned<StoredOutbox>(tx, 'outbox', identity)
    for (const entry of entries.filter((item) => item.boardId === saved.id && item.publicationIntent === 'head'))
      await this.put(tx, 'outbox', { ...entry, publicationIntent: 'history-only' })
    if (!plan.cloudBaseline && !plan.options.skipOutbox) await this.add(tx, 'outbox', saveOutboxEntry(plan))
    const current = savedCurrent(plan)
    await this.put(tx, 'current', current)
    return { document: saved, notes, version: this.publicVersion(version, current) }
  }

  async saveNotes(boardId: string, notes: BoardNotes, options: Omit<HistorySaveOptions, 'notes'> = {}) {
    const current = await this.getCommittedContent(boardId)
    if (!current) throw new Error('BOARD_HISTORY_NOT_INITIALIZED')
    return this.save(current.document, {
      ...options,
      notes,
      reason: 'notes',
      changedFields: options.changedFields ?? { notes: Object.keys(notes) },
    })
  }

  /** Used only for sync metadata projection; it never creates a content version. */
  async reconcileDocument(
    document: BoardDocument,
    options: { allowLegacyGenerationAdvance?: boolean } = {},
  ): Promise<void> {
    const identity = this.identity()
    const previous = await this.readCurrent(identity, document.id)
    if (!previous) return
    const contentDigest = await contentDigestOf(document.name, document.scene, previous.notes)
    await this.transaction('readwrite', async (tx) => {
      const current = await this.getCurrent(tx, identity, document.id)
      if (!current || current.headVersionId !== previous.headVersionId || current.document.revision > document.revision)
        return
      const generation = document.cloudGeneration ?? 1
      const currentGeneration = current.document.cloudGeneration ?? 1
      const advanced = generation !== currentGeneration
      if (advanced) {
        const allowed =
          options.allowLegacyGenerationAdvance &&
          !current.document.cloudVersionId &&
          !document.cloudVersionId &&
          generation >= currentGeneration
        if (!allowed) throw new Error('BOARD_GENERATION_CONFLICT')
        const entries = await this.owned<StoredOutbox>(tx, 'outbox', identity)
        if (entries.some((entry) => entry.boardId === document.id && !entry.headAcknowledged))
          throw new Error('BOARD_GENERATION_CONFLICT')
      }
      await this.put(tx, 'current', { ...current, document, contentDigest, ...(advanced ? { generation } : {}) })
    })
  }

  async restoreLocal(boardId: string, versionId: string): Promise<CommittedBoardContent> {
    const identity = this.identity()
    const target = await this.get(boardId, versionId)
    const previous = await this.readCurrent(identity, boardId)
    if (!target || !previous || previous.document.cloudRevisionId || previous.document.cloudVersionId)
      throw new Error('LOCAL_RESTORE_UNAVAILABLE')
    if (!previous.document.active) throw new Error('Board was deleted.')
    if (versionId === previous.headVersionId) throw new Error('BOARD_VERSION_IS_CURRENT')
    const document: BoardDocument = {
      ...previous.document,
      name: target.document.name,
      scene: target.document.scene,
      syncStatus: 'local-only',
      updatedAt: new Date(this.clock()).toISOString(),
    }
    return this.replace(document, target.notes, previous, {
      parentVersionId: versionId,
      retainAncestors: true,
      fence: previous.fence + 1,
    })
  }

  async applyCloudRestore(
    document: BoardDocument,
    options: { notes: BoardNotes; restoreFence: number; currentVersionId?: string },
  ): Promise<CommittedBoardContent> {
    const previous = await this.readCurrent(this.identity(), document.id)
    if (previous && (document.cloudGeneration ?? 1) < (previous.document.cloudGeneration ?? 1))
      throw new Error('BOARD_GENERATION_CONFLICT')
    const restored: BoardDocument = {
      ...document,
      cloudVersionId: options.currentVersionId ?? document.cloudVersionId,
      cloudRestoreFence: options.restoreFence,
      updatedAt: new Date(this.clock()).toISOString(),
    }
    return this.replace(restored, options.notes, previous, {
      retainAncestors: false,
      fence: options.restoreFence,
      cloudVersionId: options.currentVersionId,
    })
  }

  private async replace(
    document: BoardDocument,
    notes: BoardNotes,
    previous: Current | undefined,
    options: ReplaceOptions,
  ): Promise<CommittedBoardContent> {
    const identity = this.identity()
    const packed = await pack(identity, document, notes)
    const { scene: _scene, ...metadata } = document
    const version = newVersion({
      identity,
      document,
      metadata: { ...metadata, revision: (previous?.document.revision ?? document.revision) + 1 },
      now: this.clock(),
      packed,
      uploadStatus: options.retainAncestors ? 'pending' : 'published',
      reason: 'restore',
      lineage: {
        generation: options.retainAncestors ? (previous?.generation ?? 1) + 1 : (document.cloudGeneration ?? 1),
        branchId: crypto.randomUUID(),
        branchSequence: 1,
        parentLocalVersionId: options.parentVersionId,
      },
    })
    const plan = { identity, document, notes, previous, options, packed, version }
    return this.transaction('readwrite', (tx) => this.commitReplace(tx, plan))
  }

  /**
   * A local restore keeps the restored version's ancestors and their outbox entries; a cloud
   * restore deletes unpublished versions and every outbox entry of the board.
   */
  private async retireBranch(tx: IDBTransaction, plan: ReplacePlan, versions: StoredVersion[]) {
    const { identity, document, options } = plan
    const retain = options.retainAncestors
    const keep = retain ? ancestorsOf(versions, document.id, options.parentVersionId) : new Set<string>()
    for (const item of versions.filter((version) => version.boardId === document.id)) {
      if (!retain && item.uploadStatus === 'pending') await this.remove(tx, 'versions', item.key)
      else await this.put(tx, 'versions', { ...item, active: retain && keep.has(item.localVersionId) })
    }
    const outbox = await this.owned<StoredOutbox>(tx, 'outbox', identity)
    const retired = outbox.filter((item) => item.boardId === document.id && (!retain || !keep.has(item.localVersionId)))
    for (const item of retired) await this.remove(tx, 'outbox', item.key)
  }

  private async commitReplace(tx: IDBTransaction, plan: ReplacePlan): Promise<CommittedBoardContent> {
    const { identity, document, notes, previous, options, packed, version } = plan
    const actual = await this.getCurrent(tx, identity, document.id)
    if (actual?.headVersionId !== previous?.headVersionId || actual?.fence !== previous?.fence)
      throw new Error('BOARD_RESTORE_CONFLICT')
    const versions = await this.owned<StoredVersion>(tx, 'versions', identity)
    if (options.retainAncestors) {
      const target = versions.find(
        (item) => item.boardId === document.id && item.localVersionId === options.parentVersionId,
      )
      if (!target?.active || Date.parse(target.expiresAt) <= this.clock()) throw new Error('LOCAL_RESTORE_UNAVAILABLE')
    }
    await this.retireBranch(tx, plan, versions)
    await this.putPayloads(tx, packed)
    await this.add(tx, 'versions', version)
    const id = version.localVersionId
    const current: Current = {
      key: key(identity, document.id),
      identity,
      boardId: document.id,
      document: { ...version.document, scene: document.scene },
      notes,
      headVersionId: id,
      generation: version.generation,
      branchId: version.branchId,
      sequence: 1,
      fence: options.fence,
      contentDigest: packed.contentDigest,
      restoring: false,
    }
    await this.put(tx, 'current', current)
    if (options.retainAncestors)
      await this.add(tx, 'outbox', {
        key: version.key,
        identity,
        boardId: document.id,
        localVersionId: id,
        mutationId: id,
        captureMutationId: id,
        headMutationId: crypto.randomUUID(),
        generation: version.generation,
        expectedFence: options.fence,
        branchId: version.branchId,
        publicationIntent: 'head',
        changedFields: { scene: true, name: true, notes: Object.keys(notes) },
        fieldBases: {},
        retryState: 'pending',
      } satisfies StoredOutbox)
    return { document: current.document, notes, version: this.publicVersion(version, current) }
  }

}

let historyIdentity = 'local-user'
export function setBoardHistoryIdentity(identity: string | null): void {
  historyIdentity = identity ?? 'local-user'
}
export const boardHistoryStore = new BoardHistoryStore({ identity: () => historyIdentity })