// Publication outbox and cloud lineage of the local board history. BoardHistoryStore
// (board-history.ts) extends this with content saves, reads and restores.
import type { HistoryOutboxEntry, HistoryReceipt } from './history-types'
import {
  assertCurrentLineage,
  assertOutboxLineage,
  isUnboundCapture,
  isUnboundVersion,
  stable,
  type LineageOptions,
  type StoredOutbox,
  type StoredVersion,
} from './history-records'
import { HistoryDatabase } from './history-database'

export class HistoryOutboxStore extends HistoryDatabase {
  async listOutbox(boardId?: string): Promise<HistoryOutboxEntry[]> {
    const identity = this.identity()
    return this.transaction('readonly', async (tx) => {
      const entries = await this.owned<StoredOutbox>(tx, 'outbox', identity)
      return entries.filter((entry) => !boardId || entry.boardId === boardId).map(({ key: _key, ...entry }) => entry)
    })
  }

  async acknowledge(boardId: string, versionId: string, receipt: HistoryReceipt): Promise<void> {
    const identity = this.identity()
    await this.transaction('readwrite', async (tx) => {
      const version = await this.getVersion(tx, identity, boardId, versionId)
      if (!version) return
      if (version.receipt && stable(version.receipt) !== stable(receipt)) throw new Error('HISTORY_RECEIPT_CONFLICT')
      const entry = await this.getOutbox(tx, identity, boardId, versionId)
      await this.put(tx, 'versions', {
        ...version,
        receipt,
        uploadStatus: 'published',
        expiresAt: receipt.expiresAt,
        importPublication: entry?.importPublication ?? version.importPublication,
      })
      if (entry && !entry.headAcknowledged) await this.put(tx, 'outbox', { ...entry, receipt })
      else await this.remove(tx, 'outbox', version.key)
    })
  }

  async acknowledgeHead(boardId: string, versionId: string): Promise<void> {
    const identity = this.identity()
    await this.transaction('readwrite', async (tx) => {
      const entry = await this.getOutbox(tx, identity, boardId, versionId)
      if (!entry) return
      if (entry.receipt) await this.remove(tx, 'outbox', entry.key)
      else await this.put(tx, 'outbox', { ...entry, publicationIntent: 'history-only', headAcknowledged: true })
    })
  }

  /** Legacy servers can apply current fields but cannot acknowledge a history capture. */
  async acknowledgeLegacyFields(
    boardId: string,
    versionId: string,
    fields: { scene?: boolean; name?: boolean; notes?: string[] },
  ): Promise<void> {
    const identity = this.identity()
    await this.transaction('readwrite', async (tx) => {
      const entry = await this.getOutbox(tx, identity, boardId, versionId)
      if (!entry) return
      const changedFields = { ...entry.changedFields }
      if (fields.scene) delete changedFields.scene
      if (fields.name) delete changedFields.name
      if (fields.notes) changedFields.notes = changedFields.notes?.filter((id) => !fields.notes!.includes(id))
      const complete = !changedFields.scene && !changedFields.name && !changedFields.notes?.length
      await this.put(tx, 'outbox', {
        ...entry,
        changedFields,
        ...(complete ? { headAcknowledged: true, publicationIntent: 'history-only' as const } : {}),
      })
    })
  }

  /** Explicit keep-local choice rebases only this slide's pending compare-and-set. */
  async rebaseNoteIntent(boardId: string, slideId: string, remoteRevision: number): Promise<void> {
    if (!Number.isInteger(remoteRevision) || remoteRevision < 0) throw new Error('INVALID_NOTE_REVISION')
    const identity = this.identity()
    await this.transaction('readwrite', async (tx) => {
      const current = await this.getCurrent(tx, identity, boardId)
      if (!current || current.restoring) throw new Error('BOARD_RESTORE_IN_PROGRESS')
      const entries = await this.owned<StoredOutbox>(tx, 'outbox', identity)
      const pending = entries.filter(
        (item) =>
          item.boardId === boardId &&
          item.generation === current.generation &&
          !item.headAcknowledged &&
          item.changedFields.notes?.includes(slideId),
      )
      for (const entry of pending) {
        const notes = { ...(entry.fieldBases.notes as Record<string, unknown> | undefined), [slideId]: remoteRevision }
        await this.put(tx, 'outbox', {
          ...entry,
          fieldBases: { ...entry.fieldBases, notes },
          headMutationId: crypto.randomUUID(),
          expectedFence: current.fence,
          retryState: 'pending',
          lastError: undefined,
        })
      }
    })
  }

  /** Explicitly bind device lineage at claim; local generation numbers are not cloud fences. */
  async bindCloudLineage(boardId: string, options: LineageOptions): Promise<void> {
    return this.bindLineage(boardId, options, false)
  }

