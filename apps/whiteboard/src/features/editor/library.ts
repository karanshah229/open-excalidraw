import type { AppState, ExcalidrawImperativeAPI, LibraryItems } from '@excalidraw/excalidraw/types'

/** Excalidraw library persistence: localStorage first, else three starter libraries. */
export const LIBRARY_STORAGE_KEY = 'agentic-whiteboard:library:v1'

const starterLibraries = [
  'https://libraries.excalidraw.com/libraries/youritjang/software-architecture.excalidrawlib',
  'https://libraries.excalidraw.com/libraries/rohanp/system-design.excalidrawlib',
  'https://libraries.excalidraw.com/libraries/childishgirl/aws-architecture-icons.excalidrawlib',
]

export async function loadLibraryItems() {
  try {
    const saved = localStorage.getItem(LIBRARY_STORAGE_KEY)
    if (saved) return JSON.parse(saved)
  } catch {
    /* storage may be unavailable */
  }
  const libraries = await Promise.all(
    starterLibraries.map(async (url) => {
      try {
        const response = await fetch(url)
        const library = response.ok ? await response.json() : {}
        return library.libraryItems ?? library.library ?? []
      } catch {
        return []
      }
    }),
  )
  return libraries.flat()
}

export function saveLibraryItems(items: unknown) {
  try {
    localStorage.setItem(LIBRARY_STORAGE_KEY, JSON.stringify(items))
  } catch {
    /* storage may be unavailable */
  }
}

type LibraryApi = Pick<ExcalidrawImperativeAPI, 'updateLibrary' | 'onChange' | 'getAppState'>

const isLibraryOpen = ({ openSidebar }: Pick<AppState, 'openSidebar'>) =>
  openSidebar?.name === 'default' && (openSidebar.tab ?? 'library') === 'library'

/**
 * The library of one Excalidraw mount, read when it is first used instead of when the board opens.
 * The starter libraries are ~4 MB of JSON: parsing and restoring them (from localStorage or the
 * network) is one long main-thread task that every board open paid while the canvas was booting.
 * It loads when the library sidebar opens, or when the library changes before that (an import,
 * "Add to library"): that change is combined with the saved items instead of replacing them.
 */
export function createLazyLibrary() {
  let api: LibraryApi | null = null
  let state: 'idle' | 'loading' | 'ready' = 'idle'
  const load = () => {
    if (state !== 'idle' || !api) return
    state = 'loading'
    // Items added before the saved ones arrived (an import, "Add to library") stay first, as
    // Excalidraw orders new items; saved items they already contain are not repeated.
    const withSaved = async (current: LibraryItems) => {
      const ids = new Set(current.map((item) => item.id))
      const saved: LibraryItems = await loadLibraryItems()
      return [...current, ...saved.filter((item) => !ids.has(item.id))]
    }
    api.updateLibrary({ libraryItems: withSaved }).then(
      () => {
        state = 'ready'
      },
      (error: unknown) => {
        state = 'idle'
        console.error('Library could not be loaded:', error)
      },
    )
  }
  return {
    attach(next: LibraryApi) {
      if (api === next) return
      api = next
      if (isLibraryOpen(next.getAppState())) load()
      next.onChange((_elements, appState) => {
        if (state === 'idle' && isLibraryOpen(appState)) load()
      })
    },
    onLibraryChange(items: LibraryItems) {
      // Before the saved library is loaded, the items are only what changed since the mount:
      // saving them would overwrite the saved library.
      if (state === 'idle') return load()
      saveLibraryItems(items)
    },
  }
}
