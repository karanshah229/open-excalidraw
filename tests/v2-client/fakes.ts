// In-memory fakes for the v2 board-core ports (CloudBackend, RoomTransport).
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type {
  CloudBackend,
  CommitOutcome,
  DeltaChanges,
  DeltaWrite,
  HeadWrite,
  SceneDeltaRecord,
} from '../../apps/whiteboard/src/features/board-core/cloud-backend'
import {
  MAX_DELTA_BODY_BYTES,
  decodeSceneObject,
  encodeDeltaBody,
  packSceneObject,
  sceneObjectPath,
  type PresenceRecord,
  type RoomElementRecord,
  type RoomSessionRecord,
  type SceneDeltaBody,
  type SceneHead,
  type SceneObject,
  type SceneVersion,
} from '../../apps/whiteboard/src/features/board-core/format'
import { winsOver, type VersionStamp } from '../../apps/whiteboard/src/features/board-core/merge'
import { decodeDeltas } from '../../apps/whiteboard/src/features/board-core/scene-deltas'
import type { RoomTransport } from '../../apps/whiteboard/src/features/board-core/room-transport'

/** The compactor's merge module (functions/src/v2/merge.ts), loaded untyped like deltas.test.ts does. */
export const serverMerge = async (): Promise<{
  foldDeltas: (base: unknown, deltas: unknown[], nowMs: number) => unknown
}> => import(serverModule('merge'))
/** The server format module (functions/src/v2/format.ts): the head's `foldedDeltaDigest`. */
export const serverFormat = async (): Promise<{ foldedDeltaDigest: (ids: readonly string[]) => string }> =>
  import(serverModule('format'))
const serverModule = (name: string) =>
  pathToFileURL(join(fileURLToPath(new URL('../..', import.meta.url)), `functions/src/v2/${name}.ts`)).href

export const sdkError = (code: string) => Object.assign(new Error(code), { code })

export function el(id: string, version = 1, versionNonce = 1, extra: Record<string, unknown> = {}) {
  return {
    id,
    type: 'rectangle',
    x: 0,
    y: 0,
    width: 10,
    height: 10,
    version,
    versionNonce,
    isDeleted: false,
    updated: Date.now(),
    ...extra,
  }
}
export type El = ReturnType<typeof el>

