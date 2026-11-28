/** The device key-value port of the local scene store: IndexedDB in the browser, memory in tests. */
import { randomId } from './runtime'

export type LocalStoreName = 'scenes' | 'checkpoints'

/** Atomic key-value port. `update` runs `fn` inside one transaction; returning undefined deletes. */
export interface KeyValueBackend {
  get<T>(store: LocalStoreName, key: string): Promise<T | undefined>
  update<T>(store: LocalStoreName, key: string, fn: (current: T | undefined) => T | undefined): Promise<T | undefined>
}

export class MemoryKeyValueBackend implements KeyValueBackend {
  private readonly data = new Map<string, unknown>()

  get<T>(store: LocalStoreName, key: string): Promise<T | undefined> {
    const value = this.data.get(`${store}/${key}`)
    return Promise.resolve(value === undefined ? undefined : (structuredClone(value) as T))
  }

  update<T>(store: LocalStoreName, key: string, fn: (current: T | undefined) => T | undefined): Promise<T | undefined> {
    try {
      const id = `${store}/${key}`
      const current = this.data.get(id)
      const next = fn(current === undefined ? undefined : (structuredClone(current) as T))
      if (next === undefined) this.data.delete(id)
      else this.data.set(id, structuredClone(next))
      return Promise.resolve(next)
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)))
    }
  }
}

const DB_NAME = 'open-excalidraw-board-core-v2'

/**
 * Key of the write token stored next to each record (same object store: no schema upgrade, which
 * an open tab of an older version would block). Record keys never contain `#` (board ids are
 * `[A-Za-z0-9_-]`).
 */
const WRITE_TOKEN_SUFFIX = '#w'

const failure = (error: DOMException | null) => error ?? new Error('IndexedDB request failed')

/**
 * IndexedDB backend (browser). One database, two object stores.
 *
 * Big boards (backlog item 11): reading a record back deserializes the whole scene on the main
 * thread (about 0.5 s at 50,000 elements), and every `update` used to read before writing. Each
 * update also writes a small random token next to the record and keeps the value it wrote in
 * memory. The next update reads only the token: when it is still ours, no other writer (another
 * tab or another backend instance) touched the record since, so the remembered value is the stored
 * one and the record is not read again. Any other writer through this backend changes the token.
 * Values given to and returned by `fn` must be treated as immutable (all callers build new objects).
 */
export function createIndexedDbBackend(dbName: string = DB_NAME): KeyValueBackend {
  return new IndexedDbBackend(dbName)
}

type Written = { token: string; value: unknown }

class IndexedDbBackend implements KeyValueBackend {
  private readonly written = new Map<string, Written>()
  private opening: Promise<IDBDatabase> | null = null

  constructor(private readonly dbName: string) {}

  async get<T>(store: LocalStoreName, key: string): Promise<T | undefined> {
    const db = await this.open()
    return new Promise<T | undefined>((resolve, reject) => {
      const request = db.transaction(store, 'readonly').objectStore(store).get(key)
      request.onsuccess = () => resolve(request.result as T | undefined)
      request.onerror = () => reject(failure(request.error))
    })
  }

  async update<T>(store: LocalStoreName, key: string, fn: (current: T | undefined) => T | undefined) {
    const db = await this.open()
    const cacheKey = `${store}/${key}`
    const mine = this.written.get(cacheKey)
    this.written.delete(cacheKey) // re-set only once this transaction commits
    return runUpdate(db, store, key, fn, mine, (written) => this.written.set(cacheKey, written))
  }

  private open(): Promise<IDBDatabase> {
    this.opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(this.dbName, 1)
      request.onupgradeneeded = () => {
        for (const name of ['scenes', 'checkpoints'] as const)
          if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name)
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => {
        this.opening = null
        reject(failure(request.error))
      }
    })
    return this.opening
  }
}

/** One read-modify-write transaction; `committed` learns the token and value it wrote. */
function runUpdate<T>(
  db: IDBDatabase,
  store: LocalStoreName,
  key: string,
  fn: (current: T | undefined) => T | undefined,
  mine: Written | undefined,
  committed: (written: Written) => void,
): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite')
    const objectStore = tx.objectStore(store)
    const tokenKey = `${key}${WRITE_TOKEN_SUFFIX}`
    let result: T | undefined
    let token: string | null = null
    const apply = (current: T | undefined) => {
      try {
        result = fn(current)
        token = writeRecord(objectStore, key, tokenKey, result)
      } catch (error) {
        tx.abort()
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    }
    readCurrent(objectStore, key, tokenKey, mine, apply)
    tx.oncomplete = () => {
      if (token !== null) committed({ token, value: result })
      resolve(result)
    }
    tx.onerror = () => reject(failure(tx.error))
    tx.onabort = () => reject(failure(tx.error))
  })
}

/** Stores (or, for undefined, deletes) the record and its write token; returns the token. */
function writeRecord(objectStore: IDBObjectStore, key: string, tokenKey: string, value: unknown): string | null {
  if (value === undefined) {
    objectStore.delete(key)
    objectStore.delete(tokenKey)
    return null
  }
  const token = randomId()
  objectStore.put(value, key)
  objectStore.put(token, tokenKey)
  return token
}

/** The stored value: the one this backend wrote last when its token is unchanged, else read. */
function readCurrent<T>(
  objectStore: IDBObjectStore,
  key: string,
  tokenKey: string,
  mine: Written | undefined,
  apply: (current: T | undefined) => void,
): void {
  const readRecord = () => {
    const read = objectStore.get(key)
    read.onsuccess = () => apply(read.result as T | undefined)
  }
  if (!mine) {
    readRecord()
    return
  }
  const check = objectStore.get(tokenKey)
  check.onsuccess = () => (check.result === mine.token ? apply(mine.value as T) : readRecord())
}
