// Storage records of the local board history and the pure rules that build them. The
// IndexedDB side is in history-database.ts; the stores using these are history-outbox.ts and
// board-history.ts.
import type { BoardDocument, BoardScene } from './index'
import type { BoardNotes, HistoryOutboxEntry, HistorySaveOptions, LocalBoardVersion } from './history-types'
import { mergeBoardScenes } from './scene-merge'

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000
const CHUNK_CHARACTERS = 64 * 1024
const PAGE_RECORDS = 128

export type Current = {
  key: string
  identity: string
  boardId: string
  document: BoardDocument
  notes: BoardNotes
  headVersionId: string
  branchId: string
  generation: number
  fence: number
  sequence: number
  contentDigest: string
  restoring: boolean
}
export type StoredVersion = LocalBoardVersion & {
  key: string
  identity: string
  document: Omit<BoardDocument, 'scene'>
  pageIds: string[]
  importPublication?: HistoryOutboxEntry['importPublication']
}
export type StoredOutbox = HistoryOutboxEntry & { key: string }
export type Payload = { key: string; identity: string; text: string }
export type RecordPayload = { kind: 'header' | 'element' | 'file' | 'notes'; value: unknown; id?: string }
export type LineageOptions = { generation: number; restoreFence: number; currentVersionId: string; cloudRevisionId?: string }

export function request<T>(value: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    value.onsuccess = () => resolve(value.result)
    value.onerror = () => reject(value.error ?? new Error('HISTORY_REQUEST_FAILED'))
  })
}

export function key(identity: string, ...parts: string[]): string {
  return JSON.stringify([identity, ...parts])
}

/** UTF-16 code-unit order, the default sort order: stored digests depend on it. Keys are unique. */
const byCodeUnit = (a: string, b: string) => (a < b ? -1 : 1)

/** Stable JSON ordering makes identity independent of object insertion order. */
export function stable(value: unknown): string {
  return JSON.stringify(value, (_name, item) => {
    if (item && typeof item === 'object' && !Array.isArray(item))
      return Object.fromEntries(Object.keys(item).sort(byCodeUnit).map((name) => [name, item[name]]))
    return item
  })
}

export async function digest(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

export const contentDigestOf = (name: string, scene: BoardScene, notes: BoardNotes) => digest(stable({ name, scene, notes }))

const isHighSurrogate = (unit: string) => unit >= '\ud800' && unit <= '\udbff'

function records(document: BoardDocument, notes: BoardNotes): RecordPayload[] {
  const { elements, files, ...header } = document.scene
  const byId = ([a]: [string, unknown], [b]: [string, unknown]) => a.localeCompare(b)
  return [
    { kind: 'header', value: { ...header, ...(files ? { files: {} } : {}) } },
    ...elements.map((value) => ({ kind: 'element' as const, value })),
    ...Object.entries(files ?? {}).sort(byId).map(([id, value]) => ({ kind: 'file' as const, id, value })),
    ...Object.entries(notes).sort(byId).map(([id, text]) => ({ kind: 'notes' as const, id, value: text })),
  ]
}

/** Splits one record into content-addressed blocks, never between the halves of a surrogate pair. */
async function chunk(identity: string, text: string, payloads: Map<string, Payload>): Promise<string[]> {
  const ids: string[] = []
  for (let offset = 0; offset < text.length; ) {
    let end = Math.min(text.length, offset + CHUNK_CHARACTERS)
    // UTF-8 hashing must never normalize a split surrogate into U+FFFD.
    if (end < text.length && isHighSurrogate(text[end - 1])) end--
    const block = text.slice(offset, end)
    const id = await digest(block)
    payloads.set(id, { key: key(identity, id), identity, text: block })
    ids.push(id)
    offset = end
  }
  return ids
}

/** Content-addressed payloads of a document: record blocks plus pages listing each record's blocks. */
export async function pack(identity: string, document: BoardDocument, notes: BoardNotes) {
  const payloads = new Map<string, Payload>()
  const recordChunks: string[][] = []
  for (const record of records(document, notes)) recordChunks.push(await chunk(identity, stable(record), payloads))
  const pageIds: string[] = []
  for (let offset = 0; offset < recordChunks.length; offset += PAGE_RECORDS) {
    const text = stable(recordChunks.slice(offset, offset + PAGE_RECORDS))
    const id = await digest(text)
    payloads.set(id, { key: key(identity, id), identity, text })
    pageIds.push(id)
  }
  return { payloads, pageIds, contentDigest: await contentDigestOf(document.name, document.scene, notes) }
}
export type Packed = Awaited<ReturnType<typeof pack>>

/** Adds one unpacked record to the scene and notes being rebuilt. */
export function applyRecord(content: { scene: BoardScene; notes: BoardNotes }, record: RecordPayload) {
  switch (record.kind) {
    case 'header':
      Object.assign(content.scene, record.value)
      break
    case 'element':
      content.scene.elements.push(record.value as Record<string, unknown>)
      break
    case 'file':
      ;(content.scene.files ??= {})[record.id!] = record.value as NonNullable<BoardScene['files']>[string]
      break
    case 'notes':
      if (record.id) content.notes[record.id] = record.value as string
      else content.notes = record.value as BoardNotes
      break
  }
}

/** Every block id a page lists. */
export function pageBlockIds(page: Payload): string[] {
  return (JSON.parse(page.text) as string[][]).flat()
}

type VersionLineage = Pick<StoredVersion, 'generation' | 'branchId' | 'branchSequence' | 'parentLocalVersionId'> &
  Partial<Pick<StoredVersion, 'sourceBaseVersionId'>>

/** A new current version record; `lineage` keys keep their order (and presence) in the record. */
export function newVersion(input: {
  identity: string
  document: BoardDocument
  metadata?: StoredVersion['document']
  now: number
  lineage: VersionLineage
  packed: Packed
  uploadStatus: StoredVersion['uploadStatus']
  reason: StoredVersion['reason']
}): StoredVersion {
  const { identity, document, now, packed } = input
  const { scene: _scene, ...metadata } = document
  const id = crypto.randomUUID()
  return {
    key: key(identity, document.id, id),
    identity,
    localVersionId: id,
    boardId: document.id,
    name: document.name,
    capturedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + RETENTION_MS).toISOString(),
    ...input.lineage,
    contentDigest: packed.contentDigest,
    uploadStatus: input.uploadStatus,
    reason: input.reason,
    isCurrent: true,
    active: true,
    document: input.metadata ?? metadata,
    pageIds: packed.pageIds,
  }
}

