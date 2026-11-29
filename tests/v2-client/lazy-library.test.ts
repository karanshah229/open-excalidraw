// Unit tests: the Excalidraw library is read when it is first used (sidebar opened, or a library
// change), not when a board opens, and a change made before it is read never overwrites the
// saved library. The fake API follows Excalidraw: updateLibrary resolves a function argument with
// the current items, applies the result, then reports it through onLibraryChange.
import assert from 'node:assert/strict'
import test from 'node:test'
import { LIBRARY_STORAGE_KEY, createLazyLibrary } from '../../apps/whiteboard/src/features/editor/library'

type Item = { id: string }
type AppState = { openSidebar: { name: string; tab?: string } | null }

const store = new Map<string, string>()
Object.assign(globalThis, {
  localStorage: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
  },
  fetch: () => Promise.reject(new Error('offline in tests')),
})

function fakeExcalidraw(library: ReturnType<typeof createLazyLibrary>) {
  let items: Item[] = []
  let appState: AppState = { openSidebar: null }
  const listeners: ((elements: unknown[], state: AppState) => void)[] = []
  let queue = Promise.resolve()
  let reads = 0
  const api = {
    getAppState: () => appState,
    onChange: (listener: (elements: unknown[], state: AppState) => void) => {
      listeners.push(listener)
      return () => {}
    },
    updateLibrary: ({ libraryItems }: { libraryItems: Item[] | ((current: Item[]) => Promise<Item[]>) }) => {
      queue = queue.then(async () => {
        if (typeof libraryItems === 'function') reads++
        items = typeof libraryItems === 'function' ? await libraryItems(items) : libraryItems
        library.onLibraryChange(items as never)
      })
      return queue.then(() => items)
    },
  }
  return {
    api,
    items: () => items,
    reads: () => reads,
    settle: () => queue,
    setSidebar(openSidebar: AppState['openSidebar']) {
      appState = { openSidebar }
      for (const listener of listeners) listener([], appState)
    },
    /** A user action inside Excalidraw ("Add to library", an import): Excalidraw prepends. */
    add: (item: Item) => api.updateLibrary({ libraryItems: [item, ...items] }),
  }
}

const saved = () => JSON.parse(store.get(LIBRARY_STORAGE_KEY) ?? 'null') as Item[] | null

void test('nothing is read when the board opens; opening the library sidebar reads it once', async () => {
  store.set(LIBRARY_STORAGE_KEY, JSON.stringify([{ id: 'a' }, { id: 'b' }]))
  const library = createLazyLibrary()
  const excalidraw = fakeExcalidraw(library)
  library.attach(excalidraw.api as never)
  excalidraw.setSidebar(null)
  await excalidraw.settle()
  assert.equal(excalidraw.reads(), 0)
  assert.deepEqual(excalidraw.items(), [])

  excalidraw.setSidebar({ name: 'default', tab: 'library' })
  await excalidraw.settle()
  assert.deepEqual(excalidraw.items(), [{ id: 'a' }, { id: 'b' }])
  excalidraw.setSidebar(null)
  excalidraw.setSidebar({ name: 'default' })
  await excalidraw.settle()
  assert.equal(excalidraw.reads(), 1)
  assert.deepEqual(saved(), [{ id: 'a' }, { id: 'b' }])
})

void test('another sidebar tab does not read the library', async () => {
  store.set(LIBRARY_STORAGE_KEY, JSON.stringify([{ id: 'a' }]))
  const library = createLazyLibrary()
  const excalidraw = fakeExcalidraw(library)
  library.attach(excalidraw.api as never)
  excalidraw.setSidebar({ name: 'default', tab: 'search' })
  excalidraw.setSidebar({ name: 'custom' })
  await excalidraw.settle()
  assert.equal(excalidraw.reads(), 0)
})

void test('a library change before the first read is merged with the saved items, never saved over them', async () => {
  store.set(LIBRARY_STORAGE_KEY, JSON.stringify([{ id: 'a' }, { id: 'b' }]))
  const library = createLazyLibrary()
  const excalidraw = fakeExcalidraw(library)
  library.attach(excalidraw.api as never)
  await excalidraw.add({ id: 'new' })
  await excalidraw.settle()
  assert.deepEqual(excalidraw.items(), [{ id: 'new' }, { id: 'a' }, { id: 'b' }])
  assert.deepEqual(saved(), [{ id: 'new' }, { id: 'a' }, { id: 'b' }])

  // An item that is already saved is not repeated.
  const again = createLazyLibrary()
  const second = fakeExcalidraw(again)
  again.attach(second.api as never)
  await second.add({ id: 'a' })
  await second.settle()
  assert.deepEqual(second.items(), [{ id: 'a' }, { id: 'new' }, { id: 'b' }])
})

void test('a sidebar already open when the editor mounts reads the library at once', async () => {
  store.set(LIBRARY_STORAGE_KEY, JSON.stringify([{ id: 'a' }]))
  const library = createLazyLibrary()
  const excalidraw = fakeExcalidraw(library)
  excalidraw.setSidebar({ name: 'default' })
  library.attach(excalidraw.api as never)
  await excalidraw.settle()
  assert.deepEqual(excalidraw.items(), [{ id: 'a' }])
})

void test('changes after the read are saved as they are', async () => {
  store.set(LIBRARY_STORAGE_KEY, JSON.stringify([{ id: 'a' }]))
  const library = createLazyLibrary()
  const excalidraw = fakeExcalidraw(library)
  library.attach(excalidraw.api as never)
  excalidraw.setSidebar({ name: 'default' })
  await excalidraw.settle()
  await excalidraw.add({ id: 'b' })
  await excalidraw.settle()
  assert.deepEqual(saved(), [{ id: 'b' }, { id: 'a' }])
  assert.equal(excalidraw.reads(), 1)
})
