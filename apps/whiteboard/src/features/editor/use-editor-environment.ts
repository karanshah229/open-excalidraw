import { useEffect, type MutableRefObject } from 'react'
import type { ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types'
import { scheduleWhiteboardFontPreload } from '../fonts/font-loading'
import type { EditorInitialData } from './editor-types'

/** Keeps Excalidraw's theme in step with the app theme and preloads whiteboard fonts once the canvas has data. */
export function useEditorEnvironment(
  apiRef: MutableRefObject<ExcalidrawImperativeAPI | null>,
  resolvedTheme: 'light' | 'dark',
  initialData: EditorInitialData | null,
) {
  useEffect(() => {
    if (apiRef.current) {
      apiRef.current.updateScene({
        appState: {
          theme: resolvedTheme,
        },
      })
    }
  }, [resolvedTheme])

  useEffect(() => {
    if (!initialData) return
    return scheduleWhiteboardFontPreload()
  }, [initialData])
}
