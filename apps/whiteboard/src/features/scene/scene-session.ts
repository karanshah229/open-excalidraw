import type { ExcalidrawElement } from '@excalidraw/excalidraw/element/types'
import type { AppState, BinaryFiles } from '@excalidraw/excalidraw/types'

export type SceneSnapshot = {
  elements: readonly ExcalidrawElement[]
  files: BinaryFiles
  background: string
  theme: AppState['theme']
}

/**
 * Observation is independent of permission and save gating, including remote updates.
 *
 * `publish` runs on every editor onChange (about every frame while drawing). It used to build a
 * string fingerprint over every element each call (about 15 ms per frame at 50,000 elements,
 * backlog item 11). The stamps of the last published scene are kept instead (as values: Excalidraw
 * mutates element objects in place) and compared without allocating, stopping at the first change.
 * Same rule as before: a new snapshot when theme, background, any element's id, version,
 * versionNonce or isDeleted, or any file's id or bytes presence changed.
 */
export function createSceneSession() {
  let snapshot: SceneSnapshot = { elements: [], files: {}, background: '#ffffff', theme: 'light' }
  let published = false
  let theme: unknown
  let background: unknown
  let filesKey = ''
  let ids: string[] = []
  let versions: number[] = []
  let nonces: number[] = []
  let deleted: unknown[] = []
  const sameElements = (elements: readonly ExcalidrawElement[]) => {
    if (elements.length !== ids.length) return false
    for (let i = 0; i < elements.length; i++) {
      const element = elements[i]
      if (
        element.id !== ids[i] ||
        element.version !== versions[i] ||
        element.versionNonce !== nonces[i] ||
        element.isDeleted !== deleted[i]
      )
        return false
    }
    return true
  }
  const remember = (elements: readonly ExcalidrawElement[]) => {
    if (elements.length !== ids.length) {
      ids = new Array(elements.length)
      versions = new Array(elements.length)
      nonces = new Array(elements.length)
      deleted = new Array(elements.length)
    }
    for (let i = 0; i < elements.length; i++) {
      const element = elements[i]
      ids[i] = element.id
      versions[i] = element.version
      nonces[i] = element.versionNonce
      deleted[i] = element.isDeleted
    }
  }
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    publish: (
      elements: readonly ExcalidrawElement[],
      appState: Pick<AppState, 'viewBackgroundColor'> & Partial<Pick<AppState, 'theme'>>,
      files: BinaryFiles,
    ) => {
      const nextTheme = appState.theme ?? 'light'
      const nextFiles = Object.values(files)
        .map((f) => `${f.id}:${!!f.dataURL}`)
        .join('|')
      if (
        published &&
        nextTheme === theme &&
        appState.viewBackgroundColor === background &&
        nextFiles === filesKey &&
        sameElements(elements)
      )
        return
      published = true
      theme = nextTheme
      background = appState.viewBackgroundColor
      filesKey = nextFiles
      remember(elements)
      snapshot = {
        elements: [...elements],
        files: { ...files },
        background: appState.viewBackgroundColor || '#ffffff',
        theme: appState.theme ?? 'light',
      }
      listeners.forEach((listener) => listener())
    },
  }
}
