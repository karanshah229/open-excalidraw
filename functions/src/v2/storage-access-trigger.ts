/**
 * Keeps `storageAccess/*` current when an owner's project metadata changes (deleted, restored).
 * Board metadata, boardShares and projectShares changes refresh it from their existing triggers
 * (project-access.ts, index.ts); see storage-access.ts.
 */
import { onDocumentWritten } from 'firebase-functions/v2/firestore'
import { firestoreFunctionRegion } from './params.js'
import { refreshProjectStorageAccess } from './storage-access.js'

export const refreshProjectStorageAccessOnProjectWrite = onDocumentWritten(
  { document: 'users/{ownerId}/projects/{projectId}', region: firestoreFunctionRegion, retry: true },
  async (event) => {
    const before = event.data?.before?.data()
    const after = event.data?.after?.data()
    // Only liveness and ownership matter for access; renames and preference writes do not.
    if (
      before &&
      after &&
      Boolean(before.deletedAt) === Boolean(after.deletedAt) &&
      before.ownerId === after.ownerId
    )
      return
    await refreshProjectStorageAccess(event.params.projectId, [event.params.ownerId])
  },
)
