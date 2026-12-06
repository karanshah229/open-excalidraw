/** Small framework-free runtime helpers shared by the v2 core modules. */
import type { Subscribable, Unsubscribe } from './board-session'

export type TimerHandle = unknown

/** Injected so tests can run fast and deterministic. */
export interface Clock {
  now(): number
  setTimeout(callback: () => void, ms: number): TimerHandle
  clearTimeout(handle: TimerHandle): void
  random(): number
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
  random: () => Math.random(),
}

/** A mutable value with synchronous `get` and change listeners. */
export class ValueStore<T> implements Subscribable<T> {
  private listeners = new Set<(value: T) => void>()

  constructor(
    private value: T,
    private readonly equals: (a: T, b: T) => boolean = Object.is,
  ) {}

  get = (): T => this.value

  set(next: T): void {
    if (this.equals(this.value, next)) return
    this.value = next
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(next)
      } catch (error) {
        console.error('[board-core] listener failed', error)
      }
    }
  }

  update(fn: (current: T) => T): void {
    this.set(fn(this.value))
  }

  subscribe = (listener: (value: T) => void): Unsubscribe => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
}

export function shallowEqual<T extends object>(a: T, b: T): boolean {
  if (a === b) return true
  const ak = Object.keys(a) as (keyof T)[]
  const bk = Object.keys(b) as (keyof T)[]
  if (ak.length !== bk.length) return false
  return ak.every((key) => Object.is(a[key], b[key]))
}

/** Online/offline signal; default uses `navigator.onLine` and window events. */
export interface Connectivity {
  online(): boolean
  subscribe(listener: (online: boolean) => void): Unsubscribe
}

export function browserConnectivity(): Connectivity {
  const hasWindow = typeof window !== 'undefined' && typeof window.addEventListener === 'function'
  return {
    online: () => (typeof navigator === 'undefined' ? true : navigator.onLine !== false),
    subscribe(listener) {
      if (!hasWindow) return () => {}
      const on = () => listener(true)
      const off = () => listener(false)
      window.addEventListener('online', on)
      window.addEventListener('offline', off)
      return () => {
        window.removeEventListener('online', on)
        window.removeEventListener('offline', off)
      }
    },
  }
}

/** A manually driven connectivity source (tests, Node scripts). */
export class ManualConnectivity implements Connectivity {
  private readonly store: ValueStore<boolean>
  constructor(initial = true) {
    this.store = new ValueStore(initial)
  }
  online = (): boolean => this.store.get()
  set(online: boolean): void {
    this.store.set(online)
  }
  subscribe = (listener: (online: boolean) => void): Unsubscribe => this.store.subscribe(listener)
}

/** Exponential backoff with full jitter, capped. */
export function backoffDelay(attempt: number, baseMs: number, maxMs: number, random: () => number): number {
  const ceiling = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt))
  return Math.round(ceiling / 2 + (random() * ceiling) / 2)
}

export function randomId(): string {
  return crypto.randomUUID()
}

export class BoardContextChangedError extends Error {
  constructor() {
    super('Board or user changed while an operation was in flight')
    this.name = 'BoardContextChangedError'
  }
}

/** Classifies SDK errors into what the save loop should do. */
export type ErrorClass = 'offline' | 'denied' | 'not-found' | 'invalid' | 'transient'

export function classifyError(error: unknown): ErrorClass {
  const code = String((error as { code?: unknown })?.code ?? '')
  const name = String((error as { name?: unknown })?.name ?? '')
  if (name === 'SceneFormatError') return 'invalid'
  if (/permission-denied|unauthorized|unauthenticated/.test(code)) return 'denied'
  if (/not-found|object-not-found/.test(code)) return 'not-found'
  if (/unavailable|network|retry-limit-exceeded|deadline-exceeded|offline/.test(code)) return 'offline'
  return 'transient'
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

// ---- data URL helpers ----

export function dataUrlToBytes(dataURL: string): { bytes: Uint8Array; mimeType: string } {
  const match = /^data:([^;,]*)(;base64)?,(.*)$/s.exec(dataURL)
  if (!match) throw new Error('Not a data URL')
  const mimeType = match[1] || 'application/octet-stream'
  if (!match[2]) return { bytes: new TextEncoder().encode(decodeURIComponent(match[3])), mimeType }
  const binary = atob(match[3])
  const bytes = new Uint8Array(binary.length)
  // atob yields one character per byte (all below 256), so a code point is the byte.
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.codePointAt(i) ?? 0
  return { bytes, mimeType }
}

export function bytesToDataUrl(bytes: Uint8Array, mimeType: string): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCodePoint(...bytes.subarray(i, i + chunk))
  return `data:${mimeType};base64,${btoa(binary)}`
}
