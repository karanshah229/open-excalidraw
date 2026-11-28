/**
 * Decoding a downloaded scene object without one long main-thread task (cold open of big boards,
 * backlog item 11: gunzip + decode + parse of a 50,000-element board blocked the main thread for
 * about 3 s in one task).
 *
 * Large objects are decoded in a worker (scene-decode.worker.ts), which sends the elements back as
 * JSON text in chunks; each chunk is parsed in its own task here. Small objects, environments
 * without workers (Node tests) and any worker failure use `decodeSceneObject` directly, so the
 * result and its errors are always the same.
 */
import { SceneFormatError, decodeSceneObject, type SceneObject } from './format'
import type { DecodeMessage, DecodeRequest } from './scene-decode.worker'

/** Objects at least this large (gzip bytes, about 3,000 elements) are decoded off the main thread. */
export const OFF_THREAD_DECODE_MIN_BYTES = 512 * 1024
/** Elements per chunk parsed on the main thread (a few milliseconds each). */
export const DECODE_CHUNK_ELEMENTS = 2000

type WorkerFactory = () => Worker

let createWorker: WorkerFactory | null =
  typeof Worker === 'undefined'
    ? null
    : () => new Worker(new URL('./scene-decode.worker.ts', import.meta.url), { type: 'module' })

/** Tests: replace the worker factory (null disables off-thread decoding). */
export function setSceneDecodeWorkerFactory(factory: WorkerFactory | null): void {
  createWorker = factory
}

export async function decodeSceneObjectOffThread(bytes: Uint8Array): Promise<SceneObject> {
  const worker = createWorker && bytes.byteLength >= OFF_THREAD_DECODE_MIN_BYTES ? startWorker(createWorker) : null
  if (!worker) return decodeSceneObject(bytes)
  try {
    return await decodeInWorker(worker, bytes)
  } catch (error) {
    if (error instanceof SceneFormatError) throw error
    // The worker itself failed (not the scene): the main thread decides with the same decoder.
    console.warn('[board-core] scene decode worker failed; decoding on the main thread', error)
    return decodeSceneObject(bytes)
  } finally {
    worker.terminate()
  }
}

function startWorker(factory: WorkerFactory): Worker | null {
  try {
    return factory()
  } catch (error) {
    console.warn('[board-core] scene decode worker unavailable; decoding on the main thread', error)
    return null
  }
}

function decodeInWorker(worker: Worker, bytes: Uint8Array): Promise<SceneObject> {
  return new Promise<SceneObject>((resolve, reject) => {
    const assembly = new ChunkAssembly()
    worker.onmessage = (event: MessageEvent<DecodeMessage>) => {
      try {
        const object = assembly.receive(event.data)
        if (object) resolve(object)
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    }
    worker.onerror = (event) => {
      event.preventDefault()
      reject(new WorkerFailed(event.message || 'worker error'))
    }
    worker.postMessage({ bytes, chunkSize: DECODE_CHUNK_ELEMENTS } satisfies DecodeRequest)
  })
}

/** Rebuilds the scene object from the worker's messages; throws on an error message. */
class ChunkAssembly {
  private meta: Record<string, unknown> | null = null
  private expected = 0
  private readonly elements: SceneObject['elements'] = []

  /** The complete object once 'done' arrives, else null. */
  receive(message: DecodeMessage): SceneObject | null {
    switch (message.kind) {
      case 'meta':
        this.meta = message.object
        this.expected = message.elementCount
        return null
      case 'chunk':
        for (const element of JSON.parse(message.json) as SceneObject['elements']) this.elements.push(element)
        return null
      case 'done':
        if (!this.meta || this.elements.length !== this.expected)
          throw new SceneFormatError('Scene object decode was incomplete')
        return { ...(this.meta as Omit<SceneObject, 'elements'>), elements: this.elements }
      default:
        throw message.name === 'SceneFormatError'
          ? new SceneFormatError(message.message)
          : new WorkerFailed(message.message)
    }
  }
}

class WorkerFailed extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WorkerFailed'
  }
}
