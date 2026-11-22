/**
 * Canvas interaction tracking and undo-session scope.
 *
 * - A save happens only after a real pointer / key / drop / paste inside the
 *   canvas (B02); history UI clicks do not count (B26).
 * - Undo is scoped to one tab and one board session: cleared on `offline`,
 *   board change and unmount (B62).
 * - Auto-centre fits content once, never above 100%, never while the user is
 *   interacting (B64).
 */
import { useCallback, useEffect } from 'react'
import type { EditorRefs } from './editor-refs'
import { zoomToContentWithPadding } from './canvas-viewport'

type InteractionRefs = Pick<EditorRefs, 'apiRef' | 'userHasInteractedRef' | 'hasAutoZoomedRef'>

export function useCanvasInteraction(boardId: string, refs: InteractionRefs) {
  const { apiRef, userHasInteractedRef, hasAutoZoomedRef } = refs

  useEffect(() => {
    const endUndoSession = () => apiRef.current?.history.clear()
    window.addEventListener('offline', endUndoSession)
    return () => window.removeEventListener('offline', endUndoSession)
  }, [apiRef])

  useEffect(() => {
    userHasInteractedRef.current = false
    hasAutoZoomedRef.current = false
  }, [boardId])

  useEffect(() => {
    return () => {
      // Undo is intentionally limited to this tab's current board session.
      apiRef.current?.history.clear()
    }
  }, [boardId])

  useEffect(() => {
    const handleUserInteraction = (event: Event) => {
      const target = event.target
      if (!(target instanceof Element) || !target.closest('.excalidraw')) return
      // History is rendered inside Excalidraw's shell. Browsing and previewing
      // versions must not count as canvas interaction, or the next internal
      // normalization can be mistaken for a user edit and saved as a version.
      if (target.closest('[data-testid^="board-history"], [data-testid^="history-"]')) return
      userHasInteractedRef.current = true
    }
    window.addEventListener('pointerdown', handleUserInteraction, { capture: true })
    window.addEventListener('keydown', handleUserInteraction, { capture: true })
    window.addEventListener('drop', handleUserInteraction, { capture: true })
    window.addEventListener('paste', handleUserInteraction, { capture: true })
    return () => {
      window.removeEventListener('pointerdown', handleUserInteraction, { capture: true })
      window.removeEventListener('keydown', handleUserInteraction, { capture: true })
      window.removeEventListener('drop', handleUserInteraction, { capture: true })
      window.removeEventListener('paste', handleUserInteraction, { capture: true })
    }
  }, [boardId])

  const triggerAutoCenter = useCallback(() => {
    if (hasAutoZoomedRef.current) return
    let attempts = 0
    const checkAndZoom = () => {
      // Do not recenter a first frame while the user is actively drawing it.
      if (hasAutoZoomedRef.current || userHasInteractedRef.current) return
      const api = apiRef.current
      if (!api) {
        if (attempts++ < 100) setTimeout(checkAndZoom, 40)
        return
      }
      const sceneElements = api.getSceneElements().filter((e: any) => !e.isDeleted)
      const appState = api.getAppState()
      if (sceneElements.length === 0 || !appState.width || !appState.height || appState.width <= 100 || appState.height <= 100) {
        if (attempts++ < 100) setTimeout(checkAndZoom, 40)
        return
      }

      zoomToContentWithPadding(api, sceneElements, false)

      // Excalidraw state updates asynchronously. Verify on next tick that the
      // canvas has scrolled away from the default un-centered (0, 0) origin.
      setTimeout(() => {
        if (hasAutoZoomedRef.current) return
        const nextState = api.getAppState()
        if (nextState.scrollX === 0 && nextState.scrollY === 0 && sceneElements.length > 0) {
          if (attempts++ < 100) {
            setTimeout(checkAndZoom, 40)
          }
          return
        }
        hasAutoZoomedRef.current = true
      }, 50)
    }
    checkAndZoom()
  }, [])

  /** Slides and MCP edits count as interaction and stop auto-centre. */
  const markSlideInteraction = useCallback(() => {
    userHasInteractedRef.current = true
    hasAutoZoomedRef.current = true
  }, [])

  return { triggerAutoCenter, markSlideInteraction }
}
