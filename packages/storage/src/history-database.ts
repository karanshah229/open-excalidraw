// The IndexedDB database behind the local board history: connection, transactions and the
// record reads every history store shares.
import type { CommittedBoardContent, LocalBoardVersion } from './history-types'
import { key, request, type Current, type Payload, type StoredOutbox, type StoredVersion } from './history-records'

const STORES = ['current', 'versions', 'payloads', 'outbox']

/**
 * One native IndexedDB transaction owns current content, history and outbox.
 * RxDB is a repairable projection; it must never be used as a cross-database
 * transaction participant. SHA-256 and snapshot assembly happen before opening
 * a write transaction, then a compare-and-retry guards inter-tab changes.
 */
export class HistoryDatabase {
  private connection?: Promise<IDBDatabase>
  protected identity: () => string
  private databaseName: string
  protected clock: () => number

  constructor(options: { identity?: () => string; databaseName?: string; clock?: () => number } = {}) {
    this.identity = options.identity ?? (() => 'local-user')
    this.databaseName = options.databaseName ?? 'agentic-whiteboard-history-v1'
    this.clock = options.clock ?? Date.now
  }

  private database(): Promise<IDBDatabase> {
    this.connection ??= new Promise((resolve, reject) => {
      const opening = indexedDB.open(this.databaseName, 1)
      opening.onupgradeneeded = () => {
        for (const name of STORES) {
          const store = opening.result.createObjectStore(name, { keyPath: 'key' })
          store.createIndex('identity', 'identity')
        }
      }
      opening.onsuccess = () => {
        const db = opening.result
        db.onversionchange = () => {
          db.close()
          this.connection = undefined
        }
        resolve(db)
      }
      opening.onerror = () => {
        this.connection = undefined
        reject(opening.error ?? new Error('HISTORY_DATABASE_UNAVAILABLE'))
      }
      opening.onblocked = () => {
        this.connection = undefined
        reject(new Error('HISTORY_DATABASE_BLOCKED'))
      }
    })
    return this.connection
  }

  protected async transaction<T>(mode: IDBTransactionMode, run: (tx: IDBTransaction) => Promise<T>): Promise<T> {
    const db = await this.database()
    const tx = db.transaction(STORES, mode)
    const finished = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve()
      tx.onabort = () => reject(tx.error ?? new Error('HISTORY_TRANSACTION_ABORTED'))
      tx.onerror = () => undefined
    })
    try {
      const value = await run(tx)
      await finished
      return value
    } catch (error) {
      try {
        tx.abort()
      } catch {
        /* A failed request may already have aborted. */
      }
      await finished.catch(() => undefined)
      throw error
    }
  }

  protected getCurrent(tx: IDBTransaction, identity: string, boardId: string): Promise<Current | undefined> {
    return request(tx.objectStore('current').get(key(identity, boardId)))
  }

  protected getOutbox(tx: IDBTransaction, identity: string, boardId: string, versionId: string): Promise<StoredOutbox | undefined> {
    return request(tx.objectStore('outbox').get(key(identity, boardId, versionId)))
  }

  protected getVersion(tx: IDBTransaction, identity: string, boardId: string, versionId: string): Promise<StoredVersion | undefined> {
    return request(tx.objectStore('versions').get(key(identity, boardId, versionId)))
  }

  protected getPayload(tx: IDBTransaction, identity: string, id: string): Promise<Payload | undefined> {
    return request(tx.objectStore('payloads').get(key(identity, id)))
  }

  protected getByKey<T>(tx: IDBTransaction, store: string, recordKey: string): Promise<T | undefined> {
    return request(tx.objectStore(store).get(recordKey))
  }

  /** Every record of `store` owned by `identity`. */
  protected owned<T>(tx: IDBTransaction, store: string, identity: string): Promise<T[]> {
    return request(tx.objectStore(store).index('identity').getAll(identity))
  }

  protected put(tx: IDBTransaction, store: string, value: unknown) {
    return request(tx.objectStore(store).put(value))
  }

  protected add(tx: IDBTransaction, store: string, value: unknown) {
    return request(tx.objectStore(store).add(value))
  }

  protected remove(tx: IDBTransaction, store: string, recordKey: string) {
    return request(tx.objectStore(store).delete(recordKey))
  }

  protected readCurrent(identity: string, boardId: string): Promise<Current | undefined> {
    return this.transaction('readonly', (tx) => this.getCurrent(tx, identity, boardId))
  }

  protected publicVersion(version: StoredVersion, current?: Current): LocalBoardVersion {
    const {
      key: _key,
      identity: _identity,
      document: _document,
      pageIds: _pageIds,
      importPublication: _import,
      ...publicFields
    } = version
    return {
      ...publicFields,
      isCurrent: current?.headVersionId === version.localVersionId && current.contentDigest === version.contentDigest,
    }
  }

  /** The committed head of a board, or null before its first save. */
  protected readCommitted(identity: string, boardId: string): Promise<CommittedBoardContent | null> {
    return this.transaction('readonly', async (tx) => {
      const current = await this.getCurrent(tx, identity, boardId)
      if (!current) return null
      const version = (await this.getVersion(tx, identity, boardId, current.headVersionId))!
      return { document: current.document, notes: current.notes, version: this.publicVersion(version, current) }
    })
  }

  async close(): Promise<void> {
    if (this.connection) (await this.connection).close()
    this.connection = undefined
  }
}
