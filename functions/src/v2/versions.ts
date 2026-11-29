/** Firestore helpers for v2 heads and versions (Admin SDK). */
import { getFirestore, Timestamp, type DocumentData, type Transaction } from 'firebase-admin/firestore'
import {
  FORMAT_VERSION,
  HEAD_FORMAT_VERSIONS,
  isRevision,
  SCENE_WRITE_REASONS,
  sceneDeltasPath,
  sceneHeadPath,
  sceneVersionPath,
  sceneVersionsPath,
  versionExpiresAtMs,
  type SceneHeadDoc,
  type SceneVersionDoc,
  type SceneWriteReason,
  type VersionKeepReason,
} from './format.js'

export type AdminSceneHead = SceneHeadDoc<Timestamp>
export type AdminSceneVersion = SceneVersionDoc<Timestamp>

/** A document's data (undefined when missing), read inside `tx` when given. */
export async function readData(path: string, tx?: Transaction): Promise<DocumentData | undefined> {
  const ref = getFirestore().doc(path)
  return (tx ? await tx.get(ref) : await ref.get()).data()
}

export const headRef = (boardId: string) => getFirestore().doc(sceneHeadPath(boardId))
export const versionRef = (boardId: string, revision: number) => getFirestore().doc(sceneVersionPath(boardId, revision))
export const versionsCollection = (boardId: string) => getFirestore().collection(sceneVersionsPath(boardId))
export const deltasCollection = (boardId: string) => getFirestore().collection(sceneDeltasPath(boardId))

/** Millis of a Firestore Timestamp (or anything with `toMillis()`); NaN otherwise. */
export const millis = (value: unknown): number =>
  typeof (value as { toMillis?: unknown })?.toMillis === 'function' ? (value as { toMillis(): number }).toMillis() : Number.NaN

export function writeReason(value: unknown): SceneWriteReason {
  return (SCENE_WRITE_REASONS as readonly unknown[]).includes(value) ? (value as SceneWriteReason) : 'edit'
}

/** Minimal shape check for a head read from Firestore (format 2, or 3 with deltas); null if unusable. */
export function readHead(data: DocumentData | undefined): AdminSceneHead | null {
  if (
    !data ||
    !(HEAD_FORMAT_VERSIONS as readonly unknown[]).includes(data.formatVersion) ||
    !isRevision(data.revision) ||
    typeof data.objectPath !== 'string'
  )
    return null
  return data as AdminSceneHead
}

const finiteOr = (value: unknown, fallback: number): number => (Number.isFinite(value) ? (value as number) : fallback)

/** Build a version document that keeps the object a head pointed at. */
export function versionFromHead(
  head: AdminSceneHead,
  keptBecause: VersionKeepReason,
  fileIds: string[] | null,
  verified?: { sha256: string; sizeBytes: number; elementCount: number },
): AdminSceneVersion {
  const reason = writeReason(head.reason)
  const named = reason === 'named'
  const createdAtMs = finiteOr(millis(head.updatedAt), Date.now())
  const expires = versionExpiresAtMs(createdAtMs, named)
  return {
    formatVersion: FORMAT_VERSION,
    revision: head.revision,
    objectPath: head.objectPath,
    sha256: verified?.sha256 ?? (typeof head.sha256 === 'string' ? head.sha256 : null),
    sizeBytes: verified?.sizeBytes ?? finiteOr(head.sizeBytes, 0),
    elementCount: verified?.elementCount ?? finiteOr(head.elementCount, 0),
    fileIds,
    createdAt: Timestamp.fromMillis(createdAtMs),
    createdBy: typeof head.updatedBy === 'string' ? head.updatedBy : null,
    reason,
    keptBecause,
    label: named && typeof head.label === 'string' ? head.label : null,
    expiresAt: expires === null ? null : Timestamp.fromMillis(expires),
  }
}

/** Newest version by revision, or null. */
export async function latestVersion(boardId: string): Promise<AdminSceneVersion | null> {
  const snapshot = await versionsCollection(boardId).orderBy('revision', 'desc').limit(1).get()
  return snapshot.empty ? null : (snapshot.docs[0].data() as AdminSceneVersion)
}

/** True if any version document references `objectPath`. */
export async function versionReferencesObject(boardId: string, objectPath: string): Promise<boolean> {
  const snapshot = await versionsCollection(boardId).where('objectPath', '==', objectPath).limit(1).get()
  return !snapshot.empty
}
