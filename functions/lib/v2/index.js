/**
 * v2 board core (ADR 008) deployable functions. Wire with
 * `export * from './v2/index.js'` in functions/src/index.ts (after initializeApp()).
 */
export { checkpointSceneHead } from './checkpoint-trigger.js';
export { cleanupV2Scenes } from './cleanup-scheduled.js';
export { compactSceneDeltas } from './delta-trigger.js';
export { migrateBoardToV2 } from './migrate.js';
export { claimProjectOnCreate } from './project-claims.js';
export { purgeDeletedV2Boards } from './purge-scheduled.js';
export { renameBoardV2 } from './rename.js';
export { revokeBoardTokensOnAccessChange, revokeProjectTokensOnAccessChange } from './revoke-download-tokens.js';
export { refreshProjectStorageAccessOnProjectWrite } from './storage-access-trigger.js';
