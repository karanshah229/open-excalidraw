/**
 * Pure element merge rules for the v2 core. No I/O, no framework imports.
 *
 * - LWW: higher `version` wins; on a tie the lower `versionNonce` wins (B15, B39, B42).
 *   Excalidraw's own `reconcileElements` is deliberately not used (B39).
 * - Tombstones older than the horizon are pruned at save time (ADR §2.1).
 * - Restore / import replace the scene as one edit that wins LWW (ADR §2.2, B05).
 * - Version index helpers track which local versions are newer than the persisted head.
 */
import { TOMBSTONE_HORIZON_MS, type SceneElement } from './format'

export interface VersionStamp {
  version: number
  versionNonce: number
}

/** >0 when `a` beats `b`, <0 when `b` beats `a`, 0 when identical stamps. */
export function compareStamps(a: VersionStamp, b: VersionStamp): number {
  const av = Number(a.version ?? 0)
  const bv = Number(b.version ?? 0)
  if (av !== bv) return av > bv ? 1 : -1
  const an = Number(a.versionNonce ?? 0)
  const bn = Number(b.versionNonce ?? 0)
  if (an === bn) return 0
  return an < bn ? 1 : -1
}

/** True when `candidate` should replace `current` (absent current: always). */
export function winsOver(candidate: VersionStamp, current: VersionStamp | null | undefined): boolean {
  if (!current) return true
  return compareStamps(candidate, current) > 0
}

/**
 * Per-element LWW merge. Order: local order first, then remote-only elements in
 * remote order. Neither input is mutated.
 */
export function mergeElements<E extends SceneElement>(local: readonly E[] = [], remote: readonly E[] = []): E[] {
  const merged = new Map<string, E>()
  for (const element of local) if (element?.id) merged.set(element.id, element)
  for (const element of remote)
    if (element?.id && winsOver(element, merged.get(element.id))) merged.set(element.id, element)
  return Array.from(merged.values())
}

// ---- Fractional index order ----

type Indexed = { id: string; index?: unknown }

/** Fractional index order, then id (code-unit order). */
function compareByIndex(a: Indexed, b: Indexed): number {
  const ai = a.index as string
  const bi = b.index as string
  if (ai !== bi) return ai < bi ? -1 : 1
  if (a.id === b.id) return 0
  return a.id < b.id ? -1 : 1
}

/** Every element has a string `index` and the array follows it (one linear pass). */
export function inFractionalIndexOrder(elements: readonly Indexed[]): boolean {
  for (let i = 0; i < elements.length; i++) {
    if (typeof elements[i].index !== 'string') return false
    if (i && compareByIndex(elements[i - 1], elements[i]) > 0) return false
  }
  return true
}

/**
 * Excalidraw orders elements by their fractional `index`, and both `restoreElements` (load) and
 * `updateScene` re-index every element that is out of index order with the array, through
 * `mutateElement`, which bumps `version` and `versionNonce`: an out-of-order scene reaches the
 * editor as a version bump of nearly every element. So merged and folded scenes keep index order.
 * A scene where any element lacks a string key is returned in its own order (copied).
 * The server's compaction fold uses the same rule (functions/src/v2/merge.ts).
 */
export function orderByFractionalIndex<E extends Indexed>(elements: readonly E[]): E[] {
  if (!elements.every((element) => typeof element.index === 'string')) return [...elements]
  // Usually already in order (the canvas plus a few appended elements): one linear check instead
  // of an O(n log n) sort of the whole scene (big boards, item 11).
  return inFractionalIndexOrder(elements) ? [...elements] : [...elements].sort(compareByIndex)
}

// ---- Canonical JSON and content signatures ----

/** JSON with sorted object keys; used for canonical record comparison (B22). */
export function canonicalStringify(value: unknown): string {
  return JSON.stringify(sortKeys(value))
}

/** Code-unit order (the order of `Array.prototype.sort` without a compare function), locale-independent. */
export function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1
  return a > b ? 1 : 0
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (!value || typeof value !== 'object') return value
  const record = value as Record<string, unknown>
  const sorted: Record<string, unknown> = {}
  for (const key of Object.keys(record).sort(compareCodeUnits)) {
    if (record[key] !== undefined) sorted[key] = sortKeys(record[key])
  }
  return sorted
}

