/**
 * Worker half of `decodeSceneObjectOffThread` (scene-decode.ts): gunzip, UTF-8 decode, JSON.parse
 * and validation of a downloaded scene object run here, off the main thread. The elements go back
 * as JSON text in chunks, so the main thread parses them as several short tasks instead of one long
 * one (cold open of big boards, backlog item 11). Parsing JSON text is cheaper on the main thread
 * than receiving the same objects through structured clone.
 */
import { decodeSceneObject } from './format'

export interface DecodeRequest {
  bytes: Uint8Array
  chunkSize: number
}

export type DecodeMessage =
  | { kind: 'meta'; object: Record<string, unknown>; elementCount: number }
  | { kind: 'chunk'; json: string }
  | { kind: 'done' }
  | { kind: 'error'; name: string; message: string }

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<DecodeRequest>) => void) | null
  postMessage(message: DecodeMessage): void
}

async function decodeAndPost(request: DecodeRequest): Promise<void> {
  try {
    const { elements, ...rest } = await decodeSceneObject(request.bytes)
    scope.postMessage({ kind: 'meta', object: rest as Record<string, unknown>, elementCount: elements.length })
    const size = Math.max(1, request.chunkSize)
    for (let start = 0; start < elements.length; start += size)
      scope.postMessage({ kind: 'chunk', json: JSON.stringify(elements.slice(start, start + size)) })
    scope.postMessage({ kind: 'done' })
  } catch (error) {
    const failure = error as Error
    scope.postMessage({ kind: 'error', name: failure?.name ?? 'Error', message: failure?.message ?? String(error) })
  }
}

scope.onmessage = (event) => {
  void decodeAndPost(event.data)
}
