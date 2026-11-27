# Resilient collaboration deployment order

> **Historical (2026-11-22).** This describes the v1 board core (chunked scenes, history protocol, collaboration epochs and fences), which Phase 3 of the core rework deleted. Current design: [ADR 008](../decisions/008-simple-board-core.md); current code: [docs/codebase](../codebase/README.md).

1. Build and deploy Cloud Functions. The access-mirror trigger and compactor must exist before clients are constrained by the new rules.
2. Run `pnpm --filter @agentic-whiteboard/functions build` then `pnpm --filter @agentic-whiteboard/functions backfill:access` with production Firebase Admin credentials. Confirm every `boardShares/{boardId}` has an RTDB `boardAccess/{boardId}` record.
3. Deploy Firestore, RTDB, and Storage rules together.
4. Deploy the web client. Monitor permission-denied errors and compaction logs before enabling any broader rollout.

Never deploy the RTDB rules before completing step 2: absent access mirrors intentionally deny reads and writes.
