/**
 * Rollout gate (v2-backend.md "Integration"): once a board has a v2 head, the
 * legacy writers refuse with `failed-precondition` and details
 * `{ reason: 'board-migrated' }`. A v1 bundle that hits this must stop saving
 * and ask the user to reload (the reloaded app runs the v2 core).
 */
import { useEffect, useState } from 'react'

const upgraded = new Set<string>()
const EVENT = 'board-core-upgraded'

export function isBoardMigratedError(error: unknown): boolean {
  const value = error as { code?: string; details?: { reason?: string } } | null
  return Boolean(
    value &&
    /failed-precondition/.test(String(value.code ?? '')) &&
    value.details &&
    value.details.reason === 'board-migrated',
  )
}

/** Records the error for `boardId`; returns true when it was the rollout-gate error. */
export function noteBoardMigratedError(boardId: string, error: unknown): boolean {
  if (!isBoardMigratedError(error)) return false
  if (!upgraded.has(boardId)) {
    upgraded.add(boardId)
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(EVENT, { detail: { boardId } }))
  }
  return true
}

export function isBoardUpgraded(boardId: string | undefined): boolean {
  return Boolean(boardId && upgraded.has(boardId))
}

/** True once a legacy write for this board was refused by the rollout gate. */
export function useBoardUpgraded(boardId: string | undefined): boolean {
  const [, setTick] = useState(0)
  useEffect(() => {
    const listener = (event: Event) => {
      if ((event as CustomEvent<{ boardId: string }>).detail?.boardId === boardId) setTick((tick) => tick + 1)
    }
    window.addEventListener(EVENT, listener)
    return () => window.removeEventListener(EVENT, listener)
  }, [boardId])
  return isBoardUpgraded(boardId)
}
