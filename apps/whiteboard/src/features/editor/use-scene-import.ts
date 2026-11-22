/**
 * `.excalidraw` import from the menu, Ctrl/Cmd+O and drag-and-drop (B05).
 * The replacement itself goes through the persistence boundary so it is saved
 * as a normal, undoable LWW edit.
 */
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react'
import { loadFromBlob } from '@excalidraw/excalidraw'
import type { ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types'
import type { BoardPersistence } from './persistence/use-board-persistence'

export interface SceneImportOptions {
  apiRef: MutableRefObject<ExcalidrawImperativeAPI | null>
  imports: BoardPersistence['edits']['imports']
  /** Editor mounted, editable, not spectating/transitioning/refreshing, access allowed. */
  canImport: boolean
}

export function useSceneImport({ apiRef, imports, canImport }: SceneImportOptions) {
  const importInputRef = useRef<HTMLInputElement | null>(null)
  const [importError, setImportError] = useState<string | null>(null)
  const canImportRef = useRef(false)
  canImportRef.current = canImport
  const importsRef = useRef(imports)
  importsRef.current = imports

  const importSceneFile = useCallback(async (file: File) => {
    const api = apiRef.current
    const boundary = importsRef.current
    if (!api || !canImportRef.current || boundary.isBlocked()) return
    const probe = boundary.begin()
    setImportError(null)
    try {
      // Passing no local elements keeps the file's bindings and dependencies intact.
      // Replacement versions are derived from the latest canvas after parsing.
      const imported = await loadFromBlob(file, api.getAppState(), null)
      if (!importsRef.current.isApplicable(probe) || !canImportRef.current || api !== apiRef.current) return
      const elements = importsRef.current.apply(api, imported)
      api.scrollToContent(
        elements.filter((element) => !element.isDeleted),
        { fitToContent: true },
      )
    } catch (error) {
      if (importsRef.current.isCurrent(probe))
        setImportError(error instanceof Error ? error.message : 'Could not open this board file.')
    }
  }, [])

  useEffect(() => {
    const openFile = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'o' && canImportRef.current) {
        event.preventDefault()
        event.stopImmediatePropagation()
        importInputRef.current?.click()
      }
    }
    window.addEventListener('keydown', openFile, { capture: true })
    return () => window.removeEventListener('keydown', openFile, { capture: true })
  }, [])

  return { importInputRef, importError, importSceneFile }
}
