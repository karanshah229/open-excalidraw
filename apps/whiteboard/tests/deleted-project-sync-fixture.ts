/**
 * Deleted-project fixtures (B73) for the v2 board core: the board's v2 local record holds the
 * draft and pending image bytes; the workspace metadata carries the `sync-blocked` state.
 */
import { doc, getDoc } from 'firebase/firestore'
import { getFirebaseAuth, getFirestoreDb } from '../src/lib/firebase'
import { patchEmulatorDocument } from './emulator-document-fixture'
import { workspaceApi } from '../src/features/workspace/workspace-api'
import { localKeyValueBackend } from '../src/features/board-core/services'
import { LocalSceneStore } from '../src/features/board-core/local-scene-store'

export async function tombstoneProject(boardId: string, deleted: boolean) {
  const board = (await workspaceApi.loadBoard(boardId))!
  await patchEmulatorDocument(`users/${getFirebaseAuth()!.currentUser!.uid}/projects/${board.projectId}`, {
    deletedAt: deleted ? '2026-10-03T08:28:00.000Z' : null,
  })
}

const localStore = (boardId: string) =>
  new LocalSceneStore({ backend: localKeyValueBackend(), boardId, ownerUid: getFirebaseAuth()!.currentUser!.uid })

/**
 * An edit made on this device that the cloud has not seen: the image moved and a second image
 * (`pending`) added, stored as a pending v2 local record (what the editor writes before saving).
 */
export async function savePendingImage(boardId: string, dataURL: string) {
  const store = localStore(boardId)
  const current = await store.read()
  if (!current) throw new Error('No local record for the board (open it in the editor first).')
  // A v2 scene object keeps only files that elements reference, so the pending image gets one.
  const template = current.scene.elements.find((element: any) => element.type === 'image') as any
  const pendingElement = { ...template, id: 'pending-image', fileId: 'pending', x: 480, version: 1, versionNonce: 7 }
  const record = await store.writeLocalEdit(
    {
      ...current.scene,
      elements: [
        ...current.scene.elements.map((element: any) => ({ ...element, x: 240, version: Number(element.version) + 1 })),
        pendingElement,
      ],
      files: { ...current.scene.files, pending: { id: 'pending', dataURL, mimeType: 'image/png', created: 2 } } as any,
    },
    { isDirty: () => true },
  )
  return { pending: record.pending }
}

export async function inspectDeletedProject(boardId: string) {
  const board = (await workspaceApi.loadBoard(boardId))!
  const projectRef = doc(getFirestoreDb()!, 'users', getFirebaseAuth()!.currentUser!.uid, 'projects', board.projectId)
  const project = await getDoc(projectRef)
  const local = await localStore(boardId).read()
  const remote = project.data()?.deletedAt
    ? undefined
    : await (await import('./image-cloud-fixture')).rawHeadObject(boardId)
  return {
    status: board.syncStatus,
    retry: board.nextSyncAt,
    error: board.lastSyncError,
    localPending: local?.pending ?? null,
    localImage: (local?.scene.files as any)?.asset?.dataURL,
    pendingImage: (local?.scene.files as any)?.pending?.dataURL,
    projectDeletedAt: project.data()?.deletedAt,
    remoteX: remote?.elements[0]?.x,
    remotePendingFile: remote ? remote.fileIds.includes('pending') : undefined,
  }
}
