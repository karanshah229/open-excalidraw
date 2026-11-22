// Minimal stand-in for the Excalidraw imperative API used by the v2 scene adapter tests.
export interface SceneUpdateCall {
  elements?: any[]
  appState?: Record<string, unknown>
  captureUpdate?: string
  collaborators?: unknown
}

export function fakeExcalidraw(initial: any[] = []) {
  let elements = [...initial]
  let files: Record<string, any> = {}
  let appState: Record<string, any> = { viewBackgroundColor: '#ffffff', selectedElementIds: {} }
  const updates: SceneUpdateCall[] = []
  let undoClears = 0
  const api = {
    getSceneElementsIncludingDeleted: () => elements,
    getSceneElements: () => elements.filter((element) => !element.isDeleted),
    getAppState: () => appState,
    getFiles: () => files,
    addFiles: (list: any[]) => {
      for (const file of list) files = { ...files, [file.id]: file }
    },
    updateScene: (update: SceneUpdateCall) => {
      updates.push(update)
      if (update.elements) elements = [...update.elements]
      if (update.appState) appState = { ...appState, ...update.appState }
    },
    history: {
      clear: () => {
        undoClears++
      },
    },
  }
  return {
    api,
    updates,
    /** Simulates a user edit inside Excalidraw (the next onChange carries it). */
    setElements(next: any[]) {
      elements = [...next]
    },
    setAppState(next: Record<string, any>) {
      appState = { ...appState, ...next }
    },
    get undoClears() {
      return undoClears
    },
  }
}

/** Manually driven animation frames. */
export function manualFrames() {
  let next = 1
  const pending = new Map<number, () => void>()
  return {
    requestFrame: (callback: () => void) => {
      const handle = next++
      pending.set(handle, callback)
      return handle
    },
    cancelFrame: (handle: number) => {
      pending.delete(handle)
    },
    flush() {
      const callbacks = [...pending.values()]
      pending.clear()
      for (const callback of callbacks) callback()
    },
    get size() {
      return pending.size
    },
  }
}

export function refsFor(api: unknown) {
  const ref = <T>(current: T) => ({ current })
  return {
    apiRef: ref(api as any),
    elementsRef: ref<any[]>([]),
    filesRef: ref<any>({}),
    appStateRef: ref<Record<string, unknown>>({}),
    userHasInteractedRef: ref(false),
    awaitingInitialSceneRef: ref(true),
    hasAutoZoomedRef: ref(false),
    operationRef: ref<string | null>(null),
    applyingRemoteSceneRef: ref(false),
    remoteSceneApplyRafRef: ref<number | null>(null),
  }
}
