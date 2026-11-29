/**
 * `compactSceneDeltas`: every new delta (docs/rework/delta-saves-design.md §2.3) checks whether the
 * board's pending deltas reach a compaction threshold, and if so folds them (compact.ts).
 */
import { logger } from 'firebase-functions'
import { onDocumentCreated } from 'firebase-functions/v2/firestore'
import { compactBoard } from './compact.js'
import { firestoreFunctionRegion } from './params.js'

export const compactSceneDeltas = onDocumentCreated(
  {
    document: 'sceneHeads/{boardId}/deltas/{deltaId}',
    region: firestoreFunctionRegion,
    timeoutSeconds: 120,
    memory: '1GiB',
    // No retry: the next delta re-checks the same thresholds, and the daily cleanup compacts
    // leftovers, so a failing board (e.g. an undecodable delta) does not retry for days.
    retry: false,
  },
  async (event) => {
    const boardId = event.params.boardId
    const outcome = await compactBoard(boardId)
    if (outcome.state !== 'below-threshold' && outcome.state !== 'empty')
      logger.info('v2-compaction', { boardId, deltaId: event.params.deltaId, ...outcome })
  },
)
