/** Firebase implementation of `CloudBackend` (Firestore head/versions + Storage objects). */
import {
  Bytes,
  collection,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getDocsFromServer,
  limit as limitTo,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  startAfter,
  where,
  type DocumentSnapshot,
  type Firestore,
  type QuerySnapshot,
} from 'firebase/firestore'
import { deleteObject, getBytes, getMetadata, ref, uploadBytes, type FirebaseStorage } from 'firebase/storage'
import type { CloudBackend, CommitOutcome, HeadWrite, SceneDeltaRecord } from './cloud-backend'
import {
  DELTA_FORMAT_VERSION,
  HEAD_WRITE_FORMAT_VERSION,
  sceneDeltaPath,
  sceneDeltasPath,
  sceneHeadPath,
  sceneVersionPath,
  sceneVersionsPath,
  type SceneHead,
  type SceneVersion,
} from './format'

/** Delta documents per query page (compaction normally keeps a board under 64 pending). */
const DELTA_PAGE_SIZE = 500

/** A delta document as the port hands it out (bytes from Firestore `Bytes`, `createdAt` in ms). */
function deltaRecord(snapshot: DocumentSnapshot): SceneDeltaRecord {
  const body = snapshot.get('body') as { toUint8Array?: () => Uint8Array } | null
  const createdAt = snapshot.get('createdAt', { serverTimestamps: 'estimate' }) as { toMillis?: () => number } | null
  return {
    id: snapshot.id,
    baseRevision: Number(snapshot.get('baseRevision') ?? 0),
    body: body?.toUint8Array?.() ?? new Uint8Array(),
    sizeBytes: Number(snapshot.get('sizeBytes') ?? 0),
    elementCount: Number(snapshot.get('elementCount') ?? 0),
    createdAt: createdAt?.toMillis?.() ?? Date.now(),
    createdBy: String(snapshot.get('createdBy') ?? ''),
  }
}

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
     * From the server, like the head reads of a load or a recovery; paged on `createdAt` and the
     * document id. Keep this query different from watchDeltas': with the same query, a server read
     * made while the listener runs joins the listener's target and returns its current view, which
     * can lag a delta just committed (dev E2E 2026-12-06: a head read right after "synced" missed
     * the last edit). The price is that a load and the listener that follows each download the
     * pending deltas once.
     */
    async listDeltas(boardId) {
      const deltas = collection(firestore, sceneDeltasPath(boardId))
      const records: SceneDeltaRecord[] = []
      let last: DocumentSnapshot | null = null
      for (;;) {
        const page: QuerySnapshot = await getDocsFromServer(
          query(deltas, orderBy('createdAt'), ...(last ? [startAfter(last)] : []), limitTo(DELTA_PAGE_SIZE)),
        )
        for (const entry of page.docs) records.push(deltaRecord(entry))
        if (page.docs.length < DELTA_PAGE_SIZE) return records
        last = page.docs[page.docs.length - 1]
      }
    },

    watchDeltas(boardId, onChanges, onError) {
      return onSnapshot(
        collection(firestore, sceneDeltasPath(boardId)),
        (snapshot) => {
          const added: SceneDeltaRecord[] = []
          const removed: string[] = []
          // Deltas are never updated; 'modified' only resolves a pending server timestamp.
          for (const change of snapshot.docChanges())
            if (change.type === 'removed') removed.push(change.doc.id)
            else added.push(deltaRecord(change.doc))
          if (added.length || removed.length) onChanges({ added, removed })
        },
        onError,
      )
    },

    /**
     * A set in a transaction without reads, as commitHead: one commit request that fails fast
     * offline and is never applied to the local cache, so the delta listener only sees accepted
     * deltas. The rules allow create only; a set on an existing id is an update, which they deny.
     */
    async createDelta(boardId, deltaId, delta) {
      const uid = deps.uid()
      if (!uid) throw new NotSignedInError()
      const reference = doc(firestore, sceneDeltaPath(boardId, deltaId))
      await runTransaction(firestore, (transaction) => {
        transaction.set(reference, {
          formatVersion: DELTA_FORMAT_VERSION,
          baseRevision: delta.baseRevision,
          body: Bytes.fromUint8Array(delta.body),
          sizeBytes: delta.body.byteLength,
          elementCount: delta.elementCount,
          createdAt: serverTimestamp(),
          createdBy: uid,
        })
        return Promise.resolve()
      })
    },

    async readDelta(boardId, deltaId) {
      const snapshot = await getDocFromServer(doc(firestore, sceneDeltaPath(boardId, deltaId)))
      return snapshot.exists() ? deltaRecord(snapshot) : null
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
        formatVersion: write.formatVersion ?? HEAD_WRITE_FORMAT_VERSION,
        revision: (baseRevision ?? 0) + 1,
        objectPath: write.objectPath,
        sha256: write.sha256,
        sizeBytes: write.sizeBytes,
        elementCount: write.elementCount,
        updatedAt: serverTimestamp(),
        updatedBy: uid,
        reason: write.reason,
        label: write.label ?? null,
        // An update merges into the stored head: after a compaction it holds real values, which the
        // rules refuse on a client write, so every client write resets them (delta saves).
        foldedCount: 0,
        foldedThrough: null,
        foldedDigest: null,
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
