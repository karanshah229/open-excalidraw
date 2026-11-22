import { createUserWithEmailAndPassword, signInAnonymously, signInWithCustomToken, type Auth } from 'firebase/auth'
import { doc, getDoc, getDocFromServer } from 'firebase/firestore'
import { get, goOffline, goOnline, ref } from 'firebase/database'
import { getFirebaseAuth, getFirebaseApp, getFirebaseRtdb, getFirestoreDb } from '../src/lib/firebase'
import { sharingService, type BoardShareConfig } from '../src/features/sharing/sharing-service'
import { workspaceApi, workspaceStore } from '../src/features/workspace/workspace-api'
import { sceneReader } from '../src/features/scenes/scene-reader'
import { commitV2Scene, ensureV2Head } from '../src/features/scenes/scene-reader-v2'
import { localKeyValueBackend } from '../src/features/board-core/services'
export { updateProfile, signOut, signInAnonymously } from 'firebase/auth'

function requireDemoEmulators() {
  if (
    import.meta.env.VITE_USE_FIREBASE_EMULATOR !== 'true' ||
    !getFirebaseApp()?.options.projectId?.startsWith('demo-') ||
    !['localhost', '127.0.0.1'].includes(location.hostname)
  )
    throw new Error('Regression owners must be provisioned in local demo emulators.')
}

/** Registered owners are required by project management; guests remain anonymous. */
export async function signInOwner(auth: Auth) {
  requireDemoEmulators()
  await auth.authStateReady()
  const credential = await createUserWithEmailAndPassword(
    auth,
    `regression-${crypto.randomUUID()}@example.com`,
    'fixture-password',
  )
  localStorage.removeItem('agentic-whiteboard:e2e-user')
  await workspaceApi.activateCloudWorkspace(credential.user.uid)
  return credential
}


/** Authenticate an isolated browser context as an existing fixture owner. */
export async function signInOwnerWithToken(auth: Auth, token: string) {
  requireDemoEmulators()
  const credential = await signInWithCustomToken(auth, token)
  await workspaceApi.activateCloudWorkspace(credential.user.uid)
  return credential
}

type SeedScene = { elements?: readonly unknown[]; appState?: Record<string, unknown>; files?: Record<string, unknown> }
type SeedBoard = { id: string; projectId: string; name: string; scene?: SeedScene } & Record<string, unknown>

const coreScene = (scene: SeedScene) => ({
  elements: (scene.elements ?? []) as never,
  appState: (scene.appState ?? {}) as never,
  files: (scene.files ?? {}) as never,
})

/** True when a registered user with an active cloud workspace is signed in. */
function cloudOwner() {
  const user = getFirebaseAuth()?.currentUser
  return Boolean(user && !user.isAnonymous)
}

/**
 * Seeds a board with a chosen id (replaces the removed `workspaceApi.saveBoard` in tests).
 * Cloud owner: the workspace syncs metadata only, so the metadata is flushed, the first v2
 * head is written (bound to the real owner and project, B20) and the scene is committed
 * through the v2 write path. Local-only workspace: the scene is kept in the local store,
 * which is what a local-only board opens from.
 */
export async function seedBoard(document: SeedBoard) {
  requireDemoEmulators()
  await getFirebaseAuth()?.authStateReady()
  const timestamp = new Date().toISOString()
  const cloud = cloudOwner()
  const scene = document.scene ?? { elements: [], appState: {} }
  const saved = await workspaceStore.saveBoard({
    active: true,
    createdAt: timestamp,
    updatedAt: timestamp,
    revision: 0,
    baseRevision: 0,
    syncAttempts: 0,
    nextSyncAt: null,
    lastSyncError: null,
    ...document,
    syncStatus: 'local-only',
    // Cloud boards open from the v2 head; an empty local scene also keeps the one-time v1
    // draft import (legacy-draft.ts) from re-importing the seed.
    scene: cloud ? { elements: [], appState: {} } : scene,
  } as never)
  if (!cloud) return saved
  await workspaceApi.flushCloud()
  if (!(await workspaceApi.ensureBoardInCloud(document.id))) throw new Error('Seeded board metadata did not reach the cloud.')
  const outcome = await ensureV2Head(document.id, document.projectId)
  if (outcome.status === 'skipped') throw new Error(`Seeded board head was not created: ${outcome.reason}`)
  if (scene.elements?.length)
    await commitV2Scene(document.id, coreScene(scene), {
      ownerId: getFirebaseAuth()!.currentUser!.uid,
      projectId: document.projectId,
    })
  return saved
}