/** Replication metadata that is not a user edit (B35). */
export const TRANSPORT_FIELDS = ['version', 'versionNonce', 'updated', 'lastModifiedBy'] as const

/** Signature of an element's content, ignoring transport fields (B35). */
export function contentSignature(element: SceneElement): string {
  const copy: Record<string, unknown> = { ...(element as unknown as Record<string, unknown>) }
  for (const field of TRANSPORT_FIELDS) delete copy[field]
  return canonicalStringify(copy)
}

const TRANSPORT_FIELD_SET: ReadonlySet<string> = new Set(TRANSPORT_FIELDS)

/**
 * Fast positive check that two elements have the same content (transport fields ignored): true
 * only when equal `contentSignature`s are certain. Copies of one element share their nested values,
 * so this is usually a shallow pass with no strings built; `false` means "compare signatures".
 * Building two canonical signatures per element was the first-edit cost on big boards (item 11).
 */
export function surelySameContent(a: SceneElement, b: SceneElement): boolean {
  if (a === b) return true
  return sameRecords(
    a as unknown as Record<string, unknown>,
    b as unknown as Record<string, unknown>,
    0,
    TRANSPORT_FIELD_SET,
  )
}

/** The same defined (not undefined) keys, ignoring `skip`, with `plainEqual` values. */
function sameRecords(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  depth: number,
  skip?: ReadonlySet<string>,
): boolean {
  let counted = 0
  for (const key in a) {
    if (skip?.has(key) || a[key] === undefined) continue
    if (!plainEqual(a[key], b[key], depth)) return false
    counted++
  }
  for (const key in b) if (!skip?.has(key) && b[key] !== undefined && --counted < 0) return false
  return counted === 0
}

function plainEqual(a: unknown, b: unknown, depth: number): boolean {
  if (a === b) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || depth > 8) return false
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && sameArrays(a, b, depth)
  return (
    isPlainObject(a) &&
    isPlainObject(b) &&
    sameRecords(a as Record<string, unknown>, b as Record<string, unknown>, depth + 1)
  )
}

function sameArrays(a: unknown[], b: unknown[], depth: number): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    // JSON turns undefined entries into null: let signatures decide.
    if (a[i] === undefined || b[i] === undefined || !plainEqual(a[i], b[i], depth + 1)) return false
  }
  return true
}

function isPlainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

// ---- Version index (persisted-version tracking) ----

export type VersionIndex = ReadonlyMap<string, VersionStamp>

export function buildVersionIndex(elements: readonly SceneElement[]): Map<string, VersionStamp> {
  const index = new Map<string, VersionStamp>()
  for (const element of elements)
    if (winsOver(element, index.get(element.id)))
      index.set(element.id, { version: element.version, versionNonce: element.versionNonce })
  return index
}

/** Elements that are newer than what the index says was persisted. */
export function unpersistedElements<E extends SceneElement>(elements: readonly E[], persisted: VersionIndex): E[] {
  return elements.filter((element) => winsOver(element, persisted.get(element.id)))
}

// ---- Tombstones ----

/**
 * Drops tombstones whose `updated` is older than the horizon. A tombstone with
 * no `updated` is kept (conservative: never forget a deletion we cannot date).
 */
export function pruneTombstones<E extends SceneElement>(
  elements: readonly E[],
  now: number,
  horizonMs: number = TOMBSTONE_HORIZON_MS,
): E[] {
  const cutoff = now - horizonMs
  return elements.filter(
    (element) => !(element.isDeleted && typeof element.updated === 'number' && element.updated < cutoff),
  )
}

/**
 * Re-base a local scene whose cloud base is older than the tombstone horizon.
 * Elements the stale base already knew (updated <= base time) that are missing
 * from the cloud scene were deleted and pruned meanwhile, so they are dropped
 * instead of resurrected. Elements created or edited after the base are kept.
 * Within the horizon this is a no-op: the cloud still carries the tombstones.
 */