export async function waitFor(condition: () => boolean, timeoutMs = 3000, label = 'condition'): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}
export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export class MemoryCloudBackend implements CloudBackend {
  heads = new Map<string, SceneHead>()
  objects = new Map<string, Uint8Array>()
  /** The content type each object was uploaded with. */
  contentTypes = new Map<string, string>()
  versions = new Map<string, SceneVersion[]>()
  watchers = new Map<string, Set<(head: SceneHead | null) => void>>()
  calls = { put: 0, commit: 0, delete: 0, exists: 0, get: 0, readHead: 0, createDelta: 0, readDelta: 0 }
  offline = false
  deny = false
  /** Apply the next N commits but throw as if the reply was lost (B17). */
  loseReplies = 0
  /** Fail the next N commits before applying them. */
  failCommits = 0
  /**
   * Like Firestore rules re-checking the CAS against the live head: a commit whose base is stale
   * fails with permission-denied instead of returning the newer head.
   */
  denyStaleCommits = false
  /** Scene/file downloads fail as a blocked Storage request does (the SDK gives up retrying). */
  failObjectGets = false
  /** The next N server head reads answer this stale head (a read served from a lagging listener). */
  staleHeadReads: { head: SceneHead | null; count: number } | null = null
  /** Holds commits until released (to test in-flight races). */
  commitGate: Promise<void> | null = null
  currentUid: string | null = 'user-a'
  /** Pending delta documents per board (delta saves), and their listeners. */
  deltas = new Map<string, Map<string, SceneDeltaRecord>>()
  deltaWatchers = new Map<string, Set<(changes: DeltaChanges) => void>>()
  /** Complete delta list reads (`listDeltas`). */
  deltaReads = 0
  /** The next N delta list reads fail as a dropped connection does. */
  failDeltaReads = 0
  private deltaClock = 1_000_000
  /** Apply the next N delta creates but throw as if the reply was lost (B17). */
  loseDeltaReplies = 0
  /** Fail the next N delta creates before applying them. */
  failDeltaCreates = 0
  /** Holds delta creates until released (to test in-flight edits). */
  deltaGate: Promise<void> | null = null

  uid() {
    return this.currentUid
  }
  private check() {
    if (this.offline) throw sdkError('unavailable')
    if (this.deny) throw sdkError('permission-denied')
  }
  async readHead(boardId: string, source: 'server' | 'default' | 'fresh' = 'server') {
    this.calls.readHead++
    this.check()
    // A 'fresh' (transaction) read is strongly consistent; only listener-servable reads go stale.
    if (source !== 'fresh' && this.staleHeadReads && this.staleHeadReads.count > 0) {
      this.staleHeadReads.count--
      return structuredClone(this.staleHeadReads.head)
    }
    const head = this.heads.get(boardId)
    return head ? structuredClone(head) : null
  }
  watchHead(boardId: string, onHead: (head: SceneHead | null) => void) {
    const set = this.watchers.get(boardId) ?? new Set()
    set.add(onHead)
    this.watchers.set(boardId, set)
    // Like onSnapshot: the first event is the current head (null when there is none).
    const current = this.heads.get(boardId) ?? null
    queueMicrotask(() => set.has(onHead) && onHead(structuredClone(current)))
    return () => set.delete(onHead)
  }
  async commitHead(boardId: string, baseRevision: number | null, write: HeadWrite): Promise<CommitOutcome> {
    this.calls.commit++
    if (this.commitGate !== null) await this.commitGate
    this.check()
    if (this.failCommits > 0) {
      this.failCommits--
      throw sdkError('unavailable')
    }
    const current = this.heads.get(boardId) ?? null
    if ((current?.revision ?? null) !== baseRevision) {
      if (this.denyStaleCommits) throw sdkError('permission-denied')
      return { ok: false, current: current ? structuredClone(current) : null }
    }
    const head: SceneHead = {
      formatVersion: write.formatVersion ?? 3, // as FirebaseCloudBackend (HEAD_WRITE_FORMAT_VERSION)
      ownerId: current?.ownerId ?? write.ownerId,
      projectId: current?.projectId ?? write.projectId,
      revision: (baseRevision ?? 0) + 1,
      objectPath: write.objectPath,
      sha256: write.sha256,
      sizeBytes: write.sizeBytes,
      elementCount: write.elementCount,
      updatedAt: Date.now(),
      updatedBy: this.currentUid!,
      reason: write.reason,
      label: write.label,
      foldedCount: 0,
      foldedThrough: null,
      foldedDigest: null,
    }
    this.heads.set(boardId, head)
    if (current) {
      // Simplified trigger: keep every previous object as a version.
      const list = this.versions.get(boardId) ?? []
      list.unshift({
        revision: current.revision,
        objectPath: current.objectPath,
        createdAt: Date.now(),
        createdBy: current.updatedBy,
        elementCount: current.elementCount,
        sizeBytes: current.sizeBytes,
        reason: write.reason === 'edit' ? current.reason : write.reason,
        label: write.label,
        expiresAt: null,
      })
      this.versions.set(boardId, list)
    }
    queueMicrotask(() => this.watchers.get(boardId)?.forEach((listener) => listener(structuredClone(head))))
    if (this.loseReplies > 0) {
      this.loseReplies--
      throw sdkError('unavailable')
    }
    return { ok: true, head: structuredClone(head) }
  }
  async putObject(path: string, bytes: Uint8Array, contentType = '') {
    this.calls.put++
    this.check()
    this.objects.set(path, bytes)
    this.contentTypes.set(path, contentType)
  }
  async getObject(path: string) {
    this.calls.get++
    this.check()
    if (this.failObjectGets) throw sdkError('storage/retry-limit-exceeded')
    const bytes = this.objects.get(path)
    if (!bytes) throw sdkError('storage/object-not-found')
    return bytes
  }
  async deleteObject(path: string) {
    this.calls.delete++
    this.objects.delete(path)
  }
  async objectExists(path: string) {
    this.calls.exists++
    this.check()
    return this.objects.has(path)
  }
  async listVersions(boardId: string, options: { limit: number; beforeRevision: number | null }) {
    this.check()
    return (this.versions.get(boardId) ?? [])
      .filter((version) => options.beforeRevision == null || version.revision < options.beforeRevision)
      .slice(0, options.limit)
  }
  async readVersion(boardId: string, revision: number) {
    this.check()
    return (this.versions.get(boardId) ?? []).find((version) => version.revision === revision) ?? null
  }
  sceneObjectCount(boardId: string) {
    return [...this.objects.keys()].filter((key) => key.startsWith(`boards/${boardId}/scenes/`)).length
  }

  // ---- Delta saves ----

  async listDeltas(boardId: string) {
    this.deltaReads++
    this.check()
    if (this.failDeltaReads > 0) {
      this.failDeltaReads--
      throw sdkError('unavailable')
    }
    if (!this.heads.has(boardId)) throw sdkError('permission-denied') // the rules read the head
    return this.sortedDeltas(boardId).map((record) => structuredClone(record))
  }
  /** Listeners denied because the board had no head (the rules read it); a denied listener ends. */
  deniedDeltaWatches = 0
  watchDeltas(boardId: string, onChanges: (changes: DeltaChanges) => void, onError: (error: unknown) => void) {
    if (!this.heads.has(boardId)) {
      this.deniedDeltaWatches++
      queueMicrotask(() => onError(sdkError('permission-denied')))
      return () => {}
    }
    const set = this.deltaWatchers.get(boardId) ?? new Set()
    set.add(onChanges)
    this.deltaWatchers.set(boardId, set)
    // Like onSnapshot: the first event carries every current delta.
    const current = this.sortedDeltas(boardId).map((record) => structuredClone(record))
    queueMicrotask(() => current.length && set.has(onChanges) && onChanges({ added: current, removed: [] }))
    return () => set.delete(onChanges)
  }
  private sortedDeltas(boardId: string) {
    return [...(this.deltas.get(boardId)?.values() ?? [])].sort((a, b) =>
      a.createdAt === b.createdAt ? Number(a.id > b.id) - Number(a.id < b.id) : a.createdAt - b.createdAt,
    )
  }
  private notifyDeltas(boardId: string, changes: DeltaChanges) {
    queueMicrotask(() => this.deltaWatchers.get(boardId)?.forEach((listener) => listener(structuredClone(changes))))
  }
  /** Writes a delta document as the Admin SDK (or, later, a client) would; createdAt increases by default. */
  async putDelta(
    boardId: string,
    id: string,
    body: Partial<SceneDeltaBody> & Pick<SceneDeltaBody, 'elements'>,
    options: { createdAt?: number; createdBy?: string; notify?: boolean; raw?: Uint8Array } = {},
  ) {
    const bytes = options.raw ?? (await encodeDeltaBody({ files: {}, fileIds: [], ...body }))
    const record: SceneDeltaRecord = {
      id,
      baseRevision: this.heads.get(boardId)?.revision ?? 0,
      body: bytes,
      sizeBytes: bytes.byteLength,
      elementCount: body.elements.length,
      createdAt: options.createdAt ?? ++this.deltaClock,
      createdBy: options.createdBy ?? 'user-delta',
    }
    const board = this.deltas.get(boardId) ?? new Map<string, SceneDeltaRecord>()
    board.set(id, record)
    this.deltas.set(boardId, board)
    if (options.notify !== false) this.notifyDeltas(boardId, { added: [structuredClone(record)], removed: [] })
    return record
  }
  /** A client delta save, checked as the rules do: needs a head, a fresh id; createdBy is the caller. */
  async createDelta(boardId: string, deltaId: string, delta: DeltaWrite) {
    this.calls.createDelta++
    if (this.deltaGate !== null) await this.deltaGate
    this.check()
    if (this.failDeltaCreates > 0) {
      this.failDeltaCreates--
      throw sdkError('unavailable')
    }
    if (!this.heads.has(boardId) || this.deltas.get(boardId)?.has(deltaId)) throw sdkError('permission-denied')
    if (delta.body.byteLength > MAX_DELTA_BODY_BYTES) throw sdkError('permission-denied')
    const record = await this.putDelta(boardId, deltaId, { elements: [] }, { raw: delta.body, createdBy: this.currentUid! })
    record.baseRevision = delta.baseRevision
    record.elementCount = delta.elementCount
    if (this.loseDeltaReplies > 0) {
      this.loseDeltaReplies--
      throw sdkError('unavailable')
    }
  }
  async readDelta(boardId: string, deltaId: string) {
    this.calls.readDelta++
    this.check()
    const record = this.deltas.get(boardId)?.get(deltaId)
    return record ? structuredClone(record) : null
  }
  /** Delta documents written by clients (createdBy set), oldest first, decoded. */
  async clientDeltas(boardId: string) {
    return decodeDeltas(this.sortedDeltas(boardId).filter((record) => record.createdBy !== 'user-delta'))
  }

  /** Deletes delta documents (what compaction does after its head commit). */
  deleteDeltas(boardId: string, ids: string[]) {
    const board = this.deltas.get(boardId)
    for (const id of ids) board?.delete(id)
    this.notifyDeltas(boardId, { added: [], removed: ids })
  }
  /**
   * Server compaction (functions/src/v2/compact.ts, with the server's own fold): folds the oldest
   * pending deltas (at most `limit`) into a new base, tombstones pruned at `nowMs`, commits it with
   * reason `compact` (foldedCount, foldedThrough, foldedDigest; `digest: false` writes none, as an older
   * compactor did) and, unless `keepDeltas`, deletes exactly the folded deltas.
   */
  async compact(
    boardId: string,
    options: { keepDeltas?: boolean; limit?: number; nowMs?: number; digest?: boolean } = {},
  ) {
    const head = this.heads.get(boardId)!
    const records = this.sortedDeltas(boardId).slice(0, options.limit ?? 500)
    const base = await decodeSceneObject(this.objects.get(head.objectPath)!)
    const server = await serverMerge()
    const deltas = (await decodeDeltas(records)).map((delta) => ({ ...delta, createdAtMs: delta.createdAt }))
    const folded = server.foldDeltas(base, deltas, options.nowMs ?? Date.now()) as SceneObject
    const encoded = await packSceneObject(folded)
    const path = sceneObjectPath(boardId, head.revision + 1, crypto.randomUUID())
    this.objects.set(path, encoded.bytes)
    const next: SceneHead = {
      ...head,
      revision: head.revision + 1,
      objectPath: path,
      sha256: encoded.sha256,
      sizeBytes: encoded.sizeBytes,
      elementCount: encoded.elementCount,
      updatedAt: Date.now(),
      reason: 'compact',
      label: null,
      foldedCount: records.length,
      foldedThrough: records.at(-1)?.createdAt ?? null,
      foldedDigest:
        options.digest === false
          ? null
          : (await serverFormat()).foldedDeltaDigest(records.map((record) => record.id)),
    }
    this.heads.set(boardId, next)
    // As the checkpoint trigger may (reason compact is treated like edit): keep the previous base.
    const list = this.versions.get(boardId) ?? []
    list.unshift({
      revision: head.revision,
      objectPath: head.objectPath,
      createdAt: Date.now(),
      createdBy: head.updatedBy,
      elementCount: head.elementCount,
      sizeBytes: head.sizeBytes,
      reason: head.reason,
      label: null,
      expiresAt: null,
    })
    this.versions.set(boardId, list)
    queueMicrotask(() => this.watchers.get(boardId)?.forEach((listener) => listener(structuredClone(next))))
    if (!options.keepDeltas)
      this.deleteDeltas(
        boardId,
        records.map((record) => record.id),
      )
    return next
  }
}

