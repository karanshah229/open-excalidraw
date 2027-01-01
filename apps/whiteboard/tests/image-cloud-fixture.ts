/**
 * Cloud image fixtures for the v2 board core (tests/image-persistence.test.mjs --cloud,
 * tests/deleted-project-sync.test.mjs). Demo emulators only.
 *
 * v2 image model: bytes live once at Storage `boards/{boardId}/files/{fileId}` (immutable,
 * client-created, rules-gated by the board's access); the head's gzip scene object carries file
 * metadata only (`files`, `fileIds`). There is no asset gateway callable any more.
 */
import { deleteApp, initializeApp } from 'firebase/app'
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth, signInAnonymously, signOut } from 'firebase/auth'
import { connectStorageEmulator, deleteObject, getBytes, getStorage, ref, uploadBytes } from 'firebase/storage'
import { convertToExcalidrawElements } from '@excalidraw/excalidraw'
import { getFirebaseApp, getFirebaseAuth, getFirebaseStorage } from '../src/lib/firebase'
import { workspaceApi } from '../src/features/workspace/workspace-api'
import { sharingService } from '../src/features/sharing/sharing-service'
import { boardCoreServices, commitV2Scene, ensureV2Head } from '../src/features/scenes/scene-reader-v2'
import { sceneReader } from '../src/features/scenes/scene-reader'
import { decodeSceneObject, fileObjectPath } from '../src/features/board-core/format'
import { decodeDeltas, foldDeltas } from '../src/features/board-core/scene-deltas'
import { localKeyValueBackend } from '../src/features/board-core/services'
import { patchEmulatorDocument } from './emulator-document-fixture'

function requireDemoEmulators() {
  if (import.meta.env.VITE_USE_FIREBASE_EMULATOR !== 'true' || !getFirebaseApp()?.options.projectId?.startsWith('demo-'))
    throw new Error('Cloud image fixtures require the demo emulators.')
}

const outcome = (promise: Promise<unknown>) =>
  promise.then(
    () => 'ok',
    (error: any) => String(error?.code ?? error?.message ?? error),
  )

function imageScene(dataURL: string, id = 'image') {
  return {
    elements: convertToExcalidrawElements(
      [{ id, type: 'image', fileId: 'asset', status: 'saved', x: 100, y: 100, width: 180, height: 120 }] as any,
      { regenerateIds: false },
    ) as any[],
    appState: {} as any,
    files: { asset: { id: 'asset', dataURL, mimeType: 'image/png', created: 1 } } as any,
  }
}

/** Signs in a fresh registered owner (project management rejects anonymous identities). */
async function signInFreshOwner() {
  const auth = getFirebaseAuth()!
  await auth.authStateReady()
  if (auth.currentUser) {
    workspaceApi.deactivateCloudWorkspace()
    await signOut(auth)
  }
  const { user } = await createUserWithEmailAndPassword(auth, `images-${crypto.randomUUID()}@example.com`, 'test-password')
  // The account UI hides anonymous users; the existing development identity hook shows this one.
  localStorage.setItem('agentic-whiteboard:e2e-user', JSON.stringify({ uid: user.uid, displayName: 'Image regression' }))
  await workspaceApi.activateCloudWorkspace(user.uid)
  return user
}

/** Creates a cloud board whose first head holds one image element (`asset`). */
async function createImageBoard(projectId: string, name: string, dataURL: string) {
  const uid = getFirebaseAuth()!.currentUser!.uid
  const board = await workspaceApi.createBoard(projectId, name)
  await workspaceApi.flushCloud()
  if (!(await workspaceApi.ensureBoardInCloud(board.id))) throw new Error('Board metadata did not reach the cloud.')
  const ensured = await ensureV2Head(board.id, projectId)
  if (ensured.status === 'skipped') throw new Error(`No head for ${board.id}: ${ensured.reason}`)
  await commitV2Scene(board.id, imageScene(dataURL), { ownerId: uid, projectId })
  return board.id
}

