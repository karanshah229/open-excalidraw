/**
 * Adapts the v2 `BoardHistory` (versions under `sceneHeads/{id}/versions`, or
 * local checkpoints for local-only boards) to the existing `HistoryDialog`
 * contract (`HistorySource`).
 *
 * - Listing and previewing never write (B26); cloud history offline rejects
 *   with a message instead of crashing the board (B27).
 * - The first page starts with a synthetic "Current version" entry (the head
 *   itself is not a version), which cannot be restored.
 * - Restore is a normal LWW edit saved with reason `restore`; the caller
 *   applies the result with `captureUpdate: NEVER` and clears undo. The
 *   promise resolves when the restore is durable.
 */
import type { BoardHistory, BoardScene, HistoryVersionSummary, RestoreResult } from '../../../board-core/board-session'
import type { BoardScene as StorageBoardScene } from '@agentic-whiteboard/storage'
import type { HistoryEntry, HistoryPage, HistorySnapshot, HistorySource } from '../../../history/history-model'

export const CURRENT_VERSION_ID = 'current'
const PAGE_SIZE = 50

export interface V2HistorySourceOptions {
  history: BoardHistory<any>
  isLocal: boolean
  /** The scene as the editor shows it now (for the "Current version" preview). */
  getCurrentScene(): BoardScene<any>
  /** Speaker notes are not versioned in v2; the current notes are shown for the current entry. */
  getCurrentNotes?(): Record<string, string>
  /** Applies the restored scene to the editor (NEVER + clear undo). */
  applyRestore(result: RestoreResult<any>): void
  now?: () => number
}

function reasonLabel(version: HistoryVersionSummary): string {
  if (version.label) return version.label
  switch (version.reason) {
    case 'restore':
      return 'Before restore'
    case 'import':
      return 'Before import'
    case 'migrate':
      return 'Migrated version'
    case 'named':
      return 'Named version'
    default:
      return 'Saved version'
  }
}

function toStorage(scene: BoardScene<any>): StorageBoardScene {
  return {
    elements: scene.elements as StorageBoardScene['elements'],
    appState: { ...scene.appState } as StorageBoardScene['appState'],
    files: scene.files as StorageBoardScene['files'],
  }
}

export function toHistoryEntry(version: HistoryVersionSummary, isLocal: boolean): HistoryEntry {
  const createdAt = new Date(version.createdAt ?? 0).toISOString()
  return {
    id: version.id,
    name: reasonLabel(version),
    createdAt,
    capturedAt: createdAt,
    current: false,
    restorable: true,
    origin: isLocal ? 'local' : 'cloud',
    actorLabel: version.reason === 'migrate' ? 'Imported from the previous storage' : undefined,
  }
}

export function createV2HistorySource(options: V2HistorySourceOptions): HistorySource {
  const now = options.now ?? Date.now
  const entries = new Map<string, HistoryEntry>()
  return {
    async list(cursor?: string): Promise<HistoryPage> {
      const page = await options.history.list({ cursor: cursor ?? null, limit: PAGE_SIZE })
      const items = page.items.map((version) => toHistoryEntry(version, options.isLocal))
      if (!cursor) {
        const created = new Date(now()).toISOString()
        items.unshift({
          id: CURRENT_VERSION_ID,
          name: 'Current version',
          createdAt: created,
          capturedAt: created,
          current: true,
          restorable: false,
          origin: options.isLocal ? 'local' : 'cloud',
        })
      }
      for (const entry of items) entries.set(entry.id, entry)
      return { entries: items, cursor: page.nextCursor ?? undefined }
    },

    async preview(id: string, signal?: AbortSignal): Promise<HistorySnapshot> {
      const entry = entries.get(id)
      if (!entry) throw new Error('This version is no longer listed. Reopen history.')
      if (id === CURRENT_VERSION_ID)
        return { entry, scene: toStorage(options.getCurrentScene()), notes: options.getCurrentNotes?.() ?? {} }
      const scene = await options.history.load(id)
      if (signal?.aborted) throw new DOMException('Preview cancelled', 'AbortError')
      return { entry, scene: toStorage(scene), notes: {} }
    },

    async restore(id: string, operationId: string) {
      if (id === CURRENT_VERSION_ID) throw new Error('This is the current version.')
      const result = await options.history.restore(id)
      options.applyRestore(result)
      await result.saved
      return { operationId, generation: 1 }
    },
  }
}
