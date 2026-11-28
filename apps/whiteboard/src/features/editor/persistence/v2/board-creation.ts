/**
 * The background creation of a board created on this device (board-open.ts `backgroundCreation`):
 * the editor opens before the board's head exists and the session (board-core/session-creation.ts)
 * asks this for the head until it has one.
 *
 * Pure (the calls are injected) so it is unit-tested; board-open.ts binds the real calls.
 */
import type { InitialCloudHead } from '../../../board-core/cloud-scene-store'
import { initialFromMigration } from '../../../board-core/scene-reader-core'
import type { BoardCreation, CreationResult } from '../../../board-core/v2-board-session'
import type { MigrationOutcome } from '../../../scenes/scene-reader-v2'
import { openMark } from './open-marks'

/** A board created on this device whose head is created in the background (the editor does not wait for it). */
export interface CreatingBoard extends BoardCreation {
  /** A head was returned: the board is in the cloud, so a later session loads it like any board. */
  readonly settled: boolean
  /** Resolves once a head was returned (the call also wrote the board's share policy: re-resolve access). */
  readonly created: Promise<void>
}

export interface CreationCalls {
  /** The first-open call with the board's metadata (`migrateBoardToV2({ create })`); rejects on failure. */
  create(): Promise<MigrationOutcome>
  /** The metadata sync, then the migration call (`migrateOnOpen`); rejects on failure. */
  migrate(): Promise<MigrationOutcome>
}

/**
 * Each attempt: the first-open call (the one started with the access reads first, later a new one
 * with the same metadata; the server only creates what is missing and answers an existing head),
 * then, when that gave no head, the metadata sync and the migration call. A refusal of the latter
 * is a denial; a failure or a skipped call is left to the session's retry.
 *
 * `first`: the call started with the access reads (resolves null when it failed).
 */
export function creatingBoard(first: Promise<MigrationOutcome | null> | null, calls: CreationCalls): CreatingBoard {
  let pendingFirst = first
  let running: Promise<CreationResult> | null = null
  let settled = false
  let markCreated!: () => void
  const created = new Promise<void>((resolve) => (markCreated = resolve))
  const attempt = async (): Promise<CreationResult> => {
    let outcome = pendingFirst ? await pendingFirst : null
    pendingFirst = null
    // No answer yet (the first call failed or was made offline): call again with the metadata.
    if (!outcome || (outcome.status === 'skipped' && outcome.reason === 'offline'))
      outcome = await calls.create().catch(() => null)
    if (outcome && outcome.status !== 'skipped') return headOf(outcome)
    const migrated = await calls.migrate()
    if (migrated.status === 'skipped') return /permission-denied/.test(migrated.reason) ? 'denied' : null
    return headOf(migrated)
  }
  return {
    get settled() {
      return settled
    },
    created,
    ensureHead() {
      running ??= attempt()
        .then((result) => {
          if (result && result !== 'denied') {
            settled = true
            openMark('migrated')
            markCreated()
          }
          return result
        })
        .finally(() => {
          running = null
        })
      return running
    },
  }
}

/** The head the call read or wrote; a head it wrote for a board without content needs no download. */
function headOf(outcome: Exclude<MigrationOutcome, { status: 'skipped' }>): InitialCloudHead | null {
  return initialFromMigration(outcome.head, outcome.status === 'migrated' && outcome.empty)
}
