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
  const readHead = async (boardId: string, source: 'server' | 'default' | 'fresh'): Promise<SceneHead | null> => {
    const reference = doc(firestore, sceneHeadPath(boardId))
    if (source === 'fresh')
      return runTransaction(firestore, async (transaction) => {
        const snapshot = await transaction.get(reference)
        return snapshot.exists() ? (snapshot.data() as SceneHead) : null
      })
    const snapshot = source === 'server' ? await getDocFromServer(reference) : await getDoc(reference)
    return snapshot.exists() ? (snapshot.data() as SceneHead) : null
  }
  return {
    uid: deps.uid,
    readHead,

    watchHead(boardId, onHead, onError) {
      return onSnapshot(
        doc(firestore, sceneHeadPath(boardId)),
        (snapshot) => onHead(snapshot.exists() ? (snapshot.data() as SceneHead) : null),
        onError,
      )
    },

    /**
     * One write, with the security rules as the compare-and-swap (dev stress 2026-11-27, finding 8:
     * the read + commit transaction took 1.5 s and capped a board at 20-35 commits per minute).
     *
     * - Update (a head exists): the rules accept it only if `revision == stored revision + 1`, and
     *   Firestore evaluates them against the stored document at commit time, so of two writers on
     *   the same base exactly one wins and the other is denied.
     * - Create (`baseRevision` null): `set` on an existing head is evaluated as an update, whose
     *   `revision == 1` can never be the stored revision + 1, so a second creator is denied too.
     * - A denial whose re-read shows the head moved is a lost race: the newer head is returned.
     *   A denial on an unchanged head is rethrown (the store re-checks it, then treats it as real).
     *
     * It is sent as a transaction without reads: that is a single commit request, it fails fast
     * offline instead of waiting in the SDK's write queue, and it never applies the write to the
     * local cache, so the head listener only ever sees heads the server accepted.
     */
    async commitHead(boardId, baseRevision, write: HeadWrite): Promise<CommitOutcome> {
      const reference = doc(firestore, sceneHeadPath(boardId))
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
      try {
        await runTransaction(firestore, (transaction) => {
          // Only fields the client owns on update; ownerId/projectId never change (rules).
          if (baseRevision !== null) transaction.update(reference, fields)
          // First write binds the board id to its owner (B20); rules reject other owners.
          else transaction.set(reference, { ...fields, ownerId: write.ownerId, projectId: write.projectId })
          return Promise.resolve()
        })
      } catch (error) {
        const code = String((error as { code?: unknown })?.code ?? '')
        if (code !== 'permission-denied' && code !== 'not-found') throw error
        // Strongly consistent: a listener-served read can still show our base after a peer's commit,
        // which would turn an ordinary lost race into a permanent "blocked" (dev E2E, 2026-11-28).
        const current = await readHead(boardId, 'fresh')
        if ((current?.revision ?? null) === baseRevision) throw error
        return { ok: false, current }
      }
      // The caller's binding comes from the head it based this write on (or the board, when new).
      const head: SceneHead = {
        ...fields,
        ownerId: write.ownerId,
        projectId: write.projectId,
        updatedAt: Date.now(),
      }
      return { ok: true, head }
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