/** Past retention and not the head: no longer readable. */
export const isExpired = (version: StoredVersion, current: Current | undefined, now: number) =>
  version.localVersionId !== current?.headVersionId && Date.parse(version.expiresAt) <= now

/** The head, or within retention: listed in the history. */
export const isRetained = (version: StoredVersion, current: Current | undefined, now: number) =>
  version.localVersionId === current?.headVersionId || Date.parse(version.expiresAt) > now

/** Nothing changed the board since `previous` was read (compare-and-retry). */
export function isSameHead(actual: Current | undefined, previous: Current | undefined) {
  return (
    actual?.headVersionId === previous?.headVersionId &&
    actual?.document.revision === previous?.document.revision &&
    actual?.fence === previous?.fence &&
    actual?.restoring === previous?.restoring
  )
}

// ---------------------------------------------------------------------------------------------
// Save rules

export function assertSavable(previous: Current | undefined, document: BoardDocument, options: HistorySaveOptions) {
  if (previous?.restoring) throw new Error('BOARD_RESTORE_IN_PROGRESS')
  if (previous && !previous.document.active) throw new Error('Board was deleted.')
  if (document.cloudScenePending || previous?.document.cloudScenePending)
    throw new Error('Load the complete board before saving.')
  if (previous && (document.cloudGeneration ?? 1) !== (previous.document.cloudGeneration ?? 1))
    throw new Error('BOARD_GENERATION_CONFLICT')
  if (options.expectedFence !== undefined && options.expectedFence !== (previous?.fence ?? 0))
    throw new Error('BOARD_RESTORE_FENCE_CONFLICT')
}

function savedSyncState(base: BoardDocument | undefined, cloudBaseline: boolean) {
  if (base?.syncStatus === 'sync-blocked' || base?.syncStatus === 'conflict')
    return { syncStatus: base.syncStatus, syncAttempts: base.syncAttempts, lastSyncError: base.lastSyncError }
  return { syncStatus: cloudBaseline ? ('synced' as const) : ('local-only' as const), syncAttempts: 0, lastSyncError: null }
}

/** The document a save commits: a stale save merges onto newer content; cloud lineage fields are kept. */
export function savedDocument(
  previous: Current | undefined,
  document: BoardDocument,
  options: HistorySaveOptions,
  cloudBaseline: boolean,
  now: number,
): BoardDocument {
  const base = previous?.document
  const stale = base !== undefined && document.revision < base.revision
  const sync = savedSyncState(base, cloudBaseline)
  return {
    ...base,
    ...document,
    scene: stale ? mergeBoardScenes(document.scene, base.scene) : document.scene,
    name: stale && !options.changedFields?.name ? base.name : document.name,
    cloudRevisionId: base?.cloudRevisionId ?? document.cloudRevisionId,
    cloudGeneration: base?.cloudGeneration ?? document.cloudGeneration,
    cloudVersionId: base?.cloudVersionId ?? document.cloudVersionId,
    cloudRestoreFence: base?.cloudRestoreFence ?? document.cloudRestoreFence,
    cloudNameRevision: base?.cloudNameRevision ?? document.cloudNameRevision,
    revision: Math.max(base?.revision ?? -1, document.revision) + 1,
    baseRevision: base?.baseRevision ?? document.baseRevision,
    syncStatus: sync.syncStatus,
    updatedAt: new Date(now).toISOString(),
    syncAttempts: sync.syncAttempts,
    nextSyncAt: null,
    lastSyncError: sync.lastSyncError,
  }
}