export function rebaseStaleLocal<E extends SceneElement>(
  local: readonly E[],
  cloud: readonly SceneElement[],
  localBaseTimeMs: number | null,
  now: number,
  horizonMs: number = TOMBSTONE_HORIZON_MS,
): E[] {
  if (localBaseTimeMs == null || now - localBaseTimeMs <= horizonMs) return [...local]
  const cloudIds = new Set(cloud.map((element) => element.id))
  return local.filter((element) => cloudIds.has(element.id) || (element.updated ?? 0) > localBaseTimeMs)
}

// ---- Restore / import transform ----

export type NonceSource = () => number

export function randomNonce(): number {
  // Excalidraw nonces are 31-bit positive integers.
  const buffer = new Uint32Array(1)
  crypto.getRandomValues(buffer)
  return buffer[0] >>> 1
}

/**
 * Replace the scene with `replacement` as one edit that wins LWW everywhere
 * (ADR §2.2 restore, B05 import):
 * - every replacement element gets `version = max(current, replacement) + 1`;
 * - every current element absent from the replacement becomes a tombstone the
 *   same way (already-deleted ones are kept untouched).
 */
export function replaceSceneTransform<E extends SceneElement>(
  current: readonly E[],
  replacement: readonly E[],
  options: { now?: number; nonce?: NonceSource } = {},
): E[] {
  const now = options.now ?? Date.now()
  const nonce = options.nonce ?? randomNonce
  const currentById = new Map(current.map((element) => [element.id, element]))
  const replacementIds = new Set<string>()
  const result: E[] = []
  for (const element of replacement) {
    if (!element?.id || replacementIds.has(element.id)) continue
    replacementIds.add(element.id)
    const version = Math.max(currentById.get(element.id)?.version ?? 0, element.version ?? 0) + 1
    result.push({ ...element, version, versionNonce: nonce(), updated: now })
  }
  for (const element of current) {
    if (!replacementIds.has(element.id)) result.push(element.isDeleted ? element : tombstone(element, nonce(), now))
  }
  return result
}

function tombstone<E extends SceneElement>(element: E, versionNonce: number, now: number): E {
  return { ...element, isDeleted: true, version: element.version + 1, versionNonce, updated: now }
}

// ---- Monotonic local versions (B36, B37, B38) ----

export interface KnownElement extends VersionStamp {
  readonly signature: string
}

interface KnownEntry extends VersionStamp {
  /** The copy the stamp came from; its content signature is computed only when needed. */
  element: SceneElement
  signature?: string
}

/**
 * Tracks the best-known copy of every element (persisted head, room records,
 * our own broadcasts). A local element whose content differs from the known
 * copy but does not beat it LWW — a deletion or an undo resurrection that kept
 * its version — is bumped to `max(local, known) + 1` with a fresh nonce, so it
 * reaches every peer and wins (B36). The bump is recorded before it is
 * returned, so a re-entrant call with the same element is a no-op (B38).
 *
 * Cost is proportional to what changed (dev stress 2026-11-27, finding 4): signatures are
 * computed lazily and cached per element object, and an element that is the known copy itself
 * (the session's snapshots are reused while unchanged) needs no comparison at all.
 */
export class VersionGuard {
  private readonly known = new Map<string, KnownEntry>()
  private readonly signatures = new WeakMap<object, string>()

  constructor(private readonly nonce: NonceSource = randomNonce) {}

  /** Records elements seen from the head, the room or our own writes. */
  observe(elements: readonly SceneElement[]): void {
    for (const element of elements) this.observeOne(element)
  }

  get(id: string): KnownElement | undefined {
    const entry = this.known.get(id)
    return entry && { version: entry.version, versionNonce: entry.versionNonce, signature: this.knownSignature(entry) }
  }

