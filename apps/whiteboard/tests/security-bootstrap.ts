// Loaded only by the security browser harness (tests/security-dev-server.mjs), never by the
// application entrypoint. The app connects to the demo emulators itself (VITE_USE_FIREBASE_EMULATOR).
import * as firebase from '../src/lib/firebase'
import * as auth from 'firebase/auth'
import * as firestore from 'firebase/firestore'
import * as database from 'firebase/database'
import * as storage from 'firebase/storage'

const app = firebase.getFirebaseApp()!
if (
  app.options.projectId !== 'demo-whiteboard-security' ||
  import.meta.env.VITE_USE_FIREBASE_EMULATOR !== 'true' ||
  location.hostname !== '127.0.0.1'
) {
  throw new Error('Security fixtures require the local demo project')
}
;(window as any).__security = {
  firebase,
  auth,
  firestore,
  database,
  storage,
  workspace: await import('../src/features/workspace/workspace-api'),
  sharing: await import('../src/features/sharing/sharing-service'),
  scenes: await import('../src/features/scenes/scene-reader-v2'),
}
await import('../src/main')
