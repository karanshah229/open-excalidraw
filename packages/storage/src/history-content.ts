// Reads and maintenance of the local board history: committed heads, version listing and
// verified reads, anonymous-history claim and garbage collection. BoardHistoryStore
// (board-history.ts) adds the writes.
import type { BoardDocument, BoardScene } from './index'
import type { BoardNotes, CommittedBoardContent, LocalBoardVersion } from './history-types'
import {
  applyRecord,
  contentDigestOf,
  digest,
  isExpired,
  isRetained,
  key,
  pageBlockIds,
  type Current,
  type Packed,
  type Payload,
  type RecordPayload,
  type StoredOutbox,
  type StoredVersion,
} from './history-records'
import { HistoryOutboxStore } from './history-outbox'

export class HistoryContentStore extends HistoryOutboxStore {
  async getCommittedContent(boardId: string): Promise<CommittedBoardContent | null> {
    return this.readCommitted(this.identity(), boardId)
  }

  async listCurrentDocuments(): Promise<BoardDocument[]> {
    const identity = this.identity()
    return this.transaction('readonly', async (tx) => {
      const current = await this.owned<Current>(tx, 'current', identity)
      return current.map((item) => item.document)
    })
  }

  protected async putPayloads(tx: IDBTransaction, packed: Packed) {
    for (const payload of packed.payloads.values()) await this.put(tx, 'payloads', payload)
  }

  async list(boardId: string): Promise<LocalBoardVersion[]> {
    const identity = this.identity()
    return this.transaction('readonly', async (tx) => {
      const current = await this.getCurrent(tx, identity, boardId)
      const versions = await this.owned<StoredVersion>(tx, 'versions', identity)
      return versions
        .filter((version) => version.boardId === boardId && version.active && isRetained(version, current, this.clock()))
        .map((version) => this.publicVersion(version, current))
        .sort((a, b) => b.capturedAt.localeCompare(a.capturedAt) || b.branchSequence - a.branchSequence)
    })
  }

  /** One record from its blocks; every block read is noted in `checked` for digest verification. */
  private async readRecord(tx: IDBTransaction, identity: string, ids: string[], checked: Map<string, string>) {
    const blocks = await Promise.all(ids.map((id) => this.getPayload(tx, identity, id)))
    if (blocks.some((block) => !block)) throw new Error('BOARD_HISTORY_PAYLOAD_MISSING')
    ids.forEach((id, slot) => checked.set(id, blocks[slot]!.text))
    return JSON.parse(blocks.map((block) => block!.text).join('')) as RecordPayload
  }

  private async readVersion(
    tx: IDBTransaction,
    identity: string,
    boardId: string,
    versionId: string,
    checked: Map<string, string>,
  ): Promise<CommittedBoardContent | null> {
    const current = await this.getCurrent(tx, identity, boardId)
    const version = await this.getVersion(tx, identity, boardId, versionId)
    if (!version?.active || isExpired(version, current, this.clock())) return null
    const content = { scene: { elements: [], appState: {} } as BoardScene, notes: {} as BoardNotes }
    for (const pageId of version.pageIds) {
      const page = await this.getPayload(tx, identity, pageId)
      if (!page) throw new Error('BOARD_HISTORY_PAYLOAD_MISSING')
      checked.set(pageId, page.text)
      for (const ids of JSON.parse(page.text) as string[][])
        applyRecord(content, await this.readRecord(tx, identity, ids, checked))
    }
    return {
      document: { ...version.document, scene: content.scene },
      notes: content.notes,
      version: this.publicVersion(version, current),
    }
  }

  async get(boardId: string, versionId: string): Promise<CommittedBoardContent | null> {
    const identity = this.identity()
    const checked = new Map<string, string>()
    const read = await this.transaction('readonly', (tx) => this.readVersion(tx, identity, boardId, versionId, checked))
    for (const [id, text] of checked) if ((await digest(text)) !== id) throw new Error('BOARD_HISTORY_PAYLOAD_CORRUPT')
    if (read && (await contentDigestOf(read.document.name, read.document.scene, read.notes)) !== read.version.contentDigest)
      throw new Error('BOARD_HISTORY_CONTENT_CORRUPT')
    return read
  }