  /** Returns the scene with monotonic versions plus the elements that were bumped. */
  normalize<E extends SceneElement>(elements: readonly E[], now: number = Date.now()): { elements: E[]; bumped: E[] } {
    const bumped: E[] = []
    const out = elements.map((element) => {
      const known = this.known.get(element.id)
      if (!known || winsOver(element, known)) {
        this.observeOne(element)
        return element
      }
      if (known.element === element) return element
      if (surelySameContent(element, known.element) || this.signature(element) === this.knownSignature(known)) {
        // Same content: compare by identity next time (the caller reuses unchanged objects).
        if (element.version === known.version && element.versionNonce === known.versionNonce) known.element = element
        return element
      }
      // A strictly older version is a stale rendered copy (e.g. an onChange that fires before a
      // newer remote copy reached the canvas), not a user edit: never bump it above the newer
      // copy, or it would resurrect deleted elements. LWW keeps the newer copy.
      if (element.version < known.version) return element
      const signature = this.signature(element)
      const next = {
        ...element,
        version: Math.max(element.version, known.version) + 1,
        versionNonce: this.nonce(),
        updated: now,
      }
      this.signatures.set(next, signature)
      this.known.set(next.id, { version: next.version, versionNonce: next.versionNonce, element: next, signature })
      bumped.push(next)
      return next
    })
    return { elements: out, bumped }
  }

  private observeOne(element: SceneElement): void {
    if (winsOver(element, this.known.get(element.id)))
      this.known.set(element.id, { version: element.version, versionNonce: element.versionNonce, element })
  }

  private knownSignature(entry: KnownEntry): string {
    entry.signature ??= this.signature(entry.element)
    return entry.signature
  }

  private signature(element: SceneElement): string {
    let signature = this.signatures.get(element)
    if (signature === undefined) {
      signature = contentSignature(element)
      this.signatures.set(element, signature)
    }
    return signature
  }
}

// ---- Editor isolation ----

/**
 * Excalidraw mutates element objects in place during a gesture (`mutateElement` changes the
 * object and bumps `version`, `versionNonce` and `updated`). Session state (view, persisted
 * base, dirty-signature cache, broadcast diff) must never alias the editor's objects, or a
 * finished stroke silently rewrites the "already saved" copy and is never saved or broadcast.
 *
 * `snapshot` returns frozen-in-time shallow copies, reusing the previous copy while an
 * object's version stamp is unchanged, so an idle large scene is not re-copied every frame.
 * Shallow is enough: Excalidraw replaces nested values (points, boundElements) rather than
 * mutating them.
 */
export class ElementSnapshotter {
  /** The copy carries the stamp it was taken at (no per-frame stamp strings: big boards, item 11). */
  private readonly copies = new WeakMap<object, SceneElement>()

  snapshot<E extends SceneElement>(elements: readonly E[]): E[] {
    const out = new Array<E>(elements.length)
    for (let i = 0; i < elements.length; i++) out[i] = this.one(elements[i])
    return out
  }

  one<E extends SceneElement>(element: E): E {
    const copy = this.copies.get(element)
    if (
      copy &&
      copy.version === element.version &&
      copy.versionNonce === element.versionNonce &&
      copy.updated === element.updated
    )
      return copy as E
    const next = { ...element }
    this.copies.set(element, next)
    return next
  }
}

/** Shallow copies for handing session-owned elements to the editor, which may mutate them. */
export function copyElements<E extends SceneElement>(elements: readonly E[]): E[] {
  return elements.map((element) => ({ ...element }))
}

// ---- Files ----

/** File ids referenced by any element, including tombstones (undo keeps images; B82). */
export function referencedFileIds(elements: readonly SceneElement[]): string[] {
  const ids = new Set<string>()
  for (const element of elements) if (typeof element.fileId === 'string' && element.fileId) ids.add(element.fileId)
  return Array.from(ids).sort(compareCodeUnits)
}

/** Union of file maps; a descriptor without bytes never replaces one with bytes (B85). */
export function mergeFiles<F extends { dataURL?: string }>(
  base: Readonly<Record<string, F>>,
  incoming: Readonly<Record<string, F>>,
): Record<string, F> {
  const files: Record<string, F> = { ...base }
  for (const [id, file] of Object.entries(incoming)) if (file.dataURL || !files[id]?.dataURL) files[id] = file
  return files
}
