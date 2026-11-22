# Phase 3: delete the v1 board core

Status: planned (2026-11-22). Source: a read-only inventory of the tree at `ec71f43`, plus the decisions below. Line numbers drift; re-check them before editing.

## Decisions

1. **v2 becomes the only client core.** `VITE_BOARD_CORE`, `core-flag.ts` and every `isBoardCoreV2` branch go. v1 can only be measured from git history (baseline commit `aa5fa0b`).
2. **No client-side legacy reader.** `migrateBoardToV2` is callable by any user with read access, so a viewer of a board that was never migrated triggers the server-side migration instead of reading chunked scenes in the browser. The client keeps only `ensureV2Head` → `migrateBoardToV2`.
3. **The server keeps the migration path** until every environment has run `scripts/v2/migrate-all.mjs --apply`: `v2/migrate.ts`, `v2/migrate-all-admin.ts`, `v2/legacy-reader.ts`, `v2/migrate-files.ts` and a trimmed legacy reader (extract `loadSceneRevision` and `loadSceneManifest` from `board-scenes.ts` into `v2/legacy-scene-read.ts`; keep the needed parts of `scene-codec.ts` and `scene-deletion-ledger.ts`). They read legacy data through the Admin SDK, so no legacy rules are needed.
4. **Migration flattens speaker notes** into `slideNotes/{board}/notes/*` (the parity work adds this), so the v1 note snapshot (`board-history-notes.ts`) can go.
5. **Deploy safety comes from commit boundaries, not flags.** Phase 3 lands as separate commits. The commit before the server deletion (v2 exported, rollout gate active, viewer migration) is the one to deploy first. See "Deploy order".

## Before deleting (parity work, done)

All landed in the pre-deletion commit: notes without the v1 history store, `renameBoardV2`, `skipOutbox` for v2 renames, `createProjectBoard` without `boardScenes`, spectator cap, history-preview notes (`slideNotes/{id}/versions/*`), v1 local-draft import (`persistence/v2/legacy-draft.ts`), viewer-triggered migration, and notes flattening in `migrateBoardToV2`.

### Follow-ups the parity work adds to Phase 3

- **`legacy-draft.ts`** imports `readSharedSceneDraft` from `shared-scene-drafts.ts` (deleted in step 3). Move a read-only copy of that IndexedDB read into `legacy-draft.ts`. `boardHistoryStore` stays (packages/storage stays).
- **Notes, client:** remove the now no-op `historyEditingState` calls from `slides/notes-store.ts`.
- **Notes, server:** after migrate-all, `flattenLegacyNotes` has made `slideNotes/{id}/notes/*` authoritative. `slide-notes.ts` becomes v2-only: no `boardScenes` head, no `loadNoteSnapshot`, receipts under `slideNotes/{id}/receipts`. `flattenLegacyNotes` and `loadNoteSnapshot` move with the migration code into `v2/legacy-scene-read.ts` (or `v2/legacy-notes.ts`).
- **Version notes of migrated versions** are currently a pointer (`legacyNotesRevisionId`) to the legacy snapshot, which the legacy-data purge (deploy step 5) would delete. Change `linkLegacyVersionNotes` to copy the snapshot's text into `slideNotes/{id}/versions/{rev}/pages/*` instead. Nothing is deployed yet, so no existing pointer needs converting.
- **Rules:** delete the `boardShares` `boardName` client-update rule (editors rename through `renameBoardV2`).
- **`skipOutbox`** in `packages/storage/src/board-history.ts`: keep it while `boardHistoryStore` still records local versions; remove the option together with the outbox in Phase 3b.

## Steps (each keeps `pnpm check`, `pnpm lint`, `pnpm test:unit` green)

Delete each `.ts` test, and its entry in `tests/run-unit-tests.mjs` / `tests/run-all-tests.mjs`, in the same step as the module it imports (`tsconfig.tests.json` type-checks all of them).

### Step 1: v2 is the only path
- Write an explicit `BoardPersistence` interface (today it is `ReturnType<typeof useBoardPersistenceV1>` in `features/editor/persistence/use-board-persistence.ts`). Point `useBoardPersistence` at the v2 hook and delete the v1 body.
- Collapse every `isBoardCoreV2` branch to its v2 side:
  - `board-canvas.tsx`, `board-header.tsx`
  - `use-make-copy.ts`
  - `scene-reader.ts`
  - `board-preview.tsx`
  - `export-boards.ts` (`capture = captureV2`)
  - `workspace-api.ts` (metadata-only sync, no `ensure`/`syncBoardHistory`, `hydrateBoardOnOpen` = `loadBoard`)
- Delete `core-flag.ts`, the `VITE_BOARD_CORE` typing and the `.env.v2` line, and the measure harness `--core`/`--mode` option.
- Update `tests/v2-wire/boundary.test.ts`.

