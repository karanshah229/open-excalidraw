# v2 backend (ADR 008): checkpoints, cleanup, migration, rules

Backend half of the simple board core from [ADR 008](../decisions/008-simple-board-core.md). The functions are exported from `functions/src/index.ts` and the rules live in the real rules files. Nothing is deployed; everything is verified on local emulators.

> **Status after Phase 3 (2026-11-22).** The v1 backend is deleted (`eb8c8c1`); see [Phase 3 server](#phase-3-server-v1-backend-deleted). The rollout gate, the RTDB `migratedToV2` flag, the migration fence and the `docs/rework/v2-rules/` fragments described in the Phase 2 sections below no longer exist; those sections are marked. `cbee537` added the download-token revocation triggers ([below](#download-token-revocation-cbee537)) and the room `joinedAt`/`canEdit` rules.

## Modules (`functions/src/v2/`)

| File | Role |
|---|---|
| `format.ts` | The contract: paths, document types, scene object type, gzip encode/decode, constants. Pure (only `node:zlib` / `node:crypto`). Mirrored by `apps/whiteboard/src/features/board-core/format.ts`. |
| `params.ts` | Reuses the existing params `FIRESTORE_FUNCTION_REGION`, `SYNC_ACCESS_FUNCTION_REGION`, `ASSET_ENFORCE_APP_CHECK`. |
| `storage-io.ts` | Admin Storage helpers (download/decode, idempotent delete, create-only upload, list, copy); `unlessStatus`/`unlessMissing` turn one HTTP status into a fallback value. |
| `iterate.ts` | Shared iteration helpers: `inBatches` (bounded parallelism), `pagedQuery` (async generator over a Firestore query), `ownerOfProject`/`ownerBoardOf` (owner and project of a `users/{o}/projects/{p}(/boards/{b})` path). |
| `versions.ts` | Head/version refs, `readData` (one document, optionally inside a transaction), version document builder, newest-version and "is this object referenced" queries. |
| `checkpoint-trigger.ts` | `checkpointSceneHead`: Firestore `onDocumentWritten sceneHeads/{boardId}` (retry on). Core `processHeadWrite()` and pure `decideKeepPrevious()` are exported. |
| `merge.ts` | Delta saves: server port of the client's `mergeElements`, `pruneTombstones`, `referencedFileIds`, plus `foldDeltas()` (base + deltas, composed like the client's `composeSceneObject`). Pinned by `merge-contract.test.mjs`. |
| `compact.ts` | Delta saves: `compactBoard()` folds pending deltas into a new base under the server-only lease `compaction/{boardId}`, commits the head only if its revision is unchanged (reason `compact`, `foldedCount`, `foldedThrough`), then deletes exactly the delta ids it read. Thresholds are the `COMPACT_*` constants. |
| `delta-trigger.ts` | `compactSceneDeltas`: `onDocumentCreated sceneHeads/{boardId}/deltas/{deltaId}` (retry off), calls `compactBoard()` when a threshold is reached. |
| `cleanup-board.ts` | Per-board retention: expired versions, orphan scene objects, orphan image files (B30), abandoned room records. Fails closed. |
| `room-cleanup.ts` | Conditional RTDB removal with the B22 cold-cache pattern; abandoned-room cleanup. |
| `cleanup-scheduled.ts` | `cleanupV2Scenes`: daily schedule, cursor over `sceneHeads`, time and board budget, per-board error isolation. Core `runSceneCleanup()`. |
| `purge-deleted.ts` | Purge of deleted boards and projects after the 30-day grace period (finding F3): the run, `runDeletedPurge()`, and the public surface (re-exports `purgeBoard()`, `purgeProject()`, `evaluateBoardDeletion()`). Shared by the schedule and `scripts/v2/purge-deleted.mjs`. |
| `purge-decision.ts` | Pure liveness decisions: `evaluateBoardDeletion()`, `evaluateProjectDeletion()`, `resolveBinding()`, `deletionTimeMs()`, `PURGE_GRACE_*`. |
| `purge-board.ts` | `purgeBoard()` and `purgeProject()`: content deletion, then the tombstone after a re-check in the same transaction. |
| `purge-scheduled.ts` | `purgeDeletedV2Boards`: daily schedule around `runDeletedPurge()`, **opt-in per project** (`V2_PURGE_ENABLED=true`, see [below](#purge-switch-v2_purge_enabled)); last summary in `system/v2DeletedPurge`. |
| `legacy-reader.ts` | Read-only legacy access through the Admin SDK (`readLegacyBoard`, `listLegacyVersionCandidates`, `loadLegacyRevision`). Since Phase 3 it reads chunked revisions through `legacy-scene-read.ts` instead of `board-scenes.ts`. |
| `legacy-scene-read.ts` | Phase 3: the trimmed legacy chunk reader (`loadLegacySceneRevision`, digest-checked), extracted from the deleted `board-scenes.ts`. |
| `legacy-notes.ts` | Phase 3: `flattenLegacyNotes` (legacy snapshot → `slideNotes/{id}/notes/*`) and `copyLegacyVersionNotes` (snapshot text → version notes). |
| `notes.ts` | Version notes: `snapshotVersionNotes`, `storeVersionNotes`, `loadVersionNotes`, `loadCurrentNotes`. |
| `migrate-files.ts` | Copies legacy image bytes to `boards/{id}/files/{fileId}`, only from this board's own asset roots or embedded data URLs. |
| `migrate.ts` | `migrateBoardToV2` callable and the shared `migrateBoard()` core (existing head, brand-new board). |
| `migrate-legacy.ts` | `migrateBoard()` for a board with legacy content: head scene, images, thinned history, one create-if-absent transaction. |
| `migrate-common.ts` | Migration types (`MigrationOptions`, `MigrationResult`) and shared steps (`legacyToSceneObject`, `uploadScene`, `newHead`, `discardUploads`, `flattenNotes`). |
| `migrate-all-admin.ts` | `migrateAllBoardsToV2()` for the operator script `scripts/v2/migrate-all.mjs` (not deployed). |
| `rename.ts` | `renameBoardV2` callable: owner or editor rename of the owner's metadata document and `boardShares.boardName`. |
| `revoke-download-tokens.ts` | `revokeBoardTokensOnAccessChange`, `revokeProjectTokensOnAccessChange` (security finding #11). |
| ~~`rollout-gate.ts`~~ | Deleted in Phase 3. It held `assertBoardNotMigrated()` / `isBoardMigrated()` for legacy writers and the RTDB fence `boards/{id}/migratedToV2`. |
| `index.ts` | Exports `checkpointSceneHead`, `cleanupV2Scenes`, `compactSceneDeltas`, `purgeDeletedV2Boards`, `migrateBoardToV2`, `renameBoardV2`, `revokeBoardTokensOnAccessChange`, `revokeProjectTokensOnAccessChange`; re-exported by `functions/src/index.ts`. |

## Data model

| Location | Shape | Written by |
|---|---|---|
| Firestore `sceneHeads/{boardId}` | `{ formatVersion: 2, ownerId, projectId, revision, objectPath, sha256, sizeBytes, elementCount, updatedAt, updatedBy, reason, label?, lastCheckpointAt? (always null) }` | Clients (CAS, rules) and `migrateBoardToV2` |
| Firestore `sceneHeads/{boardId}/deltas/{deltaId}` (delta saves; no client writes them yet) | `{ formatVersion: 1, baseRevision, body (gzip JSON of { elements, appState?, files, fileIds }, <= 256 KiB), sizeBytes, elementCount, createdAt, createdBy }`. Heads may carry `foldedCount` / `foldedThrough` and `formatVersion` 3; see [delta-saves-design.md](delta-saves-design.md) | Editors create; compaction deletes |
| Firestore `sceneHeads/{boardId}/versions/{revision}` | `{ formatVersion, revision, objectPath, sha256, sizeBytes, elementCount, fileIds, createdAt, createdBy, reason, keptBecause, label, expiresAt }` | Functions only |
| Storage `boards/{boardId}/scenes/{revision}-{uuid}.json.gz` | gzip of `{ formatVersion: 2, elements, appState (persisted subset), files: {id → metadata}, fileIds }` | Clients, migration |
| Storage `boards/{boardId}/files/{fileId}` | image bytes, immutable | Clients, migration |
| RTDB `rooms/{boardId}/sessions/{sessionId}` | `{ uid, joinedAt }` | Clients |
| RTDB `rooms/{boardId}/presence/{sessionId}` | `{ uid, name, color, avatarUrl?, cursor?, selectedIds?, role, lastSeen }` | Clients |
| RTDB `rooms/{boardId}/elements/{elementId}` | `{ version, versionNonce, data, updatedBy, updatedAt }` | Clients; daily cleanup removes |

- **`sha256` and `sizeBytes` describe the stored gzip bytes**, so a reader can check a download. Node zlib and browser `CompressionStream` produce different bytes for the same JSON; both decode either.
- **`fileIds`** lists every file the scene references: keys of `files` plus `fileId` of image elements, tombstoned ones included, so undo and restore keep their images.

### Checkpoint decision (`decideKeepPrevious`)

When the head moves from object P (revision r) to Q, P is kept as `versions/{r}` if any of these holds, otherwise P is deleted:

| Condition | `keptBecause` |
|---|---|
| The new write's reason is `restore`, `import` or `named` | that reason |
| P was written with reason `named` | `named` |
| P was written by the migration (`migrate`) | `migrated` |
| The board has no version yet | `first` |
| The new write's `updatedAt` is at least 5 minutes after the newest version's `createdAt` | `interval` |

A `named` write also creates `versions/{newRevision}` immediately (label kept, no expiry), so it is listed before anything replaces it. `createdAt` is P's `updatedAt`; automatic versions expire 30 days after that. The version's `fileIds`, `sha256`, size and element count come from reading the object, not from the client-written head.

Safety rules, re-checked on every retry:
- The version id is the previous revision and is created only if absent.
- A retry after a delete finds the object missing and creates nothing.
- Before deleting, the function reads the head fresh and never deletes the object it points at.
- It never deletes an object referenced by any version document.
- It ignores paths that are not this board's scene objects.

### Daily cleanup (`cleanupV2Scenes`)

```mermaid
flowchart LR
  C[cursor in system/v2SceneCleanup] --> P[next page of sceneHeads]
  P --> B{for each board, within budget}
  B --> E[expired versions: object, then doc]
  E --> S[orphan scene objects older than 1 day]
  S --> F[orphan files older than 1 day, not in head object or any retained version]
  F --> R[room with no sessions: drop records the head contains, stale presence]
  B -- error --> L[log, count, continue]
  B --> N[save cursor]
```

- Expired versions are deleted object first, then document. The object is kept if the head or another retained version still uses it.
- The run is bounded per board (200 expired versions, 2,000 listed objects per prefix, 500 deletions) and per run (7 minutes, 5,000 boards). The walk resumes after the cursor and wraps once.
- **Fails closed.** If the head object is missing or corrupt, or a version's file references cannot be determined, the board throws. Its images and room records are not touched, and the run moves on to the next board.
- Room records are removed only if the head wins LWW against them (lower version, or equal version with a nonce at least as high). Records newer than the head, or for elements the head lacks, are kept for the next client to merge and save.

### Purge of deleted boards and projects (`purgeDeletedV2Boards`, finding F3)

Deleting a board or project is a soft delete: access goes at once, the content stays for a **30-day grace period** (`PURGE_GRACE_DAYS`, equal to the version retention), so an operator can still restore an accidental delete with its full history. After that the daily `purgeDeletedV2Boards` (where enabled) or `scripts/v2/purge-deleted.mjs` deletes the content.

#### Purge switch (`V2_PURGE_ENABLED`)

**The scheduled purge is off on production until the owner enables it** (owner decision, 2026-11-28; [rollout.md step 13](rollout.md#13-purge-job-stays-off-on-production)). The job is still deployed and runs daily, but `runScheduledPurge()` only purges when the project's `functions/.env.<projectId>` contains `V2_PURGE_ENABLED=true` (exactly `true`, surrounding whitespace ignored). Otherwise it logs `v2-purge-disabled` and returns without reading or writing anything (no `system/v2DeletedPurge` update).

| Project | `V2_PURGE_ENABLED` | Effect |
|---|---|---|
| `open-excalidraw-dev-2` | `true` (to be added to the git-ignored `functions/.env.open-excalidraw-dev-2`) | daily purge runs |
| `open-excalidraw-b2ab4` | unset | the job logs and does nothing |
| emulators (`demo-*`) | unset | nothing (the emulators do not run schedules anyway) |

It is a plain environment variable from the dotenv file, not a `defineBoolean` param: the Firebase CLI prompts for (and in non-interactive mode refuses to deploy without) any param missing from `.env.<project>`, even one with a default, so a param would have forced a value into every project's file. To enable it later: add `V2_PURGE_ENABLED=true` to `functions/.env.<projectId>` and redeploy the functions (`--only functions:purgeDeletedV2Boards` is enough). To disable: remove the line (or set anything else) and redeploy. The operator script does not depend on the switch, so dry runs (`purge-deleted.mjs` without `--apply`) work everywhere.

```mermaid
flowchart LR
  W1[boardShares deletedAt older than 30 d, no purgedAt] --> B
  W2[projectShares deletedAt older than 30 d, no purgedAt] --> P[each board of the project] --> B
  B{re-check the authoritative documents} -- live, restored or in grace --> K[keep, count]
  B -- deleted and past grace --> R[RTDB room] --> H[head + versions] --> N[slideNotes] --> S[Storage boards/id/, bounded]
  S -- more left --> X[partial: next run continues]
  S --> T[tombstone in a re-checked transaction] --> D[delete storageAccess, share view + members, RTDB boardAccess]
```

| Deleted | Kept (tombstone) | Why it stays |
|---|---|---|
| Storage `boards/{id}/` (scene objects, images) | `boardShares/{id}` reduced to `{ boardId, ownerId, projectId, deletedAt, purgedAt }` plus closed sharing fields and a bumped `accessRevision`; no emails, names or legacy scene | Keeps the id bound to its owner: while it exists, `v2Access` and `publishBoardPolicy` refuse a head, Storage access or a policy for the id to anyone else, so a purged id is never re-bound. `purgedAt` makes later runs skip it |
| `sceneHeads/{id}` + versions | `projectShares/{id}` reduced the same way; its view and RTDB mirror are rewritten from it (members and emails gone) | Keeps the project id claimed (F1 squatting) and `projectAccess/{id}` blocked: the RTDB rules treat a missing project mirror as "not blocked" |
| `slideNotes/{id}` (notes, receipts, version notes) | The owner's private `users/{o}/projects/{p}` and `.../boards/{b}` | Clients can neither delete them nor update a deleted one, which stops the owner's other devices from re-creating the board; they hold only names and timestamps |
| RTDB `rooms/{id}` and `boardAccess/{id}`; `storageAccess/{id}`; `boardShareViews/{id}` + members | | Each missing record means "denied" in the rules. The deployed triggers on the tombstone write may re-derive denied-only copies (no emails, not live), with the same effect |

- **Liveness at purge time.** A board is purged only when every deletion marker present agrees. Board level: private board `active === false` **and** its policy (same owner and project) has `deletedAt`. Project level: private project `deletedAt` **and** the owner's own `projectShares` (if any) has `deletedAt`. A partial restore (B73: clearing the private project's `deletedAt`, or setting the board `active: true`) therefore keeps the content. The decision is repeated inside the transaction that writes the tombstone.
- **No restore path in the product.** The rules refuse to clear `deletedAt` or revive an inactive board, and `mutatePolicy` refuses to un-delete a policy. Restoring is an operator action within the grace period: clear the markers above.
- **Deletion time.** The board policy's `deletedAt`; for a project, the later of the private and the policy `deletedAt`. An unparseable time, missing metadata, or a policy/head binding mismatch skips the board (counted with a reason); it never purges it.
- **Bounded and resumable.** 7-minute budget, 500 boards purged per run (read-only verdicts do not count), 2,000 Storage deletions per board per run. The head goes before Storage, and `purgedAt` is written only after everything is gone, so an interrupted board continues on the next run. A failing board is logged and counted; the run goes on.
- **Cleanup walk.** `cleanupV2Scenes` walks `sceneHeads`. The purge deletes the head first, so a purged (or half-purged) board is never walked again. During the grace period the cleanup keeps applying normal retention.
- **Queries.** `deletedAt` is an ISO string (`functions/src/sharing/`), so `where('deletedAt', '<=', cutoffIso)` finds old deletions with the default single-field index; a non-string `deletedAt` would not be found. Each run re-reads the purged tombstones older than the cutoff (a two-field `select`), which is cheap at the expected volume.
- **Not purged:** legacy v1 content of deleted boards (`boardScenes`, legacy Storage paths). That goes with the legacy data purge.

Operator script (same library code; dry run by default):

```sh
pnpm --filter @agentic-whiteboard/functions build
node scripts/v2/purge-deleted.mjs --project <id>                                   # dry run: would-purge / in-grace / live
node scripts/v2/purge-deleted.mjs --project <id> --apply --report r.json
node scripts/v2/purge-deleted.mjs --project <id> --board <id> --older-than-days 0 --apply   # one board now
node scripts/v2/purge-deleted.mjs --project <id> --deleted-project <id> --apply
```

`--project` is required, and `open-excalidraw-b2ab4` also needs `--i-understand-production`. `--older-than-days` defaults to 30; below 30 the script warns that recent deletions can no longer be restored. Exit code 1 means some boards failed; re-running is safe (`already-purged`).

Tests: `tests/v2-backend/purge-deleted.test.mjs` covers purge after grace, nothing before it, dry run, rerun, live, restored and partially restored boards, a restored project, project purge, bounded Storage work, an id that cannot be re-bound, the switch (only `true` enables; a disabled scheduled run purges and records nothing, an enabled one purges and records its summary), and the script. On dev, `tests/v2-dev/server-dev.mjs --only=deletion` purges its test board and project with grace 0 and asserts the content is gone.

## Rules (`firestore.rules`, `storage.rules`, `database.rules.json`)

The v2 rules live in the real rules files. Since Phase 3 the legacy rules are gone (only `v2NoLegacyContent` remains until the legacy data is purged) and the `docs/rework/v2-rules/` fragments were deleted. Each file has a single v2 access helper:

- Firestore and Storage use `v2Access()`. It reuses the base files' `readBoard` / `editBoard`, so the C2 member-email model is inherited. The private board metadata must be live; a `boardShares` binding must match; with no share, only the owner has access.
- RTDB uses `access.read` / `access.edit`, verbatim copies of the current `boardAccess` / `projectAccess` mirror expressions.

| Target | Rule |
|---|---|
| `sceneHeads/{id}` get | Board readers. A missing head returns not-found instead of denied. |
| `sceneHeads/{id}` create | Editors only. `revision == 1`. Owner and project must be the board's real binding. Refused while legacy content exists (a `boardScenes` doc, or a non-empty embedded scene). |
| `sceneHeads/{id}` update | Editors only. CAS: `revision == resource.revision + 1`. `objectPath` must match `^boards/{id}/scenes/{revision}-{uuid}.json.gz$`. `ownerId` and `projectId` are immutable. `updatedAt == request.time` and `updatedBy == auth.uid`. Reason must be `edit`, `restore`, `import` or `named` (`migrate` is server-only). `label` only on `named` writes; `lastCheckpointAt` must stay null; exact key set. |
| `versions/*` | Read by board readers; writes denied. |
| Storage scene objects | Read by readers. Create once by editors: `application/gzip`, ≤ 32 MiB, name pattern; optional `uploaderUid` metadata must equal the caller. Never updated. The uploader may delete its own object within 10 minutes, unless it is the head's object. |
| Storage files | Read by readers. Create once by editors: `image/*`, ≤ 10 MiB, id pattern. Never updated or deleted by clients. `getMetadata` of a **missing** file answers "not found" (instead of denied) to board readers, and to any signed-in caller while the board has no head. |
| Binding before the first head | The uploader declares `ownerId` / `projectId` in custom metadata, and `v2Access` checks the declaration against the real board documents. |
| RTDB sessions | Readers may join. `uid == auth.uid`; only your own session can be changed or removed. Removing a **missing** record is allowed, so a client can arm `onDisconnect().remove()` before its first write (B49). Since `cbee537`: `joinedAt` must equal the server `now` on create or stay unchanged (finding #13), and an optional boolean `canEdit` is accepted as `true` only from writers. |
| RTDB presence | Only for a session you own. Typed fields, size limits, `https` avatar URLs only. Removing a missing record is allowed (same reason). |
| RTDB elements | Editors only. A write must win LWW against the stored record (higher version, or lower nonce on a tie). Integer version; `data` is a string ≤ 262,144 chars. Deletes allowed (the saver's version-checked cleanup). |

## Migration (`migrateBoardToV2({ boardId, projectId? })`)

1. Owners, editors and (since the parity work) any reader may migrate; the check reuses `authorizeScene` (read-only import). If `sceneHeads/{id}` already exists, the call returns it.
2. It reads the legacy content: the chunked `boardScenes` head revision, or for never-chunked boards the merged embedded scene from the board documents. (Phase 2 also refused while a legacy restore was in progress; Phase 3 removed that check with the legacy writers.)
3. It converts the content to a v2 object: persisted appState subset, file metadata only, numeric `version`/`versionNonce` on every element. It also copies image bytes.
4. It converts legacy history newer than 30 days, thinned to v2 granularity: every named version, the last state of each editing burst, and otherwise at most one state per 5 minutes. Newest first, capped at 50, with a 150-second budget. These become versions `1..K`; the head gets `K + 1`, so a board without history gets revision 1 as in the ADR.
5. One transaction creates the head and all version documents only if the head is still absent. A concurrent loser deletes its uploads and returns the winner's head.

| Migrated | Not migrated |
|---|---|
| Head scene (elements byte-equal to the legacy reader's output), persisted appState keys | Uncheckpointed legacy RTDB deltas: the calling client merges its local scene by LWW after migration |
| Image bytes referenced by the head or by migrated versions | The deletion ledger and other top-level legacy fields (listed in `droppedFields`) |
| Named versions (no expiry, label = legacy name) and thinned history | Legacy branches, receipts, notes history |
| | Revisions already swept by the legacy cleanup (counted in `versionsFailed`) |

Legacy documents are never written.

## Running the tests

```sh
node tests/v2-backend/run.mjs             # build + rules + phase A + phase B
node tests/v2-backend/run.mjs --skip-e2e  # phase A only
node --test tests/v2-backend/format-contract.test.mjs   # no emulators
```

- `run.mjs` builds `functions/src` with `tsc --outDir <temp>` and never touches `functions/lib`. It links `functions/node_modules` into the temp runtime with a junction and copies the **real repository rules** there (`rules-files.mjs`). It then runs `firebase emulators:exec` with `v2-backend.firebase.json`: project `demo-v2-backend`, ports 9500–9599, UI off.
- **Java and TMP.** It uses Android Studio's JBR if present (firebase-tools 15 needs Java 21+). On Windows it sets `TMP`/`TEMP` to a short runner-own directory, `.system_generated/tmp-v2-backend` (override with `OE_EMULATOR_TMP`): the Java emulators fail on long AF_UNIX paths, and the Storage emulator keeps blobs under TMP, so concurrent emulators must not share it. It does **not** set `JAVA_TOOL_OPTIONS` (that breaks the Storage rules runtime); `V2_JAVA_SOCKET_DIR` still opts into the old workaround. Override Java with `V2_JAVA_HOME`.
- **Phase A** runs `*.test.mjs` sequentially (they share emulator state): rules, checkpoint, cleanup, migration, format contract, integration (merged-rules changes, legacy fixtures), notes parity, security findings #11/#13, the operator scripts and the deleted-board purge. Client requests use REST with unsigned emulator ID tokens.
- **Phase B** starts the functions emulator with an entry that exports only the v2 functions. It runs `trigger.e2e.mjs`: the real trigger reacts to head writes, and the callable answers over HTTP.

## Integration

### What is wired

| Piece | Where |
|---|---|
| Functions | `functions/src/index.ts`: `export * from './v2/index.js'` after `initializeApp()`. `functions/lib` is rebuilt and committed (`lib/v2` matches `src/v2`). |
| Rules | v2 rules merged into `firestore.rules`, `storage.rules`, `database.rules.json` (one access helper per file, C2 model via `readBoard` / `editBoard`). (Phase 2: legacy rules intact apart from the gate below; Phase 3: legacy rules deleted.) |
| Operator script | `scripts/v2/migrate-all.mjs` wraps `migrateAllBoardsToV2`. |
| Client transport | `firebase-room-transport.ts` now arms `onDisconnect().remove()` before every session/presence write, with no write-then-arm fallback. |

### Rollout gate (Phase 2 only; deleted in Phase 3)

*Kept as a record. Phase 3 deleted the legacy writers, so nothing needs gating: `rollout-gate.ts`, the RTDB `boards/{id}/migratedToV2` flag, `markLegacyRoomMigrated` and the migration fence below are gone.*

Once `sceneHeads/{boardId}` exists, the board belongs to v2. Old bundles can no longer write the legacy store, so they cannot fork a migrated board. Callables refuse with `failed-precondition`, details `{ reason: 'board-migrated', boardId }`, and the message "Reload the app to continue".

| Legacy writer | Gate |
|---|---|
| `beginBoardSceneUpload`, `stageBoardSceneChunk`, `stageBoardScenePage` | pre-check |
| `commitBoardScene` | pre-check, plus a check inside the publishing transaction of `commitSceneCandidate` (untrusted actors) |
| `ensureBoardScene` | pre-check (an old client opening a migrated board gets the reload error instead of re-registering legacy content) |
| `createNamedBoardSceneVersion`, `repackBoardScene`, `prepareBoardSceneGenerationReset`, `fenceBoardSceneGenerationReset`, `publishBoardSceneGenerationReset` | pre-check |
| `restoreBoardVersion` | pre-check, plus a check in the transaction that takes the restore lock |
| `importBoardVersion` | pre-check |
| `compactAbandonedCollaborationRoom`, `compactAbandonedGenerationRoom` (triggers) | return early for migrated boards |
| Firestore rules: `scene` / `sceneId` on `boardShares` and `users/*/projects/*/boards/*`; client-created `boardScenes/*/uploads`, pages, chunks | `v2Migrated(boardId)` refuses them; renames (`boardName`, `name`) still work |
| Storage rules: `boards/{id}/snapshots/*` writes | refused when migrated |
| RTDB rules: `boards/$b/elements/$e`, `boards/$b/generations/$g/elements/$e` | refused when `boards/$b/migratedToV2 === true` |

Not gated, on purpose:

- **`updateBoardContent`** only renames (no scene write). For history-enabled boards it is the only rename path, so a migrated board must keep it.
- **Reads** (`boardHistory`, read pins), `activateBoardSceneGenerationReset` (it only reopens admission), and the scheduled legacy cleanup and restore recovery.

**`boards/{id}/migratedToV2`** is written only by the server, and the RTDB rules deny client writes. `migrateBoardToV2` sets it after the head exists and again on every later call for a migrated board, so a failed write heals on the next call. The batch script re-asserts it for `already-v2` boards. Legacy RTDB transactions on `boards/{id}` spread the current value, so they keep the flag.

**Atomic switch (migration fence).** Legacy writers read `sceneHeads/{id}` inside their own transactions. The migration then re-reads the legacy head (`headRevisionId`, `generation`, `restoreOperationId`) and digests of the embedded scenes inside the transaction that creates the v2 head. If a legacy write landed while the migration was converting, the fence differs. The migration then deletes its uploads and starts over (3 attempts, then `aborted` with `reason: 'legacy-changed'`). Either the legacy write is in the migrated content, or it is refused.

### Operator script

```sh
pnpm --filter @agentic-whiteboard/functions build
gcloud auth application-default login
node scripts/v2/migrate-all.mjs --project <id>                       # dry run: lists would-migrate / already-v2
node scripts/v2/migrate-all.mjs --project <id> --apply --report r.json
node scripts/v2/migrate-all.mjs --project <id> --apply --start-after <nextCursor> --limit 500
```

- `--project` is required, and there is no default.
- `open-excalidraw-b2ab4` is refused unless `--i-understand-production` is also given.
- Without `--apply`, nothing is written.
- `--include-embedded` also walks private board documents for boards that were never chunked.
- Exit code 1 means some boards failed. A re-run retries only those, because migrated boards are skipped.
- The script has been run only against the `demo-v2-backend` emulators (`migrate-all-script.test.mjs`).

### Deploy order (v2, Phase 2; superseded by [phase3-plan.md](phase3-plan.md#deploy-order-for-the-user-nothing-is-deployed-from-this-branch))

```mermaid
flowchart LR
  P[0 C2 rollout done] --> R[1 Rules] --> F[2 Functions] --> H[3 Hosting, flag off] --> M[4 Batch migration] --> O[5 Flag on]
```

0. **Prerequisite.** The C2 rollout in [security-fixes.md](security-fixes.md) must be finished (share-view backfill done), because the same rules files carry the C2 changes.
1. **Rules.** New paths (`sceneHeads`, `boards/*/scenes|files`, `rooms`) are unused, and every legacy gate depends on `sceneHeads` or `migratedToV2`, which do not exist yet. Old functions and clients behave exactly as before.
2. **Functions** (build, then deploy). Adds `checkpointSceneHead`, `cleanupV2Scenes` and `migrateBoardToV2`, and adds the gate to legacy writers. The gate is a no-op until a head exists. Firestore `sceneHeads` triggers need `FIRESTORE_FUNCTION_REGION`.
3. **Hosting with `VITE_BOARD_CORE` off.** The client keeps using v1.
4. **Batch migration**: dry run first, then `--apply`. From this point v1 clients get "reload" errors on migrated boards, so keep the gap between steps 4 and 5 short, ideally one maintenance window.
5. **Flag on** (hosting rebuild with `VITE_BOARD_CORE=v2`). Boards created or missed after step 4 are migrated lazily by `migrateBoardToV2` (client Request below), or by re-running the script with `--apply`.

### Integration test results (Phase 2, 2026-11-22, Windows, real merged rules)

| Suite | Result |
|---|---|
| `node tests/v2-backend/run.mjs` (phase A + phase B trigger e2e) | 38/38 + phase B passed |
| `node tests/v2-client/run-emulator-tests.mjs` (now on the real rules, arm-first transport) | 8/8 |
| v2 client unit tests (merge, cloud store, session) | 33/33 |
| `node tests/security-fixes/run.mjs` | MCP 13/13, backend 15/15 |
| `scene-generation-transition`, `scene-backend`, `scene-rtdb-cleanup` (legacy scene backend on `integration.firebase.json`, ports 9800–9840, `demo-regression`) | 6/6, 19 checks, 3 checks |
| `scene-rtdb-maintenance-fence` | not run: it hardcodes the regression auth port 49099, which the CI agent was using |

Rollback before step 4 is a plain redeploy. After step 4, migrated boards can be edited only by v2 clients. Rolling back to v1 would need the `sceneHeads` documents and the `migratedToV2` flags deleted, and edits made in v2 would be lost to v1.

## Deviations from ADR 008

| ADR | Implemented | Why |
|---|---|---|
| Head field `lastCheckpointAt` | The trigger derives "last checkpoint" from the newest version's `createdAt`. The field is allowed but must stay null. | Updating it would make the trigger write the head, which re-fires the trigger and competes with client CAS transactions. Deriving it is exact and costs one query. |
| "The previous checkpoint is older than 5 minutes" | Measured from the new write's server `updatedAt`, not the trigger's clock. | Deterministic under retries and delayed delivery. |
| Reason `named` keeps the previous object | Also: the named object itself is listed immediately (`versions/{newRevision}`), and a `named` object is never deleted when replaced. | Otherwise the label and the no-expiry rule would attach to the wrong content (the state before the named write). |
| (not in ADR) | The migrated head object is always kept when first replaced (`keptBecause: migrated`). | Legacy history versions are usually recent, so the 5-minute rule would otherwise delete the migration baseline on the first v2 save. |
| Migrated head `revision: 1` | `revision = K + 1` when K legacy versions are migrated (1 without history). | Version ids are revisions and must sort below the head. |
| Images: "the version object lists the file ids" | Also stored as `fileIds` on version documents, read from the object by the trigger. | The daily sweep must not download every retained object. Versions without `fileIds` fall back to reading the object, failing closed. |
| Client deletes its failed upload | Allowed only for the uploader (custom metadata `uploaderUid`), within 10 minutes, and never the head's object. | Prevents an editor from deleting retained history objects. |
| Room cleanup "daily job removes rooms with no sessions" | Removes only records the head already contains, plus stale presence. Rooms with unpersisted records are left. | The ADR has no server-side persister; deleting newer records would lose edits. |

## Open questions

1. ~~Head creation by editors.~~ Resolved: the client passes the board's `boardOwnerId` / `projectId` (`HeadWrite.ownerId`), and new heads come from `migrateBoardToV2` anyway.
2. ~~Upload metadata.~~ Resolved: uploads carry `uploaderUid`, `ownerId` and `projectId` custom metadata.
3. **Private boards and RTDB.** Boards without a `boardShares` doc have no `boardAccess` mirror, so they cannot use rooms (same as today). Is that acceptable for solo boards (lazy collaboration only)?
4. ~~Legacy writers after migration.~~ Resolved by the rollout gate in Phase 2, then by deleting the legacy writers in Phase 3.
5. **Images uploaded and then offline for more than 1 day** (mitigated: the client re-checks files the head does not reference and re-uploads them from local bytes when its last confirmation is older than half the grace period). If a client uploads a file, goes offline and saves the scene more than a day later, the sweep may already have removed the file. The client should re-upload missing files on save, since it has the bytes locally.
6. **Indexes.** Queries use single-field indexes only: `versions` by `revision`, `expiresAt` and `objectPath`. No composite index is needed (the v1 `boardScenes` indexes were dropped in Phase 3).
7. ~~Deleted heads.~~ Resolved: only the purge of deleted boards deletes heads, and it deletes the board's objects itself (`boards/{id}/`, resumable), so nothing is left for the sweep.
8. ~~New boards while legacy code runs.~~ Resolved: `createProjectBoard` no longer creates `boardScenes`, and the client calls `migrateBoardToV2` (`ensureV2Head`) whenever `sceneHeads/{id}` is missing.
9. **onDisconnect arming residual.** Allowing removal of a missing record lets a reader arm removal of a session id that does not exist yet. If a victim later writes under that exact id, the arming client's disconnect removes the victim's record. Session ids are random per instance, so this needs a guessed or reused id, and the effect is only that a session or presence entry disappears until the victim's next write.

## Phase 3 server (v1 backend deleted)

The v1 scene, history, collaboration-fence and maintenance backend is gone from `functions/src`, together with its rules. What is left is the v2 core, project access, speaker notes and the migration path.

| Kept | Notes |
|---|---|
| Exports | `checkpointSceneHead`, `cleanupV2Scenes`, `migrateBoardToV2`, `renameBoardV2`, `slideNotes`, (since `cbee537`) `revokeBoardTokensOnAccessChange`, `revokeProjectTokensOnAccessChange`, `mirrorBoardAccessToRtdb`, and the project-access functions (`manageProject`, `manageBoardAccess`, `listSharedProjects`, `createProjectBoard`, `mirrorProjectAccess`, `publishProjectBoard`, `syncBoardShareView`, `syncProjectShareView`) |
| Migration | `v2/migrate.ts`, `v2/migrate-all-admin.ts`, `v2/legacy-reader.ts`, `v2/migrate-files.ts`, plus `v2/legacy-scene-read.ts` (chunked revisions) and `v2/legacy-notes.ts` (note snapshots). Admin SDK reads only; delete them once every environment has run `scripts/v2/migrate-all.mjs --apply` and the legacy data is purged |
| Rules | `v2NoLegacyContent` in `firestore.rules`, until the legacy data is purged |

- **Speaker notes are v2-only.** `slideNotes/{id}/notes/*` are authoritative; writes are revision-checked with receipts under `slideNotes/{id}/receipts` (TTL on `expiresAt` in `firestore.indexes.json`). Migration copies the legacy snapshot into the documents (`flattenLegacyNotes`) and copies each migrated version's snapshot text into `slideNotes/{id}/versions/{rev}/pages/*`, so the legacy purge loses nothing.
- **No rollout gate and no migration fence.** Nothing can write legacy content any more (no legacy callables; rules refuse `scene`/`sceneId`), so `markLegacyRoomMigrated`, the RTDB `migratedToV2` flag, the legacy-change fence and the "legacy restore in progress" refusal are gone.
- **Rules.** `boardShares` is written by functions only (editors rename through `renameBoardV2`); private board metadata never carries `scene`/`sceneId`; the `boardScenes/**`, lobby, history, snapshot and legacy asset rules are gone; `database.rules.json` keeps only `boardAccess`, `projectAccess` and `rooms`.
- **Params removed:** `RTDB_FUNCTION_REGION`, `SCENE_TOMBSTONE_COMPACTION_ENABLED`, `SCENE_COMPACTION_TEST_HOLD_MS`.
- **Tests.** Legacy content is seeded with raw Admin writes (`tests/v2-wire/legacy-fixture.mjs`: embedded scenes, chunked revisions with history, named versions and note snapshots).

## Download-token revocation (`cbee537`)

Security finding #11 ([security-fixes.md](security-fixes.md#11-storage-token-urls-outlive-revocation)): Storage token URLs bypass the rules, and any reader can obtain one, so a removed reader could keep downloading a board's images and scene objects.

| Function | Trigger | Effect |
|---|---|---|
| `revokeBoardTokensOnAccessChange` | `onDocumentWritten boardShares/{boardId}` | If `readAccessNarrowed(before, after)`, strips every download token of every object under `boards/{boardId}/` (`revokeBoardDownloadTokens`) |
| `revokeProjectTokensOnAccessChange` | `onDocumentWritten projectShares/{projectId}` | Same for every board whose `boardShares` names the project (`revokeProjectDownloadTokens`) |

- Both run in `FIRESTORE_FUNCTION_REGION` with retry on and a 300 s timeout.
- `readAccessNarrowed` is true when the policy is deleted or soft-deleted, link sharing is turned off, an invitee is removed, project inheritance is turned off, or the owner or project changes. Role downgrades keep read access and revoke nothing.
- Production removes the `firebaseStorageDownloadTokens` metadata key; the Storage emulator ignores that, so under the emulator the function calls its `delete_token` endpoint.
- The client never uses token URLs; it reads with the rule-checked `getBytes`.

Tests: `tests/v2-backend/security-findings.test.mjs` (#11 and #13), `trigger.e2e.mjs` (phase B), `tests/security-e2e.mjs` findings 11 and 13.

**Deploy.** Deploy both functions with the final commit, and the RTDB rules for #13. Tokens issued before the deploy stay valid until the board's next access narrowing; run a one-off revocation over existing boards (for example `revokeBoardDownloadTokens` for each `boardShares` document through the Admin SDK) after deploying. No operator script exists for that yet.

## Server code layout after the simplification pass (2026-11-28)

Behaviour is unchanged; the server code was split and simplified (track K): no function above SonarQube's cognitive-complexity limit of 15, no file above ~350 lines, the four SonarQube bugs (`sort()` without a compare function) fixed with an explicit code-unit compare (`compareCodeUnits` in `format.ts`, same order as before).

| Area | Modules |
|---|---|
| Sharing (was one 880-line `project-access.ts`) | `functions/src/sharing/`: `request.ts` (validation, `sanitizePolicy`), `policy.ts` (RTDB mirror, share views, two-phase `mutatePolicy`), `manage-project.ts`, `manage-board.ts` (`manageBoardAccess`, `createProjectBoard`), `list-shared.ts`, `publish-board.ts` (`publishBoardPolicy`), `triggers.ts`. `project-access.ts` re-exports the same public names as before |
| Purge | `purge-decision.ts` (pure), `purge-board.ts` (one board / one project), `purge-deleted.ts` (the run; re-exports the rest), `purge-scheduled.ts` (the switch) |
| Migration | `migrate.ts`, `migrate-legacy.ts`, `migrate-common.ts` (see the module table) |
| Helpers | `v2/iterate.ts`, `storage-io.ts` `unlessStatus`, `versions.ts` `readData`, `access-role.ts` `verifiedEmailOf` and `blocksAccess` |

- `backfill-board-access.js` now only backfills the share views and requires `--views-only` (the owner chose views-only for production; the legacy full mode was removed).
- Removed as dead: `projectClaimOwner` (`project-claims.ts`), `dropExpiredTombstones` (`format.ts`, server copy only), the unused `ignoreRevision` parameter of `versionReferencesObject`.
