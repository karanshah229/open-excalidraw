/**
 * Device cache of scene base objects (delta-saves design §8, "warm reload without a download").
 *
 * A base object's path (`boards/{id}/scenes/{revision}-{uuid}.json.gz`) is created once and never
 * overwritten (storage.rules: create only when absent, no update), so bytes cached under that path
 * are the cloud bytes. They are still hashed against the head's `sha256` before use: a mismatch
 * (or a corrupt entry) drops the entry and the caller downloads as before.
 *
 * Only the bytes download is replaced. The head read still happens first, so the rules still
 * decide access (revoked access still shows "access denied") and name the current base.
 *
 * Entries are keyed `{uid}:{objectPath}`. Per user and board only the newest base is kept, plus an
 * overall size cap with least-recently-used eviction. Every failure is a miss: the cache can never
 * block or fail a board open.
 *
 * Why a separate database and not an `objects` store in `open-excalidraw-board-core-v2`: adding a
 * store there needs a version upgrade, and an open tab of an older version (holding version 1
 * without a `versionchange` handler) blocks that upgrade, which would stall the scene store
 * itself. This database is only ever opened by code that yields to a newer version at once.
 */
import type { CloudBackend } from './cloud-backend'
import { sha256Hex } from './format'

export const OBJECT_CACHE_MAX_BYTES = 200 * 1024 * 1024
/** A device read slower than this is treated as a miss (a download is about 0.3-1.2 s). */
const READ_TIMEOUT_MS = 1000
const OBJECT_CACHE_DB = 'open-excalidraw-object-cache-v1'

export interface CachedObjectEntry {
  key: string
  uid: string
  boardId: string
  revision: number
  size: number
  usedAt: number
}

/** The device port: IndexedDB in the browser, memory in tests. */
export interface ObjectCacheStorage {
  entries(): Promise<CachedObjectEntry[]>
  entry(key: string): Promise<CachedObjectEntry | undefined>
  bytes(key: string): Promise<Uint8Array | undefined>
  /** One transaction: deletes `remove`, then stores `entry` (and `bytes` when given). */
  commit(change: { entry?: CachedObjectEntry; bytes?: Uint8Array; remove?: string[] }): Promise<void>
}

const SCENE_PATH = /^boards\/([^/]+)\/scenes\/([1-9]\d{0,14})-[^/]+$/

function sceneTarget(path: string): { boardId: string; revision: number } | null {
  const match = SCENE_PATH.exec(path)
  return match ? { boardId: match[1], revision: Number(match[2]) } : null
}

export class ObjectCache {
  /** Writes and clears run one at a time, so two writes for one board never both survive. */
  private writes: Promise<void> = Promise.resolve()

  constructor(
    private readonly storage: ObjectCacheStorage,
    private readonly options: { maxBytes?: number; readTimeoutMs?: number; now?: () => number } = {},
  ) {}