  /** Moves the boards' versions and every payload they reach from the anonymous identity to `ownerId`. */
  private async claimHistory(tx: IDBTransaction, boardSet: Set<string>, ownerId: string) {
    const versions = await this.owned<StoredVersion>(tx, 'versions', 'local-user')
    const payloads = await this.owned<Payload>(tx, 'payloads', 'local-user')
    const moving = versions.filter((item) => boardSet.has(item.boardId))
    const reachable = new Set<string>()
    for (const pageId of moving.flatMap((version) => version.pageIds)) {
      reachable.add(pageId)
      const page = payloads.find((payload) => payload.key === key('local-user', pageId))
      if (!page) throw new Error('BOARD_HISTORY_PAYLOAD_MISSING')
      for (const id of pageBlockIds(page)) reachable.add(id)
    }
    for (const payload of payloads) {
      const id = JSON.parse(payload.key)[1] as string
      if (reachable.has(id)) await this.put(tx, 'payloads', { ...payload, identity: ownerId, key: key(ownerId, id) })
    }
    for (const version of moving) {
      const moved = { ...version, identity: ownerId, key: key(ownerId, version.boardId, version.localVersionId) }
      await this.put(tx, 'versions', moved)
      await this.remove(tx, 'versions', version.key)
    }
  }

  private async claimOutbox(tx: IDBTransaction, boardSet: Set<string>, ownerId: string) {
    const entries = await this.owned<StoredOutbox>(tx, 'outbox', 'local-user')
    for (const entry of entries.filter((item) => boardSet.has(item.boardId))) {
      await this.put(tx, 'outbox', { ...entry, identity: ownerId, key: key(ownerId, entry.boardId, entry.localVersionId) })
      await this.remove(tx, 'outbox', entry.key)
    }
  }

  private async claimCurrent(tx: IDBTransaction, boardSet: Set<string>, ownerId: string) {
    const currents = await this.owned<Current>(tx, 'current', 'local-user')
    for (const current of currents.filter((item) => boardSet.has(item.boardId))) {
      if (await this.getCurrent(tx, ownerId, current.boardId)) throw new Error('HISTORY_CLAIM_CONFLICT')
      await this.put(tx, 'current', { ...current, identity: ownerId, key: key(ownerId, current.boardId) })
      await this.remove(tx, 'current', current.key)
    }
  }

  /** Claim moves only anonymous history; another signed-in account is never a source. */
  async claimLocalBoards(boardIds: string[], ownerId: string): Promise<void> {
    if (!ownerId || ownerId === 'local-user') return
    const boardSet = new Set(boardIds)
    await this.transaction('readwrite', async (tx) => {
      await this.claimHistory(tx, boardSet, ownerId)
      await this.claimOutbox(tx, boardSet, ownerId)
      await this.claimCurrent(tx, boardSet, ownerId)
    })
  }

  async setRestoreFence(boardId: string, fence: number, restoring: boolean): Promise<void> {
    const identity = this.identity()
    await this.transaction('readwrite', async (tx) => {
      const current = await this.getCurrent(tx, identity, boardId)
      if (!current || fence < current.fence) return
      await this.put(tx, 'current', { ...current, fence, restoring })
    })
  }

  /** Marks every block of `pageIds` reachable; a missing page is corruption. */
  private async markReachable(tx: IDBTransaction, identity: string, pageIds: string[], reachable: Set<string>) {
    for (const pageId of pageIds) {
      reachable.add(pageId)
      const page = await this.getPayload(tx, identity, pageId)
      if (!page) throw new Error('BOARD_HISTORY_PAYLOAD_MISSING')
      for (const id of pageBlockIds(page)) reachable.add(id)
    }
  }

  private async deleteUnreachable(tx: IDBTransaction, identity: string, reachable: Set<string>) {
    const payloads = await this.owned<Payload>(tx, 'payloads', identity)
    let deleted = 0
    for (const payload of payloads)
      if (!reachable.has(JSON.parse(payload.key)[1])) {
        await this.remove(tx, 'payloads', payload.key)
        deleted++
      }
    return deleted
  }

  /** Expired ancestry stubs retain no payload; current content is always pinned. */
  async prune(): Promise<{ versions: number; payloads: number }> {
    const identity = this.identity()
    return this.transaction('readwrite', async (tx) => {
      const current = await this.owned<Current>(tx, 'current', identity)
      const heads = new Set(current.map((item) => item.headVersionId))
      const versions = await this.owned<StoredVersion>(tx, 'versions', identity)
      const reachable = new Set<string>()
      let retired = 0
      for (const version of versions) {
        if (!heads.has(version.localVersionId) && Date.parse(version.expiresAt) <= this.clock()) {
          if (version.pageIds.length) retired++
          await this.put(tx, 'versions', { ...version, pageIds: [], active: false })
          await this.remove(tx, 'outbox', version.key)
          continue
        }
        await this.markReachable(tx, identity, version.pageIds, reachable)
      }
      return { versions: retired, payloads: await this.deleteUnreachable(tx, identity, reachable) }
    })
  }
}
