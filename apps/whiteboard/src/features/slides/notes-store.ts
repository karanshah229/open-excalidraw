import { boardHistoryStore } from '@agentic-whiteboard/storage'
import { historyEditingState, assertHistoryMutationAllowed } from '../history/history-editing-gate'
import { projectCall } from '../sharing/project-service'
import { isBoardCoreV2 } from '../board-core/core-flag'

export const MAX_NOTE_LENGTH = 20000
export type NoteDraft = { key: string; text: string; revision: number; dirty: boolean; mutationId: string; generation?: number }
export type RemoteNote = { text: string; revision: number; conflict: boolean; updatedAt: string | null }
let database: Promise<IDBDatabase> | undefined
function openDatabase() {
  return (database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('agentic-whiteboard:slide-notes', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('notes', { keyPath: 'key' })
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => {
      database = undefined
      reject(request.error)
    }
  }))
}
export function noteKey(identity: string, boardId: string, slideId: string) {
  return `${identity}:${boardId}:${slideId}`
}
export async function readNoteDraft(key: string): Promise<NoteDraft | undefined> {
  const db = await openDatabase()
  return new Promise((resolve, reject) => {
    const request = db.transaction('notes').objectStore('notes').get(key)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}
export async function writeNoteDraft(draft: NoteDraft, expectedEpoch?: number) {
  const boardId = draft.key.split(':')[1]
  const epoch = historyEditingState(boardId).epoch
  assertHistoryMutationAllowed(boardId, expectedEpoch)
  if (draft.generation !== undefined && historyEditingState(boardId).generation !== undefined && draft.generation !== historyEditingState(boardId).generation) throw new Error('BOARD_GENERATION_CONFLICT')
  const db = await openDatabase()
  assertHistoryMutationAllowed(boardId, epoch)
  return new Promise<void>((resolve, reject) => {
    const transaction = db.transaction('notes', 'readwrite')
    transaction.objectStore('notes').put(draft)
    transaction.oncomplete = () => resolve()
    transaction.onerror = transaction.onabort = () => reject(transaction.error)
  })
}
/** Acknowledgement cannot replace typing done while the network request was pending. */
export async function acknowledgeNote(draft: NoteDraft, remote: RemoteNote): Promise<NoteDraft> {
  const boardId = draft.key.split(':')[1]
  const epoch = historyEditingState(boardId).epoch
  assertHistoryMutationAllowed(boardId)
  const db = await openDatabase()
  assertHistoryMutationAllowed(boardId, epoch)
  return new Promise((resolve, reject) => {
    const transaction = db.transaction('notes', 'readwrite'),
      store = transaction.objectStore('notes')
    let next: NoteDraft
    const request = store.get(draft.key)
    request.onsuccess = () => {
      const latest: NoteDraft = request.result ?? draft
      next =
        latest.mutationId === draft.mutationId
          ? { ...latest, text: remote.text, revision: remote.revision, dirty: false }
          : { ...latest, revision: remote.revision }
      store.put(next)
    }
    transaction.oncomplete = () => resolve(next)
    transaction.onerror = transaction.onabort = () => reject(transaction.error)
  })
}
export function callNote(
  operation: 'read' | 'write',
  boardId: string,
  projectId: string,
  slideId: string,
  draft?: NoteDraft,
) {
  if (operation === 'write') {
    assertHistoryMutationAllowed(boardId)
    const generation = historyEditingState(boardId).generation
    if (generation !== undefined && (draft?.generation ?? 1) !== generation) throw new Error('BOARD_GENERATION_CONFLICT')
  }
  const gate = historyEditingState(boardId)
  return projectCall<RemoteNote>('slideNotes', {
    operation,
    boardId,
    projectId,
    slideId,
    ...(draft ? { text: draft.text, revision: draft.revision, mutationId: draft.mutationId, ...(gate.generation !== undefined ? { generation: gate.generation, expectedFence: gate.restoreFence ?? 0 } : {}) } : {}),
  })
}

/** Notes remain outside elements, including when a slide is duplicated. */
export async function copySlideNotes(
  context: { identity: string; boardId: string; projectId: string; cloud: boolean },
  sourceId: string,
  targetId: string,
) {
  const { identity, boardId, projectId, cloud } = context
  const epoch = historyEditingState(boardId).epoch
  assertHistoryMutationAllowed(boardId)
  const original = await readNoteDraft(noteKey(identity, boardId, sourceId))
  const remote = cloud && navigator.onLine ? await callNote('read', boardId, projectId, sourceId) : undefined
  const text = original?.dirty ? original.text : (remote?.text ?? original?.text)
  if (!text) return
  assertHistoryMutationAllowed(boardId, epoch)
  const draft: NoteDraft = {
    key: noteKey(identity, boardId, targetId),
    text,
    revision: 0,
    dirty: true,
    mutationId: crypto.randomUUID(),
    generation: historyEditingState(boardId).generation,
  }
  await writeNoteDraft(draft, epoch)
  assertHistoryMutationAllowed(boardId, epoch)
  if (isBoardCoreV2) {
    // v2 keeps no v1 local history: notes live in the drafts, the cloud notes store and (local
    // boards) the note log that history previews read.
    if (!cloud) await appendNoteLog(identity, boardId, targetId, text)
  } else {
    const current = await boardHistoryStore.getCommittedContent(boardId)
    if (!current) throw new Error('Load the complete board before copying notes.')
    assertHistoryMutationAllowed(boardId, epoch)
    await boardHistoryStore.saveNotes(boardId, { ...current.notes, [targetId]: text }, { changedFields: { notes: [targetId] }, fieldBases: { notes: { [targetId]: 0 } }, ...(historyEditingState(boardId).restoreFence !== undefined ? { expectedFence: historyEditingState(boardId).restoreFence } : {}) })
    assertHistoryMutationAllowed(boardId, epoch)
    window.dispatchEvent(new CustomEvent('board-history-local-save', { detail: { boardId } }))
  }
  if (cloud && navigator.onLine) {
    const saved = await callNote('write', boardId, projectId, targetId, draft)
    assertHistoryMutationAllowed(boardId, epoch)
    if (saved.conflict) throw new Error('Note copy conflict')
    await acknowledgeNote(draft, saved)
  }
}

/** Compare-and-swap protects typing performed while another client awaits a note write. */
export async function replaceNoteDraft(key: string, expectedMutationId: string | undefined, next: NoteDraft) {
  const db = await openDatabase()
  return new Promise<boolean>((resolve, reject) => {
    const transaction = db.transaction('notes', 'readwrite'),
      store = transaction.objectStore('notes')
    let replaced = false
    const request = store.get(key)
    request.onsuccess = () => {
      const current = request.result as NoteDraft | undefined
      if (current?.mutationId !== expectedMutationId) return
      store.put(next)
      replaced = true
    }
    transaction.oncomplete = () => resolve(replaced)
    transaction.onerror = transaction.onabort = () => reject(transaction.error)
  })
}

/** Include hidden slides: a dirty draft must not escape restore confirmation. */
export async function hasDirtyBoardNotes(identity: string, boardId: string): Promise<boolean> {
  const db = await openDatabase()
  return new Promise((resolve, reject) => {
    const transaction = db.transaction('notes')
    const request = transaction.objectStore('notes').openCursor()
    const prefix = `${identity}:${boardId}:`
    let dirty = false
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) return
      if (cursor.key.toString().startsWith(prefix) && (cursor.value as NoteDraft).dirty) dirty = true
      cursor.continue()
    }
    transaction.oncomplete = () => resolve(dirty)
    transaction.onerror = transaction.onabort = () => reject(transaction.error)
  })
}