  /** The bytes cached for `uid` at `path` if they hash to `sha256`; null on a miss or any failure. */
  async read(uid: string, path: string, sha256: string): Promise<Uint8Array | null> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), this.options.readTimeoutMs ?? READ_TIMEOUT_MS)
    })
    try {
      return await Promise.race([this.readVerified(`${uid}:${path}`, sha256), timeout])
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  /** Caches `bytes` for `uid` (scene objects only; never replaces a newer base of the same board). */
  write(uid: string, path: string, bytes: Uint8Array): Promise<void> {
    return this.serialize(() => this.store(uid, path, bytes))
  }

  clearUser(uid: string): Promise<void> {
    return this.serialize(async () => {
      const remove = (await this.storage.entries()).filter((entry) => entry.uid === uid).map((entry) => entry.key)
      if (remove.length) await this.storage.commit({ remove })
    })
  }

  private async readVerified(key: string, sha256: string): Promise<Uint8Array | null> {
    const entry = await this.storage.entry(key)
    if (!entry) return null
    const bytes = await this.storage.bytes(key)
    if (!(bytes instanceof Uint8Array) || (await sha256Hex(bytes)) !== sha256) {
      await this.storage.commit({ remove: [key] })
      return null
    }
    this.storage.commit({ entry: { ...entry, usedAt: this.now() } }).catch(() => {})
    return bytes
  }

  private async store(uid: string, path: string, bytes: Uint8Array): Promise<void> {
    const target = sceneTarget(path)
    const maxBytes = this.options.maxBytes ?? OBJECT_CACHE_MAX_BYTES
    if (!target || bytes.byteLength > maxBytes) return
    const key = `${uid}:${path}`
    const entries = await this.storage.entries()
    const board = entries.filter((entry) => entry.uid === uid && entry.boardId === target.boardId)
    if (board.some((entry) => entry.key === key || entry.revision > target.revision)) return
    const remove = new Set(board.map((entry) => entry.key))
    let total = bytes.byteLength
    let full = false
    for (const entry of entries.filter((item) => !remove.has(item.key)).sort((a, b) => b.usedAt - a.usedAt)) {
      full ||= total + entry.size > maxBytes
      if (full) remove.add(entry.key)
      else total += entry.size
    }
    const entry: CachedObjectEntry = { key, uid, ...target, size: bytes.byteLength, usedAt: this.now() }
    await this.storage.commit({ entry, bytes, remove: [...remove] })
  }

  private serialize(task: () => Promise<void>): Promise<void> {
    // A cache that cannot be written only means the next open downloads.
    this.writes = this.writes.then(task).catch(() => {})
    return this.writes
  }

  private now(): number {
    return (this.options.now ?? Date.now)()
  }
}

/**
 * The cloud port with the cache in front of scene object downloads. A download is cached once it
 * succeeds; an upload of this device is cached only once a head commit names it (an upload that
 * never became the head is never used as a base).
 */
export function withObjectCache(backend: CloudBackend, cache: ObjectCache): CloudBackend {
  /** Own scene uploads waiting for their commit; a few, since lost commit replies are rare. */
  const uploads = new Map<string, { uid: string; bytes: Uint8Array }>()
  return {
    uid: () => backend.uid(),
    readHead: (boardId, source) => backend.readHead(boardId, source),
    watchHead: (boardId, onHead, onError) => backend.watchHead(boardId, onHead, onError),
    listDeltas: (boardId) => backend.listDeltas(boardId),
    watchDeltas: (boardId, onChanges, onError) => backend.watchDeltas(boardId, onChanges, onError),
    createDelta: (boardId, deltaId, delta) => backend.createDelta(boardId, deltaId, delta),
    readDelta: (boardId, deltaId) => backend.readDelta(boardId, deltaId),
    async commitHead(boardId, baseRevision, write) {
      const outcome = await backend.commitHead(boardId, baseRevision, write)
      // A lost reply of an earlier attempt is recognised the same way: the head names our upload (B17).
      const head = outcome.ok ? outcome.head : outcome.current
      const upload = head ? uploads.get(head.objectPath) : undefined
      if (head && upload) {
        uploads.delete(head.objectPath)
        if (upload.uid === backend.uid()) void cache.write(upload.uid, head.objectPath, upload.bytes)
      }
      return outcome
    },
    async putObject(path, bytes, contentType, metadata) {
      await backend.putObject(path, bytes, contentType, metadata)
      const uid = backend.uid()
      if (!uid || !sceneTarget(path)) return
      uploads.set(path, { uid, bytes })
      if (uploads.size > 4) uploads.delete(uploads.keys().next().value!)
    },
    async getObject(path, sha256) {
      const uid = backend.uid()
      if (!uid || !sha256 || !sceneTarget(path)) return backend.getObject(path)
      const cached = await cache.read(uid, path, sha256)
      if (cached) return cached
      const bytes = await backend.getObject(path)
      if (backend.uid() === uid) void cache.write(uid, path, bytes)
      return bytes
    },
    deleteObject(path) {
      uploads.delete(path)
      return backend.deleteObject(path)
    },
    objectExists: (path) => backend.objectExists(path),
    listVersions: (boardId, options) => backend.listVersions(boardId, options),
    readVersion: (boardId, revision) => backend.readVersion(boardId, revision),
  }
}