/** Shared in-memory "RTDB" for fake room transports. */
export class FakeRoomServer {
  sessions = new Map<string, RoomSessionRecord>()
  elements = new Map<string, RoomElementRecord>()
  presence = new Map<string, PresenceRecord>()
  transports = new Set<FakeRoomTransport>()
  /** When true, element events are queued until `deliver()` (out-of-order tests). */
  manualDelivery = false
  queue: Array<() => void> = []

  emit(fn: () => void) {
    if (this.manualDelivery) this.queue.push(fn)
    else queueMicrotask(fn)
  }
  deliver(order: 'fifo' | 'lifo' = 'fifo') {
    const items = this.queue.splice(0)
    if (order === 'lifo') items.reverse()
    for (const item of items) item()
  }
  notifySessions() {
    const snapshot = Object.fromEntries(this.sessions)
    for (const transport of this.transports)
      for (const listener of transport.sessionListeners) queueMicrotask(() => listener({ ...snapshot }))
  }
  notifyPresence() {
    const snapshot = Object.fromEntries(this.presence)
    for (const transport of this.transports)
      for (const listener of transport.presenceListeners) queueMicrotask(() => listener({ ...snapshot }))
  }
}

let sessionCounter = 0

export class FakeRoomTransport implements RoomTransport {
  readonly sessionId = `session-${++sessionCounter}`
  sessionListeners = new Set<(sessions: Record<string, RoomSessionRecord>) => void>()
  elementListeners = new Set<(id: string, record: RoomElementRecord) => void>()
  presenceListeners = new Set<(records: Record<string, PresenceRecord>) => void>()
  connectedListeners = new Set<(connected: boolean) => void>()
  writes: Array<{ id: string; record: RoomElementRecord; committed: boolean }> = []
  presenceWrites: PresenceRecord[] = []

