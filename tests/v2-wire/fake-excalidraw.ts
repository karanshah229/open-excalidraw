// Minimal stand-in for the Excalidraw imperative API used by the v2 scene adapter tests.
// Excalidraw's own key generator (a dependency of @excalidraw/excalidraw 0.18, not of the app).
import { generateNKeysBetween } from '../../node_modules/.pnpm/fractional-indexing@3.2.0/node_modules/fractional-indexing/src/index.js'
import { randomInt } from 'node:crypto'

export interface SceneUpdateCall {
  elements?: any[]
  appState?: Record<string, unknown>
  captureUpdate?: string
  collaborators?: unknown
}

/**
 * Excalidraw 0.18 `syncInvalidIndices` (fractionalIndex.ts), same algorithm: every element whose
 * `index` is not strictly between its neighbours' gets a new key, in place, through
 * `mutateElement`, which also bumps `version`, `versionNonce` and `updated`. `updateScene` runs it
 * on the elements it is given (remote applies) and `restoreElements` on load.
 */
export function syncInvalidIndices(elements: any[], mutate: (element: any, index: string) => void): any[] {
  const isValid = (index: string | undefined, predecessor?: string, successor?: string) => {
    if (!index) return false
    if (predecessor && successor) return predecessor < index && index < successor
    if (!predecessor && successor) return index < successor
    if (predecessor && !successor) return predecessor < index
    return !!index
  }
  const groups: number[][] = []
  let lowerBoundIndex = -1
  let upperBoundIndex = 0
  const getLowerBound = (i: number): [string | undefined, number] => {
    const lower = elements[lowerBoundIndex] ? elements[lowerBoundIndex].index : undefined
    const candidate = elements[i - 1]?.index
    if ((!lower && candidate) || (lower && candidate && candidate > lower)) return [candidate, i - 1]
    return [lower, lowerBoundIndex]
  }
  const getUpperBound = (i: number): [string | undefined, number] => {
    const upper = elements[upperBoundIndex] ? elements[upperBoundIndex].index : undefined
    if (upper && i < upperBoundIndex) return [upper, upperBoundIndex]
    let j = upperBoundIndex
    while (++j < elements.length) {
      const candidate = elements[j]?.index
      if ((!upper && candidate) || (upper && candidate && candidate > upper)) return [candidate, j]
    }
    return [undefined, j]
  }
  let i = 0
  while (i < elements.length) {
    let lowerBound: string | undefined
    let upperBound: string | undefined
    ;[lowerBound, lowerBoundIndex] = getLowerBound(i)
    ;[upperBound, upperBoundIndex] = getUpperBound(i)
    if (!isValid(elements[i].index, lowerBound, upperBound)) {
      const group = [lowerBoundIndex, i]
      while (++i < elements.length) {
        const [nextLower, nextLowerIndex] = getLowerBound(i)
        const [nextUpper, nextUpperIndex] = getUpperBound(i)
        if (isValid(elements[i].index, nextLower, nextUpper)) break
        ;[lowerBound, lowerBoundIndex] = [nextLower, nextLowerIndex]
        ;[upperBound, upperBoundIndex] = [nextUpper, nextUpperIndex]
        group.push(i)
      }
      group.push(upperBoundIndex)
      groups.push(group)
    } else i++
  }
  for (const group of groups) {
    const lower = group.shift()!
    const upper = group.pop()!
    const keys: string[] = generateNKeysBetween(elements[lower]?.index, elements[upper]?.index, group.length)
    group.forEach((position, k) => mutate(elements[position], keys[k]))
  }
  return elements
}

export interface FakeExcalidrawOptions {
  /** Run Excalidraw's index normalisation (with its version bump) inside `updateScene`. */
  normalizeIndices?: boolean
  /** Nonce `mutateElement` gives a re-indexed element (Excalidraw: random). */
  nonce?: () => number
}

export function fakeExcalidraw(initial: any[] = [], options: FakeExcalidrawOptions = {}) {
  const nonce = options.nonce ?? (() => randomInt(2 ** 31))
  let reindexed = 0
  /** Excalidraw's `mutateElement(element, { index })`: in place, with a version bump. */
  const mutateIndex = (element: any, index: string) => {
    reindexed++
    element.index = index
    element.version = (element.version ?? 0) + 1
    element.versionNonce = nonce()
    element.updated = Date.now()
  }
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
      if (update.elements && options.normalizeIndices) syncInvalidIndices(update.elements, mutateIndex)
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
    /** Elements Excalidraw re-indexed so far (each one a version bump). */
    get reindexed() {
      return reindexed
    },
    /**
     * `restoreElements` on load: copies with the defaults `restoreElementWithProperties` fills in
     * (Excalidraw creates elements with `boundElements: null`; restore makes it []) and the
     * `lastCommittedPoint` it resets on linear and freedraw elements, then index normalisation with
     * its version bump.
     */
    restore(list: any[]) {
      return syncInvalidIndices(
        list.map((element) => ({
          ...element,
          groupIds: element.groupIds ?? [],
          frameId: element.frameId ?? null,
          boundElements: element.boundElements ?? [],
          link: element.link || null,
          locked: element.locked ?? false,
          ...(['freedraw', 'line', 'arrow'].includes(element.type) ? { lastCommittedPoint: null } : {}),
        })),
        mutateIndex,
      )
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
