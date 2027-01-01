import { createUserWithEmailAndPassword, signInAnonymously } from 'firebase/auth'
import { getFirebaseAuth } from '../src/lib/firebase'
import { workspaceApi } from '../src/features/workspace/workspace-api'
import { boardCoreServices, ensureV2Head } from '../src/features/scenes/scene-reader-v2'
import { decodeSceneObject } from '../src/features/board-core/format'
import { decodeDeltas, foldDeltas } from '../src/features/board-core/scene-deltas'
import { localKeyValueBackend } from '../src/features/board-core/services'

export { workspaceApi }

export async function createFormatBoard(format: string, cloud: boolean, live: boolean) {
  if (cloud) {
    const auth = getFirebaseAuth()!
    await auth.authStateReady()
    if (!auth.currentUser) {
      if (live) await signInAnonymously(auth)
      else await createUserWithEmailAndPassword(auth, `formats-${Date.now()}@example.com`, 'test-password')
    }
    localStorage.setItem(
      'agentic-whiteboard:e2e-user',
      JSON.stringify({
        uid: auth.currentUser!.uid,
        displayName: 'Format E2E',
      }),
    )
    await workspaceApi.activateCloudWorkspace(auth.currentUser!.uid)
  }
  const project = await workspaceApi.createProject(`Format E2E ${format}`)
  const board = await workspaceApi.createBoard(project.id, `Upload ${format}`)
  if (cloud) {
    // Drain the initial owner sync, then create the first head (the rules bind it to the metadata).
    await workspaceApi.flushCloud()
    await ensureV2Head(board.id, project.id)
  }
  return board.id
}

/**
 * The committed scene as stored, pending deltas included (no hydration): image `files` carry metadata only,
 * `fileIds` lists every referenced file. Private and link-shared boards read the same head.
 */
export async function readFormatScene(boardId: string) {
  const cloud = boardCoreServices()!.cloud
  const head = await cloud.readHead(boardId, 'server')
  if (!head) return null
  const object = foldDeltas(
    await decodeSceneObject(await cloud.getObject(head.objectPath)),
    await decodeDeltas(await cloud.listDeltas(boardId)),
  )
  return { revision: head.revision, elements: object.elements as any[], files: object.files as Record<string, any>, fileIds: object.fileIds }
}

const localKey = (boardId: string) => `${getFirebaseAuth()?.currentUser?.uid ?? 'local'}:${boardId}`

/** This device's v2 local scene record (latest local scene with image bytes, pending flag). */
export async function readLocalFormatScene(boardId: string) {
  return ((await localKeyValueBackend().get<any>('scenes', localKey(boardId))) ?? null) as {
    scene: { elements: any[]; files: Record<string, any> }
    pending: boolean
  } | null
}

// Remove cached bytes to make the following reload prove Storage restoration.
export async function removeFormatCache(boardId: string) {
  // The record's key holds the user id, which a page that just loaded does not know yet.
  await getFirebaseAuth()?.authStateReady()
  const updated = await localKeyValueBackend().update<any>('scenes', localKey(boardId), (current) =>
    current
      ? {
          ...current,
          scene: {
            ...current.scene,
            files: Object.fromEntries(
              Object.entries(current.scene.files ?? {}).map(([id, file]: [string, any]) => [id, { ...file, dataURL: '' }]),
            ),
          },
        }
      : current,
  )
  if (!updated) throw new Error('Expected a local record before clearing cached bytes')
}
