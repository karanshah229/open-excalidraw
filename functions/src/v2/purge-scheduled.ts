/**
 * Daily purge of deleted boards and projects past the grace period (purge-deleted.ts, finding F3).
 * Separate from cleanupV2Scenes so each has its own time budget; a purged board has no head, so
 * the cleanup walk never visits it again.
 *
 * Opt-in per project: the scheduled run deletes nothing unless `V2_PURGE_ENABLED=true` is set in
 * that project's `functions/.env.<projectId>` (deployed as an environment variable; a plain
 * variable rather than a `defineBoolean` param, so a project without the line deploys without a
 * prompt and stays off). Off on production until the owner enables it (docs/rework/rollout.md
 * step 13). The operator script scripts/v2/purge-deleted.mjs does not depend on the switch.
 */
import { logger } from 'firebase-functions'
import { onSchedule } from 'firebase-functions/v2/scheduler'
import { getFirestore, Timestamp } from 'firebase-admin/firestore'
import { PURGE_STATUS_DOC, runDeletedPurge, type PurgeRunOptions, type PurgeRunSummary } from './purge-deleted.js'
import { syncAccessFunctionRegion } from './params.js'

export const PURGE_ENABLED_ENV = 'V2_PURGE_ENABLED'

/** The switch: only the exact value `true` enables the scheduled purge. */
export function purgeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[PURGE_ENABLED_ENV]?.trim() === 'true'
}

/**
 * The scheduled run. Disabled: logs and returns null without reading or writing anything.
 * Enabled: purges, logs the summary and records it in PURGE_STATUS_DOC. `options` is a test seam.
 */
export async function runScheduledPurge(
  enabled: boolean = purgeEnabled(),
  options: PurgeRunOptions = {},
): Promise<PurgeRunSummary | null> {
  if (!enabled) {
    logger.info('v2-purge-disabled', { reason: `${PURGE_ENABLED_ENV} is not "true" for this project; nothing purged` })
    return null
  }
  const summary = await runDeletedPurge(options)
  logger.info('v2-purge-run', summary)
  await getFirestore()
    .doc(PURGE_STATUS_DOC)
    .set({ lastRunAt: Timestamp.now(), lastSummary: { ...summary, failures: summary.failures.slice(0, 10) } })
  return summary
}

export const purgeDeletedV2Boards = onSchedule(
  { schedule: 'every 24 hours', region: syncAccessFunctionRegion, timeoutSeconds: 540, memory: '1GiB' },
  async () => {
    await runScheduledPurge()
  },
)