### Step 2: move shared consumers off v1 services
- **`sharing-service.ts`:** keep the share-config and policy API (`readSharePolicy`, `policyRole`, `strongestRole`, `cachedShareConfig`, `rememberShareConfig`, `getShareConfig`, `saveShareConfig`). Rewrite `getSharedBoard`, `getSharedBoardUncoalesced` and `subscribeToSharedBoard` onto `scene-reader-v2` (`loadV2Scene` + `onSnapshot(sceneHeads/{id})`). Delete:
  - `loadSharedCanonicalScene`, `storeSharedAssets`
  - `syncBoardSceneToShare`, `updateSharedScene`
  - the active-session lobby functions and their server-time helpers
- **Legacy fallbacks:**
  - Remove `installV2SceneService` and `legacySceneExists` from `scene-reader-v2.ts`.
  - Remove `legacyIdentity` from `scene-reader-core.ts`.
  - Replace the viewer legacy branch in `v2/board-access.ts` with migration (decision 2).
- **`workspace-api.ts`:** drop history hydration, `loadDeferredCloudNotes`, `subscribeToCloudScene`, `subscribeToBoardSyncStatus`, `keepLocalConflict`, `loadBoardWithProject` and the shared-history retry loop.

### Step 3: delete the client v1 modules
- **Scenes:**
  - `features/scenes/scene-service.ts`
  - `import-scene.ts`, `scene-signature.ts`
- **History:**
  - `features/history/history-service.ts`, `history-editing-gate.ts`
  - Keep `history-dialog`, `history-model`, `restoration-progress`.
- **Workspace and sharing:**
  - `features/workspace/history-sync.ts`, `board-loading.ts`
  - `features/sharing/shared-scene-drafts.ts`
  - `features/assets/scene-assets.ts`
- **Collaboration:**
  - `features/collaboration/collaboration-service.ts`, `use-collaboration.ts`, `connection-epoch-service.ts`
  - `reconcile.ts`: switch `slides-model.test.ts` and similar tests to `board-core/merge`.
- **Editor persistence** (everything under `features/editor/persistence/` except `use-board-persistence.ts` and `v2/`):
  - `remote-apply`, `scene-change-handler`, `scene-snapshot`
  - `use-board-loader`, `use-board-rename`, `use-conflict-recovery`
  - `use-history-gate`, `use-live-collaboration`, `use-remote-subscriptions`, `use-save-pipeline`
- **Other editor files:**
  - `features/editor/pending-scene.ts`, `scene-signature.ts`
  - `board-upgrade.ts`: the client half of the rollout gate, with the upgrade overlay and notice.
- **Components:** `components/use-history-sync-status.ts`.
- **Prune:**
  - `editor-refs.ts` (keep only the refs v2 uses), `editor-types.ts`, `editor-status.ts`, `filename.ts` (`recoveredDraftFilename`)
  - `sync-status-dropdown.tsx` (history UI, conflict-draft actions), `collaboration/index.ts` and `types.ts`
  - `slides/notes-store.ts` and `slide-notes.tsx` (gate calls)
  - the vestigial v1 fields in the v2 hook's return value
- `packages/storage` stays. `RxDbWorkspaceStore` is the v2 workspace metadata store. Trimming its outbox, receipts and lineage is Phase 3b.

### Step 4: server
1. Add a test-only legacy fixture writer (raw Admin SDK writes using `packScene`). Port the seeding in `tests/v2-backend/{migration,migrate-all-script,integration}.test.mjs` to it. Replace the v1-Vite (port 5191) `legacy` scenario in `tests/v2-wire` with admin-seeded legacy data.
2. Extract the legacy read helpers into `v2/` (decision 3). Move `canonicalStringify` into `v2/format.ts` (`v2/room-cleanup.ts` imports it from `scene-codec`).
3. **Delete** (in one commit, since they import each other):
   - `board-scenes.ts`
   - `board-history.ts`, `board-history-cleanup.ts`, `board-history-assets.ts`, `board-history-contract.ts`, `board-history-model.ts`, `board-history-notes.ts`
   - `board-assets.ts`
   - `scene-collaboration-fence.ts`, `scene-compaction-cleanup.ts`, `scene-connection-epoch.ts`
   - `scene-generation-reset.ts`, `scene-generation-transition.ts`
   - `scene-maintenance-gc.ts`, `scene-maintenance-planner.ts`
   - `v2/rollout-gate.ts`, and remove `markLegacyRoomMigrated` from `migrate.ts` and `migrate-all-admin.ts`
