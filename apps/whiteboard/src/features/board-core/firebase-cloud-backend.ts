/** Firebase implementation of `CloudBackend` (Firestore head/versions + Storage objects). */
import {
  collection,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  limit as limitTo,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  where,
  type Firestore,
} from 'firebase/firestore'
import { deleteObject, getBytes, getMetadata, ref, uploadBytes, type FirebaseStorage } from 'firebase/storage'
import type { CloudBackend, CommitOutcome, HeadWrite } from './cloud-backend'
import {
  SCENE_FORMAT_VERSION,
  sceneHeadPath,
  sceneVersionPath,
  sceneVersionsPath,
  type SceneHead,
  type SceneVersion,
} from './format'

export interface FirebaseCloudBackendDeps {
  firestore: Firestore
  storage: FirebaseStorage
  /** Current uid (anonymous included). */
  uid: () => string | null
}

class NotSignedInError extends Error {
  readonly code = 'permission-denied'
  constructor() {
    super('Sign-in required to save to the cloud')
  }
}

export function createFirebaseCloudBackend(deps: FirebaseCloudBackendDeps): CloudBackend {
  const { firestore, storage } = deps
  return {
    uid: deps.uid,

    async readHead(boardId, source) {
      const reference = doc(firestore, sceneHeadPath(boardId))
      const snapshot = source === 'server' ? await getDocFromServer(reference) : await getDoc(reference)
      return snapshot.exists() ? (snapshot.data() as SceneHead) : null
    },

    watchHead(boardId, onHead, onError) {
      return onSnapshot(
        doc(firestore, sceneHeadPath(boardId)),
        (snapshot) => onHead(snapshot.exists() ? (snapshot.data() as SceneHead) : null),
        onError,
      )
    },

    commitHead(boardId, baseRevision, write: HeadWrite): Promise<CommitOutcome> {
      const reference = doc(firestore, sceneHeadPath(boardId))
      return runTransaction(firestore, async (transaction): Promise<CommitOutcome> => {
        const snapshot = await transaction.get(reference)
        const current = snapshot.exists() ? (snapshot.data() as SceneHead) : null
        if ((current?.revision ?? null) !== baseRevision) return { ok: false, current }
        const uid = deps.uid()
        if (!uid) throw new NotSignedInError()
        const fields = {
          formatVersion: SCENE_FORMAT_VERSION,
          revision: (baseRevision ?? 0) + 1,
          objectPath: write.objectPath,
          sha256: write.sha256,
          sizeBytes: write.sizeBytes,
          elementCount: write.elementCount,
          updatedAt: serverTimestamp(),
          updatedBy: uid,
          reason: write.reason,
          label: write.label ?? null,
        }
        if (current) {
          // Only fields the client owns; ownerId/projectId never change (rules).
          transaction.update(reference, fields)
          return { ok: true, head: { ...current, ...fields, updatedAt: Date.now() } }
        }
        // First write binds the board id to its owner (B20); rules reject other owners.
        const created = { ...fields, ownerId: write.ownerId, projectId: write.projectId }
        transaction.set(reference, created)
        return { ok: true, head: { ...created, updatedAt: Date.now() } }
      })
    },

    async putObject(path, bytes, contentType, metadata) {
      await uploadBytes(ref(storage, path), bytes, { contentType, customMetadata: metadata })
    },

    async getObject(path) {
      return new Uint8Array(await getBytes(ref(storage, path)))
    },

    async deleteObject(path) {
      await deleteObject(ref(storage, path))
    },

    async objectExists(path) {
      try {
        await getMetadata(ref(storage, path))
        return true
      } catch (error) {
        if ((error as { code?: string })?.code === 'storage/object-not-found') return false
        throw error
      }
    },

    async listVersions(boardId, options) {
      const base = collection(firestore, sceneVersionsPath(boardId))
      const constraints = [
        ...(options.beforeRevision != null ? [where('revision', '<', options.beforeRevision)] : []),
        orderBy('revision', 'desc'),
        limitTo(options.limit),
      ]
      const snapshot = await getDocs(query(base, ...constraints))
      return snapshot.docs.map((entry) => entry.data() as SceneVersion)
    },

    async readVersion(boardId, revision) {
      const snapshot = await getDoc(doc(firestore, sceneVersionPath(boardId, revision)))
      return snapshot.exists() ? (snapshot.data() as SceneVersion) : null
    },
  }
}