/** The committed scene as stored, pending deltas included (no hydration): file metadata only. */
export async function rawHeadObject(boardId: string) {
  requireDemoEmulators()
  const cloud = boardCoreServices()!.cloud
  const head = await cloud.readHead(boardId, 'server')
  if (!head) return null
  const object = foldDeltas(
    await decodeSceneObject(await cloud.getObject(head.objectPath)),
    await decodeDeltas(await cloud.listDeltas(boardId)),
  )
  return { revision: head.revision, fileIds: object.fileIds, files: object.files as Record<string, any>, elements: object.elements as any[] }
}

/** A second, independent anonymous Firebase client (another person's browser). */
async function visitor() {
  const app = initializeApp(getFirebaseApp()!.options, `image-visitor-${crypto.randomUUID()}`)
  const host = window.location.hostname
  const auth = getAuth(app)
  connectAuthEmulator(auth, `http://${host}:${Number(import.meta.env.VITE_FIREBASE_AUTH_EMULATOR_PORT || 9099)}`, {
    disableWarnings: true,
  })
  const storage = getStorage(app)
  connectStorageEmulator(storage, host, Number(import.meta.env.VITE_FIREBASE_STORAGE_EMULATOR_PORT || 9199))
  await signInAnonymously(auth)
  return {
    read: (path: string) => outcome(getBytes(ref(storage, path))),
    upload: (path: string, bytes: Uint8Array) => outcome(uploadBytes(ref(storage, path), bytes, { contentType: 'image/png' })),
    close: () => deleteApp(app),
  }
}

const pngBytes = (dataURL: string) => Uint8Array.from(atob(dataURL.split(',')[1]), (c) => c.charCodeAt(0))

async function share(boardId: string, projectId: string, generalAccess: 'restricted' | 'anyone_with_link', generalRole: 'viewer' | 'editor') {
  const config = await sharingService.getShareConfig(boardId)
  await sharingService.saveShareConfig({ ...config, projectId, generalAccess, generalRole })
}

/**
 * Private and link-shared boards with one image each: the head objects hold no bytes; the
 * bytes round-trip through Storage; an anonymous outsider cannot read the private image but
 * can read the shared one (and the share reader hydrates it).
 */
export async function exerciseCloudAssets(dataURL: string) {
  requireDemoEmulators()
  await signInFreshOwner()
  const project = await workspaceApi.createProject('Cloud image regression')
  const privateId = await createImageBoard(project.id, 'Private image', dataURL)
  const sharedId = await createImageBoard(project.id, 'Shared image', dataURL)
  await share(sharedId, project.id, 'anyone_with_link', 'editor')
  const [privateObject, sharedObject] = await Promise.all([rawHeadObject(privateId), rawHeadObject(sharedId)])
  const privateRestored = (await sceneReader.load(privateId))?.scene.files?.asset?.dataURL
  const guest = await visitor()
  try {
    const sharedRestored = await (async () => {
      // Read as the guest through the app's share reader: sign the app out and in anonymously.
      workspaceApi.deactivateCloudWorkspace()
      await signOut(getFirebaseAuth()!)
      await signInAnonymously(getFirebaseAuth()!)
      const shared = await sharingService.getSharedBoard(sharedId)
      return (shared.config as any)?.scene?.files?.asset?.dataURL
    })()
    return {
      privateId,
      sharedId,
      privateFileIds: privateObject?.fileIds ?? [],
      privateInlineBytes: privateObject?.files.asset?.dataURL ?? '',
      sharedInlineBytes: sharedObject?.files.asset?.dataURL ?? '',
      privateRestored,
      sharedRestored,
      privateOutsiderRead: await guest.read(fileObjectPath(privateId, 'asset')),
      sharedOutsiderRead: await guest.read(fileObjectPath(sharedId, 'asset')),
    }
  } finally {
    await guest.close()
  }
}

/** Three position-only saves of an existing image (a fresh store each time, like new tabs). */
export async function moveImage(boardId: string) {
  requireDemoEmulators()
  await getFirebaseAuth()!.authStateReady()
  for (let move = 1; move <= 3; move++) {
    const current = (await sceneReader.load(boardId))!.scene
    await commitV2Scene(
      boardId,
      {
        elements: current.elements.map((element: any) => ({
          ...element,
          x: move * 20,
          y: move * 10,
          version: Number(element.version) + 1,
        })) as never,
        appState: current.appState as never,
        files: current.files as never,
      },
      { ownerId: null, projectId: null },
    )
  }
  const object = (await rawHeadObject(boardId))!
  return { x: object.elements[0].x, fileId: object.elements[0].fileId }
}