/** Seed the actual owned board and publish policy through the application callable. */
export async function seedSharedBoard(config: BoardShareConfig) {
  requireDemoEmulators()
  const auth = getFirebaseAuth()!
  await auth.authStateReady()
  if (!auth.currentUser || auth.currentUser.isAnonymous) await signInOwner(auth)
  const uid = auth.currentUser!.uid
  await workspaceApi.activateCloudWorkspace(uid)
  let board = await workspaceApi.loadBoard(config.boardId)
  let seeded = false
  if (!board) {
    const project = await workspaceApi.createProject(`Regression ${config.boardName}`)
    board = await seedBoard({ id: config.boardId, projectId: project.id, name: config.boardName, scene: config.scene })
    seeded = true
  }
  await workspaceApi.flushCloud()
  await sharingService.saveShareConfig(
    { ...config, ownerId: uid, projectId: board.projectId },
    { workspaceFlushed: true },
  )
  const snapshot = await getDoc(doc(getFirestoreDb()!, 'boardShares', config.boardId))
  if (!snapshot.exists() || snapshot.data().pending) throw new Error('Regression board policy was not published.')
  if (seeded) return
  // A board that existed before (seeded by the test or created in the workspace): make sure
  // it has its v2 head, and commit the shared scene when the head does not have it yet.
  const outcome = await ensureV2Head(config.boardId, board.projectId)
  if (outcome.status === 'skipped') throw new Error(`Regression board head was not created: ${outcome.reason}`)
  if (config.scene?.elements?.length) {
    const current = await sceneReader.load(config.boardId)
    const liveIds = new Set(current?.scene.elements.filter((element: any) => !element.isDeleted).map((element: any) => element.id))
    if (!config.scene.elements.every((element: any) => element.isDeleted || liveIds.has(element.id)))
      await commitV2Scene(config.boardId, coreScene(config.scene), { ownerId: uid, projectId: board.projectId })
  }
}

/** Prepare an isolated anonymous participant before navigating to the test board. */
export async function signInGuest() {
  requireDemoEmulators()
  const auth = getFirebaseAuth()!
  await auth.authStateReady()
  if (auth.currentUser && !auth.currentUser.isAnonymous)
    throw new Error('Guest fixture must use an isolated browser context.')
  if (!auth.currentUser) await signInAnonymously(auth)
}

/** Read the authoritative policy through the same Firebase module as the app. */
export async function readBoardSharePolicy(boardId: string) {
  requireDemoEmulators()
  return (await getDocFromServer(doc(getFirestoreDb()!, 'boardShares', boardId))).data()
}

/** The board's v2 room session list (`rooms/{id}/sessions`, own session included), read through the app's RTDB client. */
export async function readRoomSessionsForRegression(boardId: string) {
  requireDemoEmulators()
  const db = getFirebaseRtdb()!
  return (await get(ref(db, `rooms/${boardId}/sessions`))).val() ?? {}
}

/** The latest committed v2 scene (`sceneHeads/{id}` + its Storage object, images hydrated). */
export async function readCommittedScene(boardId: string) {
  requireDemoEmulators()
  return sceneReader.load(boardId)
}

/**
 * Saves a whole scene through the v2 write path (Storage object + head CAS, LWW merge on
 * conflict), like another device's save. The board must already have a head.
 */
export async function commitSceneForRegression(boardId: string, scene: Parameters<typeof commitV2Scene>[1]) {
  requireDemoEmulators()
  return commitV2Scene(boardId, scene, { ownerId: null, projectId: null })
}

/**
 * The v2 local scene record of this identity for a board (IndexedDB `scenes` store of the
 * board core): the latest local scene with image bytes and its `pending` flag (an edit not yet
 * covered by the cloud head). Replaces v1's shared-scene drafts and outbox in tests.
 */
export async function readLocalDraft(boardId: string) {
  requireDemoEmulators()
  const uid = getFirebaseAuth()?.currentUser?.uid ?? null
  return (await localKeyValueBackend().get<any>('scenes', `${uid ?? 'local'}:${boardId}`)) ?? null
}

/** Drops or restores this tab's RTDB connection (laptop sleep/wake without a page reload). */
export function setRtdbConnected(connected: boolean) {
  requireDemoEmulators()
  const db = getFirebaseRtdb()!
  if (connected) goOnline(db)
  else goOffline(db)
}