/** Notes a save commits: `changedFields.notes` limits the change to those slides. */
export function savedNotes(previous: Current | undefined, options: HistorySaveOptions): BoardNotes {
  const changed = options.changedFields?.notes
  if (!options.notes || !changed) return options.notes ?? previous?.notes ?? {}
  const notes = { ...previous?.notes }
  for (const slideId of changed) {
    if (Object.hasOwn(options.notes, slideId)) notes[slideId] = options.notes[slideId]
    else delete notes[slideId]
  }
  return notes
}

function detectChangedFields(previous: Current | undefined, saved: BoardDocument, notes: BoardNotes) {
  const slides = new Set([...Object.keys(previous?.notes ?? {}), ...Object.keys(notes)])
  return {
    scene: !previous || stable(previous.document.scene) !== stable(saved.scene),
    name: !previous || previous.document.name !== saved.name,
    notes: [...slides].filter((slideId) => previous?.notes[slideId] !== notes[slideId]),
  }
}

export type SavePlan = {
  identity: string
  document: BoardDocument
  options: HistorySaveOptions
  previous: Current | undefined
  saved: BoardDocument
  notes: BoardNotes
  packed: Packed
  version: StoredVersion
  cloudBaseline: boolean
}

export function saveOutboxEntry(plan: SavePlan): StoredOutbox {
  const { identity, document, options, previous, saved, notes, version } = plan
  const id = version.localVersionId
  return {
    key: version.key,
    identity,
    boardId: saved.id,
    localVersionId: id,
    mutationId: id,
    captureMutationId: id,
    headMutationId: crypto.randomUUID(),
    sourceBaseVersionId: options.sourceBaseVersionId ?? saved.cloudVersionId,
    generation: version.generation,
    expectedFence: previous?.fence ?? saved.cloudRestoreFence ?? 0,
    branchId: version.branchId,
    publicationIntent: 'head',
    changedFields: options.changedFields ?? detectChangedFields(previous, saved, notes),
    fieldBases: options.fieldBases ?? { nameRevision: previous?.document.cloudNameRevision ?? document.cloudNameRevision },
    retryState: 'pending',
  }
}

export function savedCurrent(plan: SavePlan): Current {
  const { identity, saved, notes, version, previous, packed } = plan
  return {
    key: key(identity, saved.id),
    identity,
    boardId: saved.id,
    document: saved,
    notes,
    headVersionId: version.localVersionId,
    branchId: version.branchId,
    generation: version.generation,
    fence: previous?.fence ?? saved.cloudRestoreFence ?? 0,
    sequence: version.branchSequence,
    contentDigest: packed.contentDigest,
    restoring: false,
  }
}

// ---------------------------------------------------------------------------------------------
// Lineage rules

/** A board already bound to cloud generation `options.generation` and its restore fence. */
export function assertCurrentLineage(current: Current, options: LineageOptions) {
  if (current.generation !== options.generation || current.document.cloudGeneration !== options.generation)
    throw new Error('BOARD_GENERATION_CONFLICT')
  if (current.fence !== options.restoreFence) throw new Error('BOARD_RESTORE_FENCE_CONFLICT')
}

export function assertOutboxLineage(entries: StoredOutbox[], options: LineageOptions) {
  if (entries.some((entry) => entry.generation !== options.generation)) throw new Error('BOARD_GENERATION_CONFLICT')
  if (entries.some((entry) => entry.expectedFence !== options.restoreFence)) throw new Error('BOARD_RESTORE_FENCE_CONFLICT')
}

/** A capture made before lineage binding: no base, receipt or import, in the bound generation and fence. */
export function isUnboundCapture(entry: StoredOutbox, boardId: string, options: LineageOptions) {
  return (
    entry.boardId === boardId &&
    !entry.sourceBaseVersionId &&
    !entry.receipt &&
    !entry.importPublication &&
    entry.generation === options.generation &&
    entry.expectedFence === options.restoreFence
  )
}

export function isUnboundVersion(version: StoredVersion | undefined, options: LineageOptions): version is StoredVersion {
  if (!version?.active || version.receipt || version.importPublication || version.sourceBaseVersionId) return false
  return !version.document.cloudVersionId && version.generation === options.generation
}

/** `parentId` and its ancestors on this board. */
export function ancestorsOf(versions: StoredVersion[], boardId: string, parentId: string | undefined) {
  const keep = new Set<string>()
  let ancestor = parentId
  while (ancestor) {
    keep.add(ancestor)
    const id = ancestor
    ancestor = versions.find((item) => item.localVersionId === id && item.boardId === boardId)?.parentLocalVersionId
  }
  return keep
}