/** Position of the image in the committed head, and whether the object inlines bytes. */
export async function readCommittedPosition(boardId: string) {
  requireDemoEmulators()
  const object = (await rawHeadObject(boardId))!
  const image = object.elements.find((element) => element.fileId === 'asset')
  return { x: image?.x, y: image?.y, dataURL: object.files.asset?.dataURL ?? '' }
}

/** A private (unshared) board with one image, owned by a fresh registered user. */
export async function createPrivateImageBoard(dataURL: string) {
  requireDemoEmulators()
  const auth = getFirebaseAuth()!
  await auth.authStateReady()
  if (!auth.currentUser || auth.currentUser.isAnonymous) await signInFreshOwner()
  else {
    localStorage.setItem('agentic-whiteboard:e2e-user', JSON.stringify({ uid: auth.currentUser.uid, displayName: 'Image regression' }))
    await workspaceApi.activateCloudWorkspace(auth.currentUser.uid)
  }
  const project = await workspaceApi.createProject('Share dialog regression')
  return createImageBoard(project.id, 'Share an image', dataURL)
}

/** Can an anonymous outsider read this board's image bytes right now? */
export async function outsiderCanReadImage(boardId: string) {
  requireDemoEmulators()
  const guest = await visitor()
  try {
    return (await guest.read(fileObjectPath(boardId, 'asset'))) === 'ok'
  } finally {
    await guest.close()
  }
}

/**
 * B85: this device's v2 local record keeps the image as a descriptor without bytes (as after a
 * metadata-only merge). Loaded bytes must never be replaced by it.
 */
export async function persistMetadataOnlyLocalScene(boardId: string) {
  requireDemoEmulators()
  const key = `${getFirebaseAuth()!.currentUser!.uid}:${boardId}`
  // The editor writes its record shortly after the board opens.
  for (let attempt = 0; attempt < 60 && !(await localKeyValueBackend().get<any>('scenes', key)); attempt++)
    await new Promise((resolve) => setTimeout(resolve, 250))
  const updated = await localKeyValueBackend().update<any>('scenes', key, (current) =>
    current
      ? {
          ...current,
          scene: {
            ...current.scene,
            files: { ...current.scene.files, asset: { ...current.scene.files?.asset, dataURL: '' } },
          },
        }
      : current,
  )
  if (!updated) throw new Error('No local record for the board (open it in the editor first).')
}

/**
 * Image lifecycle under the v2 rules: tombstones keep bytes (undo/restore), files are immutable
 * for clients, link roles decide visitor reads/uploads, and soft deletes of the board, project
 * or share deny reads until restored.
 */
