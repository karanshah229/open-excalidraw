// In-memory fakes for the v2 board-core ports (CloudBackend, RoomTransport).
import type {
  CloudBackend,
  CommitOutcome,
  HeadWrite,
} from '../../apps/whiteboard/src/features/board-core/cloud-backend'
import type {
  PresenceRecord,
  RoomElementRecord,
  RoomSessionRecord,
  SceneHead,
  SceneVersion,
} from '../../apps/whiteboard/src/features/board-core/format'
import { winsOver, type VersionStamp } from '../../apps/whiteboard/src/features/board-core/merge'
import type { RoomTransport } from '../../apps/whiteboard/src/features/board-core/room-transport'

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
  versions = new Map<string, SceneVersion[]>()
  watchers = new Map<string, Set<(head: SceneHead | null) => void>>()
  calls = { put: 0, commit: 0, delete: 0, exists: 0, get: 0, readHead: 0 }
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
      formatVersion: 2,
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
  async putObject(path: string, bytes: Uint8Array) {
    this.calls.put++
    this.check()
    this.objects.set(path, bytes)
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
