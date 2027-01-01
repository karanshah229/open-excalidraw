# Backend: Firebase Functions, scene storage and rules

Scope: `functions/`, `firestore.rules`, `storage.rules`, `database.rules.json`, `firestore.indexes.json`, `firebase.json`, `.firebaserc`, every `*.firebase.json` emulator config and `storage-cors.*.json`. Sharing/access internals and collaboration have their own docs. Rewritten after the core rework (Phase 3, 2026-11-22, `eb8c8c1` and `cbee537`): the chunked scene store, its callables, maintenance and GC, generation reset, the abandoned-room compactors, connection epochs, `boardAsset` and the board history callables are deleted. Backend design detail: [v2-backend.md](../rework/v2-backend.md). Updated for `08fba71` (2026-11-28): `project-access.ts` became a re-export barrel over `sharing/*`, the purge and the migration were split into smaller modules, `v2/iterate.ts` was added, the scheduled purge became opt-in (`V2_PURGE_ENABLED`), and the share-view backfill became views-only. File and function names were checked against the tree; line numbers are omitted.

---

## 1. Purpose, summary and deployment topology

The backend is one Firebase Cloud Functions codebase (2nd gen, Node 22, ESM) that:

- Keeps **history** for the v2 scene store: a trigger on `sceneHeads/{boardId}` keeps or deletes the previous scene object, and a daily job applies retention.
- **Migrates** v1 boards lazily (`migrateBoardToV2`) and in bulk (`scripts/v2/migrate-all.mjs`).
- Owns **projects and sharing**: project and board access callables, share-view projections, and the RTDB access mirror.
- Serves **speaker notes** through the `slideNotes` callable.
- **Revokes Storage download tokens** under `boards/{id}/` when a board may have lost a reader (security finding #11).
- **Purges deleted boards and projects** 30 days after the soft delete, but only where the project opts in with `V2_PURGE_ENABLED=true` ([§3.6](#36-purge-of-deleted-boards-and-projects)).

Clients write scenes directly: they upload the object to Storage and move the head with a Firestore transaction, both rule-checked. No callable sits on the save path.

### Build and packaging

| Item | Value | Source |
| --- | --- | --- |
| Package | `@agentic-whiteboard/functions`, `"type": "module"`, `main: lib/index.js`, Node 22 | `functions/package.json` |
| Compiler | `tsc`, ES2022, `NodeNext`, `strict`, `rootDir: src`, `outDir: lib` | `functions/tsconfig.json` |
| Scripts | `build`, `check` (`--noEmit`), `backfill:access` (runs `lib/backfill-board-access.js --views-only`) | `functions/package.json` |
| `functions/lib` | Compiled output is committed (43 files, including `lib/v2/*` and `lib/sharing/*`). Last rebuilt in `08fba71`; stale v1 `.js` files were deleted in `eb8c8c1` | `git ls-files functions/lib` |
| Who consumes `lib` | Firebase deploy (no `predeploy` build hook), the emulator-based test runners, and the operator scripts in `scripts/v2/` (`migrate-all.mjs`, `purge-deleted.mjs` and the backfills) | |

### Projects and environments

| Alias (`.firebaserc`) | Project ID | Firestore triggers | Callables and schedules | App Check on callables |
| --- | --- | --- | --- | --- |
| `default`, `development` | `open-excalidraw-dev-2` | `us-central1` | `us-central1` | `false` |
| `production` | `open-excalidraw-b2ab4` | `asia-south1` | `asia-southeast1` | `true` |
| emulator `demo-image-persistence` and other `demo-*` | n/a | `us-central1` | `us-central1` | `false` |

Parameters (`firebase-functions/params`, all defined once in `functions/src/v2/params.ts` and imported by `index.ts`, `sharing/*` and `slide-notes.ts`):

| Param | Used by | Default |
| --- | --- | --- |
| `FIRESTORE_FUNCTION_REGION` | Every Firestore trigger: `checkpointSceneHead`, the two revocation triggers, `mirrorBoardAccessToRtdb`, the `sharing/*` triggers, `claimProjectOnCreate`, `refreshProjectStorageAccessOnProjectWrite` | none (deploy fails if unset) |
| `SYNC_ACCESS_FUNCTION_REGION` | Callables, `cleanupV2Scenes` and `purgeDeletedV2Boards` | none |
| `ASSET_ENFORCE_APP_CHECK` | `enforceAppCheck` on `slideNotes`, `migrateBoardToV2`, `renameBoardV2` | `true` |

One more setting is a plain environment variable, not a param, so a project without the line deploys without a prompt:

| Variable | Used by | Default |
| --- | --- | --- |
| `V2_PURGE_ENABLED` | `purgeDeletedV2Boards` (`v2/purge-scheduled.ts`). Only the exact value `true` (surrounding whitespace ignored) turns the scheduled purge on. Set it per project in `functions/.env.<projectId>` | unset, so the job logs `v2-purge-disabled` and does nothing |

`RTDB_FUNCTION_REGION`, `SCENE_TOMBSTONE_COMPACTION_ENABLED` and `SCENE_COMPACTION_TEST_HOLD_MS` were removed with the v1 backend. `functions/.env.example` documents the three params and the commented-out purge switch.

Hosting: `firebase.json` serves `apps/whiteboard/dist` with an SPA rewrite (`** -> /index.html`) and `Cache-Control: no-cache, must-revalidate`. Storage CORS (`storage-cors.*.json`) allows only `GET`; the client reads with the Storage SDK.

```mermaid
flowchart LR
  subgraph Browser["Browser (apps/whiteboard)"]
    CS[cloud-scene-store.ts]
    LR[live-room.ts]
    UI[workspace, sharing, notes]
  end
  subgraph SEA["asia-southeast1 (prod)"]
    CALL["Callables: project access, slideNotes,<br/>migrateBoardToV2, renameBoardV2"]
    SCHED["cleanupV2Scenes daily<br/>purgeDeletedV2Boards daily (opt-in)"]
    RTDB[(Realtime Database<br/>rooms, access mirror)]
  end
  subgraph SOUTH["asia-south1 (prod)"]
    FST[(Firestore)]
    FTRIG["checkpointSceneHead<br/>revoke*TokensOnAccessChange<br/>mirrorBoardAccessToRtdb, mirrorProjectAccess<br/>syncBoardShareView, syncProjectShareView<br/>publishProjectBoard, claimProjectOnCreate<br/>refreshProjectStorageAccessOnProjectWrite"]
  end
  GCS[(Cloud Storage<br/>boards/{id}/scenes, files)]
  CS -- upload object --> GCS
  CS -- head transaction --> FST
  LR -- sessions, presence, elements --> RTDB
  UI --> CALL
  CALL --> FST & GCS
  FST -- onDocumentWritten --> FTRIG
  FTRIG --> FST & RTDB & GCS
  SCHED --> FST & GCS & RTDB
```

---

## 2. Function catalogue

19 exports (`functions/src/index.ts`, `functions/src/v2/index.ts`). `index.ts` still imports the sharing functions from `project-access.ts`, which is now only a re-export barrel over `functions/src/sharing/*`; the Module column names the file that holds the code.

| Function | Kind | Module | Purpose |
| --- | --- | --- | --- |
| `manageProject` | callable | `sharing/manage-project.ts` | Repair, rename, share or delete an owned project |
| `manageBoardAccess` | callable | `sharing/manage-board.ts` | Board sharing policy changes (writes `boardShares`) |
| `listSharedProjects` | callable | `sharing/list-shared.ts` | Projects and boards shared with the caller |
| `createProjectBoard` | callable | `sharing/manage-board.ts` | Board creation inside a shared project (no scene document; the first head comes from the migration on first open) |
| `mirrorProjectAccess` | trigger `projectShares/{id}` | `sharing/triggers.ts` | RTDB `projectAccess` mirror |
| `syncBoardShareView`, `syncProjectShareView` | triggers `boardShares/{id}`, `projectShares/{id}` | `sharing/triggers.ts` | Readable `boardShareViews`/`projectShareViews` projections |
| `publishProjectBoard` | trigger `users/{owner}/projects/{p}/boards/{b}` | `sharing/publish-board.ts` | Publishes owner board metadata into shared-project policy |
| `mirrorBoardAccessToRtdb` | trigger `boardShares/{id}` | `index.ts` | RTDB `boardAccess` mirror and `storageAccess` refresh |
| `claimProjectOnCreate` | trigger (create) `users/{owner}/projects/{p}` (retry on) | `v2/project-claims.ts` | Records `projectClaims/{p}`: the first owner of a project id wins |
| `refreshProjectStorageAccessOnProjectWrite` | trigger `users/{owner}/projects/{p}` (retry on) | `v2/storage-access-trigger.ts` | Refreshes `storageAccess/*` when a project is deleted or restored |
| `purgeDeletedV2Boards` | schedule, every 24 hours (opt-in) | `v2/purge-scheduled.ts` | Purges boards and projects deleted more than 30 days ago when `V2_PURGE_ENABLED=true` ([§3.6](#36-purge-of-deleted-boards-and-projects)) |
| `slideNotes` | callable | `slide-notes.ts` | Speaker notes: `read`, `write` (revision-checked, receipts), `list`, `version` |
| `checkpointSceneHead` | trigger `sceneHeads/{id}` (retry on) | `v2/checkpoint-trigger.ts` | Keep the previous object as a version (with notes) or delete it |
| `cleanupV2Scenes` | schedule, every 24 hours | `v2/cleanup-scheduled.ts` | Retention: expired versions, orphan objects and files, abandoned room records |
| `migrateBoardToV2` | callable | `v2/migrate.ts` | Lazy migration of a v1 board; any reader may call it |
| `renameBoardV2` | callable | `v2/rename.ts` | Owner or editor rename: owner's metadata document and `boardShares.boardName` |
| `revokeBoardTokensOnAccessChange` | trigger `boardShares/{id}` | `v2/revoke-download-tokens.ts` | Strip download tokens under `boards/{id}/` when read access may have narrowed |
| `revokeProjectTokensOnAccessChange` | trigger `projectShares/{id}` | `v2/revoke-download-tokens.ts` | Same, for every board whose `boardShares` policy names the project |

Non-exported helpers:

| Module | Job |
| --- | --- |
| `project-access.ts` | Re-export barrel: the sharing callables and triggers plus the policy helpers that `index.ts`, the backfill and the tests import (`mirrorCurrentPolicy`, `syncPolicyView`, `publishBoardPolicy`, `policyRole`) |
| `sharing/request.ts` | Request validation and policy building blocks shared by the sharing callables (`identity`, `sanitizePolicy`, `SHARE_ROLES`) |
| `sharing/policy.ts` | Everything derived from `boardShares`/`projectShares`: the RTDB mirror, the PII-free share views, storage access, and the two-phase policy write (`mutatePolicy`) |
| `access-role.ts`, `asset-policy.ts` | Role from a policy; speaker-note and asset access checks |
| `scene-access.ts` | `authorizeScene`, used by migration and rename |
| `v2/iterate.ts` | Iteration helpers for the scheduled jobs and operator backfills: `inBatches`, `pagedQuery`, `ownerOfProject`, `ownerBoardOf` |
| `backfill-board-access.ts` | Operator backfill of the share views only. It refuses to run without `--views-only`; the former full mode (registering legacy private boards in `boardShares` and rewriting the RTDB mirror) was removed |

---

## 3. Scene storage (v2)

### 3.1 Data model

| Location | Shape | Written by |
| --- | --- | --- |
| Firestore `sceneHeads/{boardId}` | `{ formatVersion: 3, ownerId, projectId, revision, objectPath, sha256, sizeBytes, elementCount, updatedAt, updatedBy, reason, label?, lastCheckpointAt: null, foldedCount?, foldedThrough?, foldedDigest? }`. Writers send `HEAD_WRITE_FORMAT_VERSION` (3), the only format the rules accept; readers also accept 2 (heads written before delta saves) | Clients (CAS), `migrateBoardToV2`, compaction (keeps the stored format) |
| Firestore `sceneHeads/{boardId}/versions/{revision}` | `{ revision, objectPath, sha256, sizeBytes, elementCount, fileIds, createdAt, createdBy, reason, keptBecause, label, expiresAt, ... }` | Functions only |
| Storage `boards/{boardId}/scenes/{revision}-{uuid}.json.gz` | gzip of `{ formatVersion: 2, elements, appState, files: {id → metadata}, fileIds }` | Clients, migration |
| Storage `boards/{boardId}/files/{fileId}` | Image bytes, immutable | Clients, migration |
| Firestore `slideNotes/{boardId}/notes/*`, `receipts/*`, `versions/{rev}/pages/*` | Speaker notes, write receipts (TTL on `expiresAt`), version notes | `slideNotes`, `checkpointSceneHead`, migration |
| Firestore `system/v2SceneCleanup` | Cleanup cursor | `cleanupV2Scenes` |
| Firestore `system/v2DeletedPurge` | `{ lastRunAt, lastSummary }` of the last enabled purge run (a disabled run writes nothing) | `purgeDeletedV2Boards` |

`functions/src/v2/format.ts` is the contract (paths, types, gzip codec, constants) and is mirrored by `apps/whiteboard/src/features/board-core/format.ts`; `tests/v2-backend/format-contract.test.mjs` checks both.

### 3.2 Limits

| Limit | Value | Where |
| --- | --- | --- |
| Scene object | ≤ 32 MiB, `application/gzip` | `storage.rules`, `MAX_SCENE_OBJECT_BYTES` |
| Image file | ≤ 10 MiB, `image/*` | `storage.rules`, `MAX_FILE_BYTES` |
| Version label | ≤ 200 chars | `MAX_LABEL_LENGTH` |
| Version expiry | 30 days (named: none) | `VERSION_TTL_DAYS` |
| Orphan grace | 1 day | `ORPHAN_GRACE_MS` |
| Cleanup budget | per board 200 expired versions, 2,000 listed objects, 500 deletions; per run 7 min, 5,000 boards | `cleanup-board.ts`, `cleanup-scheduled.ts` |

### 3.3 Write path

1. The client uploads the object (create-only; custom metadata `uploaderUid`, plus `ownerId`/`projectId` before the first head exists).
2. Firestore transaction: read head; if `revision !== base`, abort as a conflict; otherwise write `revision + 1`.
3. On conflict the client deletes its upload (allowed for the uploader within 10 minutes, never the head's object), merges with the newer head by LWW and retries.
4. `checkpointSceneHead` then keeps or deletes the previous object ([version-history.md](version-history.md)).

### 3.4 Migration (kept until every environment has run `migrate-all --apply`)

| Module | Job |
| --- | --- |
| `v2/migrate.ts` | `migrateBoardToV2` callable and the shared `migrateBoard()` core: reads the board's documents in one batch, gives a board without legacy content its empty head with a plain create, and hands legacy content to `migrate-legacy.ts` |
| `v2/migrate-legacy.ts` | `migrateLegacyBoard()`: the legacy head scene, its image bytes and recent legacy history thinned to checkpoints (at most `MAX_MIGRATED_VERSIONS` = 50), all in one create-if-absent transaction |
| `v2/migrate-common.ts` | Types and building blocks both paths share: `MigrationResult`, `summarizeHead`, `legacyToSceneObject`, `uploadScene`, `discardUploads`, `newHead`, `flattenNotes` |
| `v2/create-board.ts` | First open of a board created on this device: `migrateBoardToV2({ create })` writes the missing project and board metadata in the same call |
| `v2/migrate-all-admin.ts` | `migrateAllBoardsToV2()` for `scripts/v2/migrate-all.mjs` (not deployed) |
| `v2/legacy-reader.ts`, `v2/legacy-scene-read.ts` | Read legacy content through the Admin SDK: chunked `boardScenes` revisions (digest-checked) or embedded scenes on board documents |
| `v2/legacy-notes.ts` | Flattens the legacy note snapshot into `slideNotes/{id}/notes/*`; copies each migrated version's notes |
| `v2/migrate-files.ts` | Copies legacy image bytes to `boards/{id}/files/{fileId}` |

One transaction creates the head and the converted versions only if the head is still absent; a concurrent loser deletes its uploads and returns the winner's head. Legacy documents are never written. No legacy rules remain, so legacy data is readable only by the Admin SDK.

### 3.5 Token revocation (`v2/revoke-download-tokens.ts`, `cbee537`)

Storage token URLs bypass the rules, and any reader can learn or mint one. `readAccessNarrowed(before, after)` is true when a policy write may have removed a reader: policy deleted or soft-deleted, link sharing turned off, an invitee removed, project inheritance turned off, or owner/project changed. Then every object under `boards/{id}/` loses its tokens (production: the `firebaseStorageDownloadTokens` metadata key; emulator: its `delete_token` endpoint). Role downgrades keep read access and revoke nothing. The client never uses token URLs.

Tokens issued before these functions are deployed stay valid until the board's next access narrowing; a one-off revocation over existing boards is advisable ([security-fixes.md](../rework/security-fixes.md)).

### 3.6 Purge of deleted boards and projects

Deleting a board (`manageBoardAccess` `delete`) or a project (`manageProject` `delete`) is a soft delete: access is revoked at once and the content stays. After a grace period of 30 days (`PURGE_GRACE_DAYS`, the version retention) the purge deletes the content. Until then an operator can restore a board by clearing its deletion markers.

| Module | Job |
| --- | --- |
| `v2/purge-scheduled.ts` | `purgeDeletedV2Boards`, daily. `purgeEnabled()` reads `V2_PURGE_ENABLED`; when it is not exactly `true`, `runScheduledPurge()` logs `v2-purge-disabled` and reads or writes nothing. When enabled it runs the purge and records the summary in `system/v2DeletedPurge` |
| `v2/purge-deleted.ts` | `runDeletedPurge()`: the run itself, with a time budget, a board cap and a Storage deletion cap per board. Re-exports the purge and decision helpers |
| `v2/purge-board.ts` | `purgeBoard()`, `purgeBoardSafely()` and `purgeProject()`: re-read the authoritative documents, delete the content, then write the tombstone after a liveness re-check in the same transaction |
| `v2/purge-decision.ts` | Pure liveness rules (`evaluateBoardDeletion`, `evaluateProjectDeletion`, `resolveBinding`). Every deletion marker present must agree, so a partial restore already keeps the content |
| `scripts/v2/purge-deleted.mjs` | Operator script over `functions/lib/v2/purge-deleted.js`. Dry run by default; `--apply` deletes. It does not depend on `V2_PURGE_ENABLED` |
| `scripts/v2/purge-legacy.mjs` | Operator script that deletes the v1 data (Firestore, Storage, RTDB) of every board with a readable v2 head, and keeps the rest. Dry run by default; `--apply` deletes ([rollout.md](../rework/rollout.md), step 14) |

What is deleted: Storage `boards/{id}/`, `sceneHeads/{id}` with its versions, `slideNotes/{id}` (notes, receipts, version notes), RTDB `rooms/{id}` and `boardAccess/{id}`, `storageAccess/{id}`, and `boardShareViews/{id}` with its member records.

What stays: `boardShares/{id}` and `projectShares/{id}`, reduced to the owner and project binding plus `deletedAt` and `purgedAt`, so the id can never be bound to another owner. The RTDB `projectAccess/{id}` mirror is rewritten from the tombstone, never deleted. The owner's private project and board documents stay too; they hold only names and timestamps.

The work is idempotent: a board is marked purged only after everything is gone, so an interrupted purge continues on the next run.

---

## 4. Rules

### 4.1 `firestore.rules` (≈ 12 KB)

| Path | Rule summary |
| --- | --- |
| `users/{uid}/projects/{p}(/boards/{b})` | Owner metadata. `scene`/`sceneId` are never written. Legacy content blocks client head creation (`v2NoLegacyContent`) until the legacy data is purged |
| `projectShares`, `boardShares` | Functions only (editors rename through `renameBoardV2`) |
| `projectShareViews`, `boardShareViews` (+ `members/{email}`) | Readable projections for the client's role resolution |
| `sceneHeads/{id}` | Get by readers (a missing head answers not-found). Create by editors with `revision == 1` and the board's real owner/project. Update by editors: CAS `revision == resource.revision + 1`, object path pattern, immutable owner/project, `updatedAt == request.time`, `updatedBy == auth.uid`, client reasons only, exact key set |
| `sceneHeads/{id}/versions/*` | Read by readers; writes denied |
| `slideNotes/**` | No client access (callable only) |

### 4.2 `storage.rules` (≈ 7 KB)

| Path | Rule summary |
| --- | --- |
| `boards/{id}/scenes/{name}` | Read by readers. Create once by editors: name pattern, gzip, ≤ 32 MiB, optional `uploaderUid == auth.uid`. Never updated. Uploader may delete within 10 minutes unless it is the head's object |
| `boards/{id}/files/{fileId}` | Read by readers. `getMetadata` of a missing file answers not-found to readers (and to any signed-in caller while the board has no head). Create once by editors: id pattern, `image/*`, ≤ 10 MiB. Never updated or deleted by clients |
| Everything else | Denied (`boards/*/snapshots/*` and legacy asset paths are gone) |

### 4.3 `database.rules.json` (≈ 18 KB)

Only `boardAccess`, `projectAccess` (functions-only mirror) and `rooms/{id}/{sessions,presence,elements}`. See [realtime-collaboration.md §3](realtime-collaboration.md#3-rtdb-data-tree), including the `cbee537` rules for `joinedAt` and `canEdit`.

### 4.4 `firestore.indexes.json`

No composite indexes. Field overrides: `versions.expiresAt` (cleanup queries), the TTL on `receipts.expiresAt` (note receipts), and index exemptions for large fields (`pages.notes`, plus `chunks.payload`, `pages.references` and `noteChunks.*`, which only legacy data still uses).

---

## 5. Emulator configurations

Every config uses a `demo-*` project id; none touches a real project.

| Config | Ports | Functions | Used by |
| --- | --- | --- | --- |
| `firebase.json` | auth 9099, firestore 8080, database 9000, storage 9199, UI 4000 | yes | Manual `firebase emulators:start`; also the deploy config |
| `image-persistence.firebase.json` | same ports as `firebase.json`, UI off | yes | `tests/run-all-tests.mjs` image, slides and deleted-project stages (`demo-image-persistence`) |
| `projects.firebase.json` | 2xxxx block | yes | `tests/run-projects-e2e.mjs`, `tests/run-all-tests.mjs` |
| `regression.firebase.json` | 4xxxx block | yes | `tests/run-regression-tests.mjs` (`demo-regression`) |
| `v2-backend.firebase.json` | 9500–9599 | yes (phase B) | `tests/v2-backend/run.mjs` |
| `v2-client.firebase.json` | 9600–9640 | no | `tests/v2-client/run-emulator-tests.mjs` |
| `v2.firebase.json` | 9900–9970 | yes | `tests/v2-wire/run-e2e.mjs` (project `demo-image-persistence`) |
| `security-fixes.firebase.json` | 9401–9405 | no | `tests/security-fixes/run.mjs` |
| `security-audit.firebase.json`, `security-e2e.firebase.json` | 1xxxx block (shared, so not concurrently) | e2e only | `tests/run-security-probes.mjs` (security-e2e); security-audit by hand |
| `measure.firebase.json` | 9300–9370 | yes | `scripts/measure/run.mjs` |
| `phase1.firebase.json` | 9700–9770 | yes | `tests/editor/run-smoke.mjs` (`demo-phase1`) |

`board-history.firebase.json` and `integration.firebase.json` were removed in Phase 3. See [testing-and-tooling.md](testing-and-tooling.md) for the runners.

---

## 6. Invariants and failure handling

1. **The head is the only mutable scene pointer**, moved by exactly one revision per commit; objects and files are create-once.
2. **The trigger is idempotent**: version ids are previous revisions created only if absent; it reads the head fresh before deleting and never deletes the head's object or a versioned object.
3. **Cleanup fails closed**: an unreadable head object or version file list skips the board.
4. **Room cleanup never deletes a record newer than the head**, and treats a cold `null` transaction value as "retry with the server value" (B22).
5. **Migration is all-or-nothing per board** and never writes legacy data.
6. **Token revocation runs on every narrowing write** and is a no-op when nothing narrowed.
7. **The scheduled purge is off unless the project opts in** (`V2_PURGE_ENABLED=true`), and every purge re-checks the deletion markers before it writes a tombstone.

---

## 7. Cross-area touchpoints

- **Board editor and core**: client write path and `migrateBoardToV2` via `ensureV2Head` ([board-editor-and-scenes.md](board-editor-and-scenes.md)).
- **Sharing**: the `sharing/*` callables and triggers (re-exported by `project-access.ts`), share views, RTDB mirror ([workspace-projects-sharing.md](workspace-projects-sharing.md)).
- **History**: `checkpointSceneHead`, `cleanupV2Scenes`, version notes ([version-history.md](version-history.md)).
- **Collaboration**: RTDB rules and room cleanup ([realtime-collaboration.md](realtime-collaboration.md)).
- **Slides**: `slideNotes` ([slides-presentation-mcp.md](slides-presentation-mcp.md)).

---

## 8. Observed risks

The v1 risks (callable fan-out per save, pin leases, GC quarantine races, cross-region scene transactions, unbounded epoch records) referred to deleted code (`eb8c8c1`). Current ones:

| # | Risk |
| --- | --- |
| F1 | **Deleted heads orphan objects.** The sweep walks `sceneHeads`, so objects of a board whose head is deleted are never visited. The purge deletes a board's Storage content together with its head, so this happens only if a head is deleted some other way. |
| F6 | **The purge is off where `V2_PURGE_ENABLED` is unset.** Deleted boards then keep their content (with access revoked) until an operator enables the switch or runs `scripts/v2/purge-deleted.mjs --apply`. The production rollout keeps it off for now ([rollout.md](../rework/rollout.md) step 13). |
| F2 | **Tokens leaked before the revocation deploy** stay valid until the board's next access narrowing. |
| F3 | **Migration code and `v2NoLegacyContent` stay** until every environment has run `migrate-all --apply` and the legacy data is purged (deploy step 5 in [phase3-plan.md](../rework/phase3-plan.md)). |
| F4 | **Unused keys in env files.** `functions/.env.open-excalidraw-b2ab4` and `.env.open-excalidraw-dev-2` still set `RTDB_FUNCTION_REGION` and `SCENE_TOMBSTONE_COMPACTION_ENABLED`, which no code reads. Harmless. |
| F5 | **Images uploaded and then offline for more than a day** can be swept before the scene that references them is saved; the client re-checks and re-uploads on save. |

### Doc and code disagreements

| Doc | Claim | Code |
| --- | --- | --- |
| ADR 006, both ADR 007s, `docs/guides/chunked-board-maintenance.md`, `docs/handoffs/scene-maintenance-*` | Chunked storage, maintenance GC, generation reset | Historical; deleted in `eb8c8c1` |
| ADR 003, `docs/features/image-upload-persistence.md` | Images only through `boardAsset`; Storage denies direct access | Images are read directly with rule-checked `getBytes` from `boards/{id}/files/*` |