export async function exerciseAssetLifecycle(boardId: string, dataURL: string) {
  requireDemoEmulators()
  const auth = getFirebaseAuth()!
  await auth.authStateReady()
  const uid = auth.currentUser!.uid
  await workspaceApi.activateCloudWorkspace(uid)
  const board = (await workspaceApi.loadBoard(boardId))!
  const projectId = board.projectId
  const storage = getFirebaseStorage()!
  const path = fileObjectPath(boardId, 'asset')
  const ownerRead = () => outcome(getBytes(ref(storage, path)))
  // After a lifecycle flag changes: triggers mirror it asynchronously (slowly on a busy machine), so poll.
  const ownerReadUntil = async (wanted: (result: string) => boolean) => {
    let last = ''
    for (let attempt = 0; attempt < 120; attempt++) {
      last = await ownerRead()
      if (wanted(last)) break
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    return last
  }
  const ownerReadEventually = () => ownerReadUntil((result) => result === 'ok')
  const ownerDeniedEventually = async () => (await ownerReadUntil((result) => result !== 'ok')) !== 'ok'
  const privateRef = `users/${uid}/projects/${projectId}/boards/${boardId}`
  const projectRef = `users/${uid}/projects/${projectId}`
  const shareRef = `boardShares/${boardId}`
  const original = (await sceneReader.load(boardId))!.scene
  const commit = (deleted: boolean, bump: number) =>
    commitV2Scene(
      boardId,
      {
        elements: original.elements.map((element: any) => ({
          ...element,
          isDeleted: deleted,
          version: Number(element.version) + bump,
        })) as never,
        appState: original.appState as never,
        files: original.files as never,
      },
      { ownerId: null, projectId: null },
    )
  await commit(true, 1)
  const tombstoned = (await rawHeadObject(boardId))!
  const imageTombstoneRetainsBytes = tombstoned.fileIds.includes('asset') && (await ownerRead()) === 'ok'
  await commit(false, 2)
  const imageRestoreReusesBytes = (await ownerRead()) === 'ok'
  const bytes = pngBytes(dataURL)
  const ownerCannotOverwrite = (await outcome(uploadBytes(ref(storage, path), bytes, { contentType: 'image/png' }))) !== 'ok'
  const ownerCannotDelete = (await outcome(deleteObject(ref(storage, path)))) !== 'ok'
  const guest = await visitor()
  try {
    await share(boardId, projectId, 'restricted', 'viewer')
    const restrictedDeniesVisitor = (await guest.read(path)) !== 'ok'
    await share(boardId, projectId, 'anyone_with_link', 'viewer')
    const publicViewerCanRead = (await guest.read(path)) === 'ok'
    const publicViewerCannotUpload = (await guest.upload(fileObjectPath(boardId, 'viewer-upload'), bytes)) !== 'ok'
    await share(boardId, projectId, 'anyone_with_link', 'editor')
    const publicEditorCanUpload = (await guest.upload(fileObjectPath(boardId, 'editor-upload'), bytes)) === 'ok'
    await share(boardId, projectId, 'restricted', 'viewer')
    const revokedVisitorCannotRead = (await guest.read(path)) !== 'ok'
    try {
      await patchEmulatorDocument(privateRef, { active: false })
      const boardDeleteDenies = await ownerDeniedEventually()
      await patchEmulatorDocument(privateRef, { active: true })
      // The board-deletion trigger tombstones the share; a restore republishes it (like v1's fixture).
      await patchEmulatorDocument(shareRef, { deletedAt: null })
      const boardRestoreRead = await ownerReadEventually()
      const boardRestoreReads = boardRestoreRead === 'ok'
      if (!boardRestoreReads) {
        const admin = (docPath: string) =>
          fetch(
            `http://${window.location.hostname}:8080/v1/projects/demo-image-persistence/databases/(default)/documents/${docPath}`,
            { headers: { Authorization: 'Bearer owner' } },
          ).then((response) => response.json())
        console.error(
          'RESTORE DIAGNOSTIC',
          JSON.stringify({ read: boardRestoreRead, share: await admin(shareRef), board: await admin(privateRef), project: await admin(projectRef) }),
        )
      }
      await patchEmulatorDocument(projectRef, { deletedAt: '2026-10-03T08:28:00.000Z' })
      const projectDeleteDenies = await ownerDeniedEventually()
      await patchEmulatorDocument(projectRef, { deletedAt: null })
      await patchEmulatorDocument(shareRef, { deletedAt: null })
      const projectRestoreRead = await ownerReadEventually()
      const projectRestoreReads = projectRestoreRead === 'ok'
      await patchEmulatorDocument(shareRef, { deletedAt: 'deleted' })
      const sharedDeleteDenies = await ownerDeniedEventually()
      await patchEmulatorDocument(shareRef, { deletedAt: null })
      return {
        imageTombstoneRetainsBytes,
        imageRestoreReusesBytes,
        ownerCannotOverwrite,
        ownerCannotDelete,
        restrictedDeniesVisitor,
        publicViewerCanRead,
        publicViewerCannotUpload,
        publicEditorCanUpload,
        revokedVisitorCannotRead,
        boardDeleteDenies,
        boardRestoreReads,
        projectDeleteDenies,
        projectRestoreReads,
        sharedDeleteDenies,
      }
    } finally {
      await Promise.all([
        patchEmulatorDocument(privateRef, { active: true }),
        patchEmulatorDocument(projectRef, { deletedAt: null }),
        patchEmulatorDocument(shareRef, { deletedAt: null }),
      ])
    }
  } finally {
    await guest.close()
  }
}