/** Called only after complete replacement hydration; old drafts may not survive into the new universe. */
export async function replaceBoardNoteDrafts(identity: string, boardId: string, notes: Record<string, string>, revisions: Record<string, number> = {}) {
  const db = await openDatabase()
  return new Promise<void>((resolve, reject) => {
    const transaction = db.transaction('notes', 'readwrite')
    const store = transaction.objectStore('notes')
    const prefix = `${identity}:${boardId}:`
    const request = store.openCursor()
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) {
        for (const [slideId, text] of Object.entries(notes)) store.put({ key: noteKey(identity, boardId, slideId), text, revision: revisions[slideId] ?? 0, dirty: false, generation: historyEditingState(boardId).generation, mutationId: crypto.randomUUID() } satisfies NoteDraft)
        return
      }
      if (cursor.key.toString().startsWith(prefix)) cursor.delete()
      cursor.continue()
    }
    transaction.oncomplete = () => resolve()
    transaction.onerror = transaction.onabort = () => reject(transaction.error)
  })
}

// ---- v2: notes for history previews ----------------------------------------------------------
// v2 versions are scene objects only. Cloud boards get version notes from the server (the
// checkpoint trigger snapshots them, see functions/src/v2/notes.ts). Local-only boards keep a small
// per-slide log of saved note texts; the notes of a local checkpoint are the newest logged text at
// or before the checkpoint's time (a checkpoint is taken when its scene is replaced, like the
// server snapshot).

