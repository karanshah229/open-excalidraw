import { restoreElements } from '@excalidraw/excalidraw'

/**
 * Persisted scenes contain native elements, not generation skeletons.
 * Restore preserves frameId membership, bindings, versions and tombstones (B04).
 * Never use convertToExcalidrawElements here; that is only for MCP generation.
 */
export function prepareInitialElements(elements: readonly any[] = []): any[] {
  return restoreElements(elements as any, null)
}