4. Trim the matching `functions/src/index.ts` exports, keeping: project-access, `mirrorBoardAccessToRtdb`, `slideNotes`, `v2/*`. Also remove `syncBoardAccessToRtdb` if nothing calls it.
5. Remove the params `RTDB_FUNCTION_REGION`, `SCENE_TOMBSTONE_COMPACTION_ENABLED` and `SCENE_COMPACTION_TEST_HOLD_MS` (from `index.ts`, `functions/.env.demo-*`, `tests/run-regression-tests.mjs`).
6. Rebuild `functions/lib` and delete the stale `.js` files there (`functions/lib` is committed).

### Step 5: rules and indexes
- **`firestore.rules`:** delete the `boardScenes/**` match and its helpers, the `boardShares/*/activeSessions` and `/history` subcollections, the `v2Migrated` uses, and the v1 private-board update clauses. Replace those clauses with "`scene`/`sceneId` never written". Keep `v2NoLegacyContent` until legacy data is purged.
- **`storage.rules`:** delete `boards/*/snapshots/*` and `v2Migrated`.
- **`database.rules.json`:** keep only `boardAccess`, `projectAccess` and `rooms`.
- **`firestore.indexes.json`:** drop the v1-only indexes and overrides. Keep `versions.expiresAt` (and `noteReceipts.expiresAt` if notes keep receipts).
- Re-run `tests/v2-backend` and `tests/security-fixes`. Drop the C5 lobby tests.

### Step 6: tests, CI, scripts
- **Delete the v1-only suites:**
  - all `board-history-*` suites (except `board-history-model.test.ts`)
  - `scene-maintenance-*`, `scene-backend`, `scene-rtdb-*`
  - `chunked-scenes`, `five-chunk-scene`, `scene-read-security`
  - `scene-generation-*`, `tombstone-compaction-e2e`
  - `import-scene`, `scene-signature`, `remote-scene-autosave`
  - `editor/h1|h2|m1`, `board-loading`, `collab-edge-cases`
- **Port behaviour suites that read v1 internals** instead of deleting them:
  - Suites reading `window.__lazyCollab.activeSessions`: `solo-no-collab-banner`, `network-lifecycle`, `collab-chaos-live`, `board-behavior-contract`, `e2e-collab-suite`, `inactive-tab-presence-cursor`, `slides-shared`, `solo-delete-collab-undo`.
  - Suites reading `sceneService`, `boardAsset` or the outbox: `export-retry`, `sharing-flow-audit`, `deleted-project-sync`, `image-persistence`, `image-formats`, `mcp-slides-e2e`, `undo-session-lifecycle`, `board-rail-ui`, `projects.e2e`.
  - Also `editor/browser-smoke.mjs`.
  - Deleting these instead would drop coverage of contracts B55, B56, B60 and B62.
- **Update the runners and CI:**
  - Root scripts.
  - `tests/run-unit-tests.mjs`, `tests/run-all-tests.mjs`, `tests/run-regression-tests.mjs` (remove `--history`/`--legacy-functions`).
  - `.github/workflows/ci.yml`: add the v2-backend, v2-client and v2-wire runners.
  - Remove `board-history.firebase.json`, `scripts/scene-maintenance-*.mjs`, `docs/rework/v2-rules/`.

### Step 7: docs and metrics
- Regenerate `docs/codebase/code-index.*` (`node scripts/generate-code-index.mjs`).
- Rewrite the v1 parts of `docs/codebase/*`. Update `v2-integration.md`, `v2-backend.md`, `v2-client.md`, `phase1-editor-split.md`, `bug-ledger.md` (carry-forward test list), `ci-and-test-baseline.md`, `baseline-metrics.md`, and ADR 008 (mark Phase 3 done).
- Mark the chunked-board, maintenance and resilient-collab guides, handoffs and plans as historical.
- Re-run the static metrics.

## Deploy order (for the user; nothing is deployed from this branch)

1. **Functions + rules + indexes from the pre-deletion commit.** These include:
   - v2 exports
   - the rollout gate
   - viewer-triggered migration
   - the notes flatten
   - the C1–C5 deploy order in [security-fixes.md](security-fixes.md)

   v1 clients keep working: legacy writers refuse only migrated boards, and those clients show "board was upgraded — Reload".
2. **Migrate everything:** `node scripts/v2/migrate-all.mjs --project <id>` (dry run), then `--apply`. Confirm that no `boardScenes/{id}` exists without a `sceneHeads/{id}`.
3. **Hosting from the final commit.** The v2-only client goes live.
4. **Functions, rules, indexes from the final commit.** This removes the legacy callables, triggers and rules. It is safe once no v1 bundle is in use; boards opened by a stale v1 tab fail loudly rather than corrupting data.
5. **Later: purge the legacy data** (`boardScenes/**`, `*/assets/*`, RTDB `boards/`, `presence/`, `activeSessions/`, `system/`), then delete the migration code.

## Expected size

About 8k client lines and 6.9k server lines removed, plus about 55 KB of rules.
