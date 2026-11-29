/**
 * Wiring: concrete backends for `createV2BoardSession`.
 * - `defaultBoardCoreServices()` uses the app's Firebase singletons (lib/firebase.ts).
 * - `connectEmulatorServices()` builds an isolated Firebase app against local
 *   emulators (Node tests, scripts); it lives here so the SDK instance and the
 *   board-core modules share one module graph.
 */
import { deleteApp, initializeApp, type FirebaseApp } from 'firebase/app'
import { connectAuthEmulator, getAuth, signInAnonymously, type Auth } from 'firebase/auth'
import { connectDatabaseEmulator, getDatabase, goOffline, goOnline, type Database } from 'firebase/database'
import {
  connectFirestoreEmulator,
  disableNetwork,
  enableNetwork,
  initializeFirestore,
  terminate,
  type Firestore,
} from 'firebase/firestore'
import { connectStorageEmulator, getStorage, type FirebaseStorage } from 'firebase/storage'
import { getFirebaseAuth, getFirebaseRtdb, getFirebaseStorage, getFirestoreDb } from '../../lib/firebase'
import type { CloudBackend } from './cloud-backend'
import { createFirebaseCloudBackend } from './firebase-cloud-backend'
import { createFirebaseRoomTransport, type InstrumentedRoomTransport } from './firebase-room-transport'
import { MemoryKeyValueBackend, createIndexedDbBackend, type KeyValueBackend } from './local-scene-store'
import { deviceObjectCache, withObjectCache } from './object-cache'

export interface BoardCoreServices {
  uid(): string | null
  cloud: CloudBackend
  createRoom(boardId: string, sessionId?: string): InstrumentedRoomTransport
  local: KeyValueBackend
}

let sharedLocal: KeyValueBackend | null = null

/**
 * App wiring; null when Firebase is not configured. Local-only boards still open then:
 * `useBoardSession` falls back to `localKeyValueBackend()`.
 */
export function defaultBoardCoreServices(): BoardCoreServices | null {
  const auth = getFirebaseAuth()
  const firestore = getFirestoreDb()
  const storage = getFirebaseStorage()
  const rtdb = getFirebaseRtdb()
  if (!auth || !firestore || !storage || !rtdb) return null
  const uid = () => auth.currentUser?.uid ?? null
  const cloud = createFirebaseCloudBackend({ firestore, storage, uid })
  const objects = deviceObjectCache()
  return {
    uid,
    cloud: objects ? withObjectCache(cloud, objects) : cloud,
    createRoom: (boardId, sessionId) => createFirebaseRoomTransport({ rtdb, boardId, uid, sessionId }),
    local: localKeyValueBackend(),
  }
}

/** One IndexedDB backend per page (memory when IndexedDB is unavailable). */
export function localKeyValueBackend(): KeyValueBackend {
  sharedLocal ??= typeof indexedDB === 'undefined' ? new MemoryKeyValueBackend() : createIndexedDbBackend()
  return sharedLocal
}

export interface EmulatorConfig {
  projectId: string
  host?: string
  appName?: string
  ports: { auth: number; firestore: number; database: number; storage: number }
}

export interface EmulatorServices extends BoardCoreServices {
  app: FirebaseApp
  auth: Auth
  firestore: Firestore
  storage: FirebaseStorage
  rtdb: Database
  signIn(): Promise<string>
  /** Simulates losing the network for Firestore and RTDB. */
  setNetwork(online: boolean): Promise<void>
  close(): Promise<void>
}

export function connectEmulatorServices(config: EmulatorConfig): EmulatorServices {
  if (!config.projectId.startsWith('demo-')) throw new Error('Emulator services require a demo-* project id')
  const host = config.host ?? '127.0.0.1'
  const app = initializeApp(
    {
      apiKey: 'demo-key',
      projectId: config.projectId,
      appId: `1:0:web:${config.appName ?? 'v2'}`,
      storageBucket: `${config.projectId}.appspot.com`,
      databaseURL: `https://${config.projectId}-default-rtdb.firebaseio.com`,
    },
    config.appName ?? `board-core-${crypto.randomUUID()}`,
  )
  const auth = getAuth(app)
  connectAuthEmulator(auth, `http://${host}:${config.ports.auth}`, { disableWarnings: true })
  const firestore = initializeFirestore(app, {})
  connectFirestoreEmulator(firestore, host, config.ports.firestore)
  const rtdb = getDatabase(app)
  connectDatabaseEmulator(rtdb, host, config.ports.database)
  const storage = getStorage(app)
  connectStorageEmulator(storage, host, config.ports.storage)
  const uid = () => auth.currentUser?.uid ?? null
  return {
    app,
    auth,
    firestore,
    storage,
    rtdb,
    uid,
    cloud: createFirebaseCloudBackend({ firestore, storage, uid }),
    createRoom: (boardId, sessionId) => createFirebaseRoomTransport({ rtdb, boardId, uid, sessionId }),
    local: new MemoryKeyValueBackend(),
    async signIn() {
      const credential = await signInAnonymously(auth)
      return credential.user.uid
    },
    async setNetwork(online) {
      if (online) {
        goOnline(rtdb)
        await enableNetwork(firestore)
      } else {
        goOffline(rtdb)
        await disableNetwork(firestore)
      }
    },
    async close() {
      goOffline(rtdb)
      await terminate(firestore).catch(() => {})
      await deleteApp(app).catch(() => {})
    },
  }
}
