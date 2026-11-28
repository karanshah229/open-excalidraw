/** Policy write triggers: keep the share views, the RTDB mirror and storage access in step (repair path). */
import { onDocumentWritten } from 'firebase-functions/v2/firestore'
import { firestoreFunctionRegion } from '../v2/params.js'
import { refreshProjectStorageAccess } from '../v2/storage-access.js'
import { mirrorCurrentPolicy, syncPolicyView } from './policy.js'

export const syncBoardShareView = onDocumentWritten(
  { document: 'boardShares/{boardId}', region: firestoreFunctionRegion },
  async (event) => {
    await syncPolicyView('board', event.params.boardId)
  },
)

export const syncProjectShareView = onDocumentWritten(
  { document: 'projectShares/{projectId}', region: firestoreFunctionRegion },
  async (event) => {
    await syncPolicyView('project', event.params.projectId)
  },
)

export const mirrorProjectAccess = onDocumentWritten(
  { document: 'projectShares/{projectId}', region: firestoreFunctionRegion },
  async (event) => {
    await mirrorCurrentPolicy('project', event.params.projectId)
    await refreshProjectStorageAccess(event.params.projectId, [
      String(event.data?.before?.data()?.ownerId ?? ''),
      String(event.data?.after?.data()?.ownerId ?? ''),
    ])
  },
)
