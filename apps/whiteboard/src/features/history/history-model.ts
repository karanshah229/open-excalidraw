import type { BoardScene } from '@agentic-whiteboard/storage'

/** UI projection of authorized history. Eligibility remains a server/storage decision. */
export type HistoryEntry = {
  id: string
  name: string
  createdAt: string
  capturedAt?: string
  current: boolean
  restorable?: boolean
  origin: 'cloud' | 'offline-import' | 'local'
  actorLabel?: string
  expiresAt?: string
}
export type HistorySnapshot = {
  entry: HistoryEntry
  scene: BoardScene
  notes: Record<string, string>
}
export type HistoryPage = { entries: HistoryEntry[]; cursor?: string }
export type HistoryRestoreResult = { operationId: string; generation: number }
export interface HistorySource {
  list(cursor?: string): Promise<HistoryPage>
  /** Complete, independently hydrated snapshot. Never inject it into the live editor. */
  preview(id: string, signal?: AbortSignal): Promise<HistorySnapshot>
  restore(id: string, operationId: string): Promise<HistoryRestoreResult>
}
export type HistoryGroup = { day: string; entries: HistoryEntry[] }

/** Day grouping retains every entry and the authoritative source order. */
export function groupHistory(entries: readonly HistoryEntry[]): HistoryGroup[] {
  const groups: HistoryGroup[] = []
  const byDay = new Map<string, HistoryGroup>()
  const seen = new Set<string>()
  for (const entry of entries) {
    if (seen.has(entry.id)) continue
    seen.add(entry.id)
    const timestamp = new Date(entry.capturedAt ?? entry.createdAt)
    const day = Number.isNaN(timestamp.getTime()) ? 'Unknown date' : timestamp.toLocaleDateString()
    let group = byDay.get(day)
    if (!group) {
      group = { day, entries: [] }
      byDay.set(day, group)
      groups.push(group)
    }
    group.entries.push(entry)
  }
  return groups
}
export function mergeHistoryPages(previous: HistoryEntry[], incoming: HistoryEntry[]): HistoryEntry[] {
  const seen = new Set(previous.map((entry) => entry.id))
  return [...previous, ...incoming.filter((entry) => !seen.has(entry.id) && !!seen.add(entry.id))]
}

const entryTime = (entry: HistoryEntry) => Date.parse(entry.capturedAt ?? entry.createdAt) || 0

/** The most recently captured entry (the first of equals), or undefined for none. */
export function newestEntry(entries: readonly HistoryEntry[]): HistoryEntry | undefined {
  let newest: HistoryEntry | undefined
  for (const entry of entries) if (!newest || entryTime(entry) > entryTime(newest)) newest = entry
  return newest
}

/** Why the selected version cannot be restored now ('' when it can, or while its preview loads). */
export function restoreBlockReason(state: {
  restoring: boolean
  snapshot: HistorySnapshot | undefined
  previewLoading: boolean
  canRestore: boolean
}): string {
  const { snapshot } = state
  if (state.restoring) return 'Restoration is in progress.'
  if (!snapshot) return state.previewLoading ? '' : 'Select a version to restore.'
  if (!state.canRestore) return 'Restoration is unavailable while this board is read-only or locked.'
  if (snapshot.entry.current) return 'This is the current version.'
  if (snapshot.entry.restorable === false)
    return 'This version is saved on this device only. It must sync to the cloud before it can be restored.'
  return ''
}

/** The error's message, else `fallback`. */
export function errorText(reason: unknown, fallback: string): string {
  return reason instanceof Error ? reason.message : fallback
}