const LOG_CAP = 200
const LOG_COALESCE_MS = 30_000
type NoteLog = { key: string; entries: { at: number; text: string }[] }
let logDatabase: Promise<IDBDatabase> | undefined
function openLogDatabase() {
  return (logDatabase ??= new Promise((resolve, reject) => {
    // A separate database, so the drafts database keeps its version for older bundles.
    const request = indexedDB.open('agentic-whiteboard:slide-note-log', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('log', { keyPath: 'key' })
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => {
      logDatabase = undefined
      reject(request.error)
    }
  }))
}

/** Records a saved note text (local-only v2 boards). Edits within 30 s collapse into one entry. */
export async function appendNoteLog(identity: string, boardId: string, slideId: string, text: string, at = Date.now()) {
  const db = await openLogDatabase()
  return new Promise<void>((resolve, reject) => {
    const transaction = db.transaction('log', 'readwrite')
    const store = transaction.objectStore('log')
    const key = noteKey(identity, boardId, slideId)
    const request = store.get(key)
    request.onsuccess = () => {
      const log: NoteLog = request.result ?? { key, entries: [] }
      const last = log.entries.at(-1)
      if (last?.text === text) return
      if (last && at - last.at < LOG_COALESCE_MS) log.entries[log.entries.length - 1] = { at, text }
      else log.entries.push({ at, text })
      if (log.entries.length > LOG_CAP) log.entries.splice(0, log.entries.length - LOG_CAP)
      store.put(log)
    }
    transaction.oncomplete = () => resolve()
    transaction.onerror = transaction.onabort = () => reject(transaction.error)
  })
}

/** Local-only boards: the note text of every slide as it was at `at` (epoch ms). */
export async function readLoggedNotesAt(identity: string, boardId: string, at: number): Promise<Record<string, string>> {
  const db = await openLogDatabase()
  return new Promise((resolve, reject) => {
    const notes: Record<string, string> = {}
    const prefix = `${identity}:${boardId}:`
    const request = db.transaction('log').objectStore('log').openCursor()
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) return resolve(notes)
      if (cursor.key.toString().startsWith(prefix)) {
        const log = cursor.value as NoteLog
        const entry = [...log.entries].reverse().find((item) => item.at <= at)
        if (entry?.text) notes[log.key.slice(prefix.length)] = entry.text
      }
      cursor.continue()
    }
    request.onerror = () => reject(request.error)
  })
}

/** This device's note drafts of a board (`dirtyOnly`: edits the cloud has not confirmed yet). */
export async function readBoardNoteDrafts(identity: string, boardId: string, dirtyOnly = false): Promise<Record<string, string>> {
  const db = await openDatabase()
  return new Promise((resolve, reject) => {
    const notes: Record<string, string> = {}
    const prefix = `${identity}:${boardId}:`
    const request = db.transaction('notes').objectStore('notes').openCursor()
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) return resolve(notes)
      const draft = cursor.value as NoteDraft
      if (cursor.key.toString().startsWith(prefix) && (!dirtyOnly || draft.dirty) && draft.text)
        notes[draft.key.slice(prefix.length)] = draft.text
      cursor.continue()
    }
    request.onerror = () => reject(request.error)
  })
}

export interface BoardNotesContext {
  identity: string
  boardId: string
  projectId: string
  cloud: boolean
}

/** The board's current notes for the history dialog: cloud notes plus this device's unsynced edits. */
export async function readCurrentBoardNotes(context: BoardNotesContext): Promise<Record<string, string>> {
  const { identity, boardId, projectId, cloud } = context
  if (!cloud) return readBoardNoteDrafts(identity, boardId)
  const remote = await projectCall<{ notes: Record<string, string> }>('slideNotes', {
    operation: 'list',
    boardId,
    ...(projectId ? { projectId } : {}),
  })
  return { ...remote.notes, ...(await readBoardNoteDrafts(identity, boardId, true)) }
}

/**
 * v1 parity: restoring a version also restores its speaker notes. Every slide whose current note
 * differs from the version's is written (cloud: a normal revisioned note write; local: the draft
 * and the note log); this device's drafts follow, and open note editors reload.
 */
export async function restoreBoardNotes(context: BoardNotesContext, target: Record<string, string>) {
  const { identity, boardId, projectId, cloud } = context
  const current = await readCurrentBoardNotes(context)
  const slides = [...new Set([...Object.keys(current), ...Object.keys(target)])].filter(
    (slideId) => (current[slideId] ?? '') !== (target[slideId] ?? ''),
  )
  for (const slideId of slides) {
    const key = noteKey(identity, boardId, slideId)
    const text = target[slideId] ?? ''
    let revision = (await readNoteDraft(key))?.revision ?? 0
    if (cloud) {
      const remote = await callNote('read', boardId, projectId, slideId)
      const saved = await callNote('write', boardId, projectId, slideId, {
        key,
        text,
        revision: remote.revision,
        dirty: true,
        mutationId: crypto.randomUUID(),
      })
      if (saved.conflict) continue // changed meanwhile by someone else: their newer note stays
      revision = saved.revision
    } else await appendNoteLog(identity, boardId, slideId, text)
    await writeNoteDraft({ key, text, revision, dirty: false, mutationId: crypto.randomUUID() })
    window.dispatchEvent(new CustomEvent('slide-notes-updated', { detail: { boardId, slideId } }))
  }
}

/** The notes of one v2 history version (cloud: by version id; local: at the checkpoint time). */
export async function readVersionBoardNotes(
  context: BoardNotesContext,
  version: { id: string; createdAt: number },
): Promise<Record<string, string>> {
  const { identity, boardId, projectId, cloud } = context
  if (!cloud) return readLoggedNotesAt(identity, boardId, version.createdAt)
  const result = await projectCall<{ notes: Record<string, string> }>('slideNotes', {
    operation: 'version',
    boardId,
    versionId: version.id,
    ...(projectId ? { projectId } : {}),
  })
  return result.notes ?? {}
}