  constructor(
    readonly server: FakeRoomServer,
    private readonly uidValue = 'user-a',
  ) {
    server.transports.add(this)
  }
  uid() {
    return this.uidValue
  }
  activeListeners() {
    return {
      sessions: this.sessionListeners.size,
      elements: this.elementListeners.size,
      presence: this.presenceListeners.size,
      connected: this.connectedListeners.size,
    }
  }
  async joinSession(record: RoomSessionRecord) {
    this.server.sessions.set(this.sessionId, record)
    this.server.notifySessions()
  }
  async leaveSession() {
    this.server.sessions.delete(this.sessionId)
    this.server.presence.delete(this.sessionId)
    this.server.notifySessions()
    this.server.notifyPresence()
  }
  /** Simulates a dropped socket: onDisconnect fires server-side. */
  disconnect() {
    this.server.sessions.delete(this.sessionId)
    this.server.presence.delete(this.sessionId)
    this.server.notifySessions()
    for (const listener of this.connectedListeners) listener(false)
  }
  reconnect() {
    for (const listener of this.connectedListeners) listener(true)
  }
  watchSessions(listener: (sessions: Record<string, RoomSessionRecord>) => void) {
    this.sessionListeners.add(listener)
    queueMicrotask(() => listener(Object.fromEntries(this.server.sessions)))
    return () => this.sessionListeners.delete(listener)
  }
  watchConnected(listener: (connected: boolean) => void) {
    this.connectedListeners.add(listener)
    queueMicrotask(() => listener(true))
    return () => this.connectedListeners.delete(listener)
  }
  async readElementsOnce() {
    return Object.fromEntries(this.server.elements)
  }
  watchElements(listener: (id: string, record: RoomElementRecord) => void) {
    this.elementListeners.add(listener)
    for (const [id, record] of this.server.elements) queueMicrotask(() => listener(id, record))
    return () => this.elementListeners.delete(listener)
  }
  async writeElement(id: string, record: RoomElementRecord) {
    const current = this.server.elements.get(id)
    const committed = !current || winsOver(record, current)
    this.writes.push({ id, record, committed })
    if (!committed) return false
    this.server.elements.set(id, record)
    for (const transport of this.server.transports)
      for (const listener of transport.elementListeners) this.server.emit(() => listener(id, record))
    return true
  }
  async removeElementIfPersisted(id: string, persisted: VersionStamp) {
    const current = this.server.elements.get(id)
    if (!current) return true
    if (winsOver(current, persisted)) return false
    this.server.elements.delete(id)
    return true
  }
  async publishPresence(record: PresenceRecord) {
    this.presenceWrites.push(record)
    this.server.presence.set(this.sessionId, record)
    this.server.notifyPresence()
  }
  async removePresence() {
    this.server.presence.delete(this.sessionId)
    this.server.notifyPresence()
  }
  watchPresence(listener: (records: Record<string, PresenceRecord>) => void) {
    this.presenceListeners.add(listener)
    queueMicrotask(() => listener(Object.fromEntries(this.server.presence)))
    return () => this.presenceListeners.delete(listener)
  }
}

export const manualActivity = () => {
  const listeners = new Set<(state: 'active' | 'inactive') => void>()
  return {
    subscribe(listener: (state: 'active' | 'inactive') => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    emit(state: 'active' | 'inactive') {
      for (const listener of listeners) listener(state)
    },
  }
}
