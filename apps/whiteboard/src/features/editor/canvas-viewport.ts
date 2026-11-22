import type { ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types'

/** Padding for zoom-to-content so content clears the toolbar and side panels. */
export function getCanvasOffsets(width?: number, height?: number) {
  const w = width && width > 0 ? width : typeof window !== 'undefined' ? window.innerWidth : 1200
  const h = height && height > 0 ? height : typeof window !== 'undefined' ? window.innerHeight - 51 : 800
  const horizontal = Math.min(120, Math.max(64, Math.round(w * 0.08)))
  const vertical = Math.min(100, Math.max(64, Math.round(h * 0.08)))
  return {
    top: vertical + 40,
    bottom: vertical + 20,
    left: horizontal + 24,
    right: horizontal,
  }
}

/** Fit content (never above 100%) once the container has a measured size. Returns false when it could not. */
export function zoomToContentWithPadding(
  api: ExcalidrawImperativeAPI,
  elements?: readonly any[],
  animate = false,
): boolean {
  const targetElements = (elements ?? api.getSceneElements()).filter((e) => !e.isDeleted)
  if (targetElements.length === 0) return false
  const appState = api.getAppState()
  // Guard: must have positive container dimensions measured by the DOM
  if (!appState.width || !appState.height || appState.width <= 100 || appState.height <= 100) {
    return false
  }
  const offsets = getCanvasOffsets(appState.width, appState.height)
  api.scrollToContent(targetElements, {
    fitToContent: true,
    animate,
    maxZoom: 1,
    canvasOffsets: offsets,
  })
  return true
}