export class MemoryObjectCacheStorage implements ObjectCacheStorage {
  readonly entryMap = new Map<string, CachedObjectEntry>()
  readonly byteMap = new Map<string, Uint8Array>()

  entries() {
    return Promise.resolve([...this.entryMap.values()].map((entry) => ({ ...entry })))
  }

  entry(key: string) {
    const entry = this.entryMap.get(key)
    return Promise.resolve(entry && { ...entry })
  }

  bytes(key: string) {
    return Promise.resolve(this.byteMap.get(key))
  }

  commit({ entry, bytes, remove = [] }: { entry?: CachedObjectEntry; bytes?: Uint8Array; remove?: string[] }) {
    for (const key of remove) {
      this.entryMap.delete(key)
      this.byteMap.delete(key)
    }
    if (entry) this.entryMap.set(entry.key, { ...entry })
    if (entry && bytes) this.byteMap.set(entry.key, bytes)
    return Promise.resolve()
  }
}

type StoreName = 'entries' | 'bytes'

/** IndexedDB storage: entry records and bytes in two stores, so eviction never reads the bytes. */
class IndexedDbObjectCacheStorage implements ObjectCacheStorage {
  private opening: Promise<IDBDatabase> | null = null

  constructor(private readonly dbName: string) {}

  entries() {
    return this.request<CachedObjectEntry[]>('entries', (store) => store.getAll())
  }

  entry(key: string) {
    return this.request<CachedObjectEntry | undefined>('entries', (store) => store.get(key))
  }

  bytes(key: string) {
    return this.request<Uint8Array | undefined>('bytes', (store) => store.get(key))
  }

  async commit({ entry, bytes, remove = [] }: { entry?: CachedObjectEntry; bytes?: Uint8Array; remove?: string[] }) {
    const db = await this.open()
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['entries', 'bytes'], 'readwrite')
      const entries = tx.objectStore('entries')
      const data = tx.objectStore('bytes')
      for (const key of remove) {
        entries.delete(key)
        data.delete(key)
      }
      if (entry) entries.put(entry, entry.key)
      if (entry && bytes) data.put(bytes, entry.key)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'))
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'))
    })
  }

  private async request<T>(name: StoreName, run: (store: IDBObjectStore) => IDBRequest): Promise<T> {
    const db = await this.open()
    return new Promise<T>((resolve, reject) => {
      const request = run(db.transaction(name, 'readonly').objectStore(name))
      request.onsuccess = () => resolve(request.result as T)
      request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'))
    })
  }

  private open(): Promise<IDBDatabase> {
    this.opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(this.dbName, 1)
      request.onupgradeneeded = () => {
        for (const name of ['entries', 'bytes'] as const)
          if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name)
      }
      request.onsuccess = () => {
        const db = request.result
        // Never hold up a newer version's upgrade: a cache can simply reopen (or miss) later.
        db.onversionchange = () => {
          db.close()
          this.opening = null
        }
        resolve(db)
      }
      request.onerror = () => {
        this.opening = null
        reject(request.error ?? new Error('IndexedDB open failed'))
      }
    })
    return this.opening
  }
}

let sharedCache: ObjectCache | null | undefined

/** One cache per page; null where IndexedDB is unavailable (downloads then work as before). */
export function deviceObjectCache(): ObjectCache | null {
  sharedCache ??=
    typeof indexedDB === 'undefined' ? null : new ObjectCache(new IndexedDbObjectCacheStorage(OBJECT_CACHE_DB))
  return sharedCache
}
