/**
 * Daily purge of deleted boards and projects past the grace period (purge-deleted.ts, finding F3).
 * Separate from cleanupV2Scenes so each has its own time budget; a purged board has no head, so
 * the cleanup walk never visits it again.
 */
import { logger } from 'firebase-functions';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import { PURGE_STATUS_DOC, runDeletedPurge } from './purge-deleted.js';
import { syncAccessFunctionRegion } from './params.js';
export const purgeDeletedV2Boards = onSchedule({ schedule: 'every 24 hours', region: syncAccessFunctionRegion, timeoutSeconds: 540, memory: '1GiB' }, async () => {
    const summary = await runDeletedPurge();
    logger.info('v2-purge-run', summary);
    await getFirestore()
        .doc(PURGE_STATUS_DOC)
        .set({ lastRunAt: Timestamp.now(), lastSummary: { ...summary, failures: summary.failures.slice(0, 10) } });
});
