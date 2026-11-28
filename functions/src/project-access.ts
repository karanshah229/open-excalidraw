/**
 * Projects and sharing (callables, triggers and policy helpers). The code lives in sharing/; this
 * module keeps the public surface that index.ts, the operator backfill and the tests import.
 */
export { policyRole } from './access-role.js'
export { listSharedProjects } from './sharing/list-shared.js'
export { createProjectBoard, manageBoardAccess } from './sharing/manage-board.js'
export { manageProject } from './sharing/manage-project.js'
export {
  accessProjection,
  mirrorCurrentPolicy,
  policyMembers,
  publicPolicyView,
  shareViewCollection,
  syncPolicyView,
} from './sharing/policy.js'
export { publishBoardPolicy, publishProjectBoard } from './sharing/publish-board.js'
export { mirrorProjectAccess, syncBoardShareView, syncProjectShareView } from './sharing/triggers.js'