  private async bindLineage(boardId: string, options: LineageOptions, validateKnownCloud: boolean): Promise<void> {
    const identity = this.identity()
    await this.transaction('readwrite', async (tx) => {
      const current = await this.getCurrent(tx, identity, boardId)
      if (!current) throw new Error('BOARD_HISTORY_NOT_INITIALIZED')
      const knownCloud = validateKnownCloud && current.document.cloudGeneration !== undefined
      if (knownCloud) assertCurrentLineage(current, options)
      if (current.document.cloudVersionId) {
        if (current.generation === options.generation && current.document.cloudVersionId === options.currentVersionId)
          return
        throw new Error('BOARD_HISTORY_ALREADY_CLOUD_BOUND')
      }
      const versions = await this.owned<StoredVersion>(tx, 'versions', identity)
      for (const version of versions.filter((item) => item.boardId === boardId && item.active))
        await this.put(tx, 'versions', { ...version, localGeneration: version.generation, generation: options.generation })
      const entries = (await this.owned<StoredOutbox>(tx, 'outbox', identity)).filter((item) => item.boardId === boardId)
      if (knownCloud) assertOutboxLineage(entries, options)
      for (const entry of entries)
        await this.put(tx, 'outbox', {
          ...entry,
          generation: options.generation,
          expectedFence: options.restoreFence,
          sourceBaseVersionId: entry.sourceBaseVersionId ?? options.currentVersionId,
        })
      await this.put(tx, 'current', {
        ...current,
        generation: options.generation,
        fence: options.restoreFence,
        document: {
          ...current.document,
          cloudGeneration: options.generation,
          cloudRestoreFence: options.restoreFence,
          cloudVersionId: options.currentVersionId,
          cloudRevisionId: options.cloudRevisionId,
        },
      })
    })
  }

  /** Repair pre-history captures after metadata hydration raced initial lineage binding. */
  async repairLegacyCloudLineage(boardId: string, options: LineageOptions): Promise<void> {
    const identity = this.identity()
    const previous = await this.readCurrent(identity, boardId)
    if (!previous) throw new Error('BOARD_HISTORY_NOT_INITIALIZED')
    if (!previous.document.cloudVersionId) {
      if (previous.document.cloudGeneration !== undefined) assertCurrentLineage(previous, options)
      return this.bindLineage(boardId, options, true)
    }
    await this.transaction('readwrite', async (tx) => {
      const current = await this.getCurrent(tx, identity, boardId)
      if (!current || current.restoring) throw new Error('BOARD_RESTORE_IN_PROGRESS')
      assertCurrentLineage(current, options)
      const entries = await this.owned<StoredOutbox>(tx, 'outbox', identity)
      for (const entry of entries.filter((item) => isUnboundCapture(item, boardId, options))) {
        const version = await this.getByKey<StoredVersion>(tx, 'versions', entry.key)
        if (!isUnboundVersion(version, options)) continue
        await this.put(tx, 'outbox', {
          ...entry,
          sourceBaseVersionId: options.currentVersionId,
          retryState: 'pending',
          lastError: undefined,
        })
        await this.put(tx, 'versions', { ...version, sourceBaseVersionId: options.currentVersionId })
      }
    })
  }


  /** Caller resolves the original ambiguous receipt before authorizing a new attempt. */
  async reauthorizeOutbox(
    boardId: string,
    versionId: string,
    options: { expectedFence: number; resolvedHeadMutationId: string },
  ): Promise<void> {
    const identity = this.identity()
    await this.transaction('readwrite', async (tx) => {
      const current = await this.getCurrent(tx, identity, boardId)
      const entry = await this.getOutbox(tx, identity, boardId, versionId)
      const authorized =
        entry &&
        current &&
        !current.restoring &&
        current.fence === options.expectedFence &&
        current.generation === entry.generation &&
        entry.headMutationId === options.resolvedHeadMutationId
      if (!authorized) throw new Error('HISTORY_REAUTHORIZATION_CONFLICT')
      const importPublication =
        entry.receipt || !entry.importPublication
          ? entry.importPublication
          : { ...entry.importPublication, commitId: crypto.randomUUID() }
      await this.put(tx, 'outbox', {
        ...entry,
        expectedFence: options.expectedFence,
        headMutationId: crypto.randomUUID(),
        importPublication,
      })
    })
  }

  async prepareImport(
    boardId: string,
    versionId: string,
    publication: NonNullable<HistoryOutboxEntry['importPublication']>,
  ): Promise<void> {
    const identity = this.identity()
    await this.transaction('readwrite', async (tx) => {
      const entry = await this.getOutbox(tx, identity, boardId, versionId)
      if (!entry) throw new Error('HISTORY_OUTBOX_NOT_FOUND')
      if (entry.importPublication && stable(entry.importPublication) !== stable(publication))
        throw new Error('HISTORY_IMPORT_IDENTITY_CONFLICT')
      await this.put(tx, 'outbox', { ...entry, importPublication: publication })
    })
  }

  async markOutboxBlocked(boardId: string, versionId: string, error: string): Promise<void> {
    const identity = this.identity()
    await this.transaction('readwrite', async (tx) => {
      const entry = await this.getOutbox(tx, identity, boardId, versionId)
      if (entry) await this.put(tx, 'outbox', { ...entry, retryState: 'blocked', lastError: error })
    })
  }
}
