import { initializeApp } from 'firebase-admin/app'
import { onDocumentWritten } from 'firebase-functions/v2/firestore'
import { defineString } from 'firebase-functions/params'
import { mirrorCurrentPolicy } from './project-access.js'
import { refreshStorageAccess } from './v2/storage-access.js'
export {
  manageProject,
  manageBoardAccess,
  listSharedProjects,
  createProjectBoard,
  mirrorProjectAccess,
  publishProjectBoard,
  syncBoardShareView,
  syncProjectShareView,
} from './project-access.js'

initializeApp()

// Board core (ADR 008): checkpointSceneHead, cleanupV2Scenes, migrateBoardToV2, renameBoardV2,
// revokeBoardTokensOnAccessChange, revokeProjectTokensOnAccessChange.
export * from './v2/index.js'

export { slideNotes } from './slide-notes.js'

// Deploy-time parameter: keeps the trigger next to Firestore instead of an implicit default region.
const firestoreFunctionRegion = defineString('FIRESTORE_FUNCTION_REGION')

/** Mirrors Firestore sharing policy into RTDB because RTDB rules cannot query Firestore. */
export const mirrorBoardAccessToRtdb = onDocumentWritten(
  { document: 'boardShares/{boardId}', region: firestoreFunctionRegion },
  async (event) => {
    await mirrorCurrentPolicy('board', event.params.boardId)
    await refreshStorageAccess(event.params.boardId)
  },
)
