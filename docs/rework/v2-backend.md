# v2 backend (ADR 008): checkpoints, cleanup, migration, rules

Backend half of the simple board core from [ADR 008](../decisions/008-simple-board-core.md). Nothing here is deployed or wired into `functions/src/index.ts` yet; everything is verified on local emulators.

## Modules (`functions/src/v2/`)

| File | Role |
|---|---|
| `format.ts` | The contract: paths, document types, scene object type, gzip encode/decode, constants. Pure (only `node:zlib` / `node:crypto`). Mirrored by `apps/whiteboard/src/features/board-core/format.ts`. |
| `params.ts` | Reuses the existing params `FIRESTORE_FUNCTION_REGION`, `SYNC_ACCESS_FUNCTION_REGION`, `ASSET_ENFORCE_APP_CHECK`. |
| `storage-io.ts` | Admin Storage helpers (download/decode, idempotent delete, create-only upload, list, copy). |
| `versions.ts` | Head/version refs, version document builder, newest-version and "is this object referenced" queries. |
| `checkpoint-trigger.ts` | `checkpointSceneHead`: Firestore `onDocumentWritten sceneHeads/{boardId}` (retry on). Core `processHeadWrite()` and pure `decideKeepPrevious()` are exported. |
| `cleanup-board.ts` | Per-board retention: expired versions, orphan scene objects, orphan image files (B30), abandoned room records. Fails closed. |
| `room-cleanup.ts` | Conditional RTDB removal with the B22 cold-cache pattern; abandoned-room cleanup. |
| `cleanup-scheduled.ts` | `cleanupV2Scenes`: daily schedule, cursor over `sceneHeads`, time and board budget, per-board error isolation. Core `runSceneCleanup()`. |
| `legacy-reader.ts` | Read-only legacy access. Reuses `loadSceneRevision` (board-scenes.ts) and `reconcileElementsAndDeletionLedger`. |
| `migrate-files.ts` | Copies legacy image bytes to `boards/{id}/files/{fileId}`, only from this board's own asset roots or embedded data URLs. |
| `migrate.ts` | `migrateBoardToV2` callable and the shared `migrateBoard()` core. |
| `migrate-all-admin.ts` | `migrateAllBoardsToV2()` for an operator script (not deployed). |
| `index.ts` | Exports `checkpointSceneHead`, `cleanupV2Scenes`, `migrateBoardToV2`. |

## Data model

| Location | Shape | Written by |
|---|---|---|
| Firestore `sceneHeads/{boardId}` | `{ formatVersion: 2, ownerId, projectId, revision, objectPath, sha256, sizeBytes, elementCount, updatedAt, updatedBy, reason, label?, lastCheckpointAt? (always null) }` | Clients (CAS, rules) and `migrateBoardToV2` |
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

## Rules (`docs/rework/v2-rules/`)

Fragments, not complete files. `tests/v2-backend/assemble-rules.mjs` adds them to the current repository rules in a temp directory. Each file has a single access helper:

- Firestore and Storage use `v2Access()`. It reuses the base files' `readBoard` / `editBoard`, so the C2 member-email model is inherited. The private board metadata must be live; a `boardShares` binding must match; with no share, only the owner has access.
- RTDB uses `access.read` / `access.edit`, verbatim copies of the current `boardAccess` / `projectAccess` mirror expressions.

| Target | Rule |
|---|---|
| `sceneHeads/{id}` get | Board readers. A missing head returns not-found instead of denied. |
| `sceneHeads/{id}` create | Editors only. `revision == 1`. Owner and project must be the board's real binding. Refused while legacy content exists (a `boardScenes` doc, or a non-empty embedded scene). |
| `sceneHeads/{id}` update | Editors only. CAS: `revision == resource.revision + 1`. `objectPath` must match `^boards/{id}/scenes/{revision}-{uuid}.json.gz$`. `ownerId` and `projectId` are immutable. `updatedAt == request.time` and `updatedBy == auth.uid`. Reason must be `edit`, `restore`, `import` or `named` (`migrate` is server-only). `label` only on `named` writes; `lastCheckpointAt` must stay null; exact key set. |
| `versions/*` | Read by board readers; writes denied. |
| Storage scene objects | Read by readers. Create once by editors: `application/gzip`, ≤ 32 MiB, name pattern; optional `uploaderUid` metadata must equal the caller. Never updated. The uploader may delete its own object within 10 minutes, unless it is the head's object. |
| Storage files | Read by readers. Create once by editors: `image/*`, ≤ 10 MiB, id pattern. Never updated or deleted by clients. |
| Binding before the first head | The uploader declares `ownerId` / `projectId` in custom metadata, and `v2Access` checks the declaration against the real board documents. |
| RTDB sessions | Readers may join. `uid == auth.uid`; only your own session can be changed or removed. |
| RTDB presence | Only for a session you own. Typed fields, size limits, `https` avatar URLs only. |
| RTDB elements | Editors only. A write must win LWW against the stored record (higher version, or lower nonce on a tie). Integer version; `data` is a string ≤ 262,144 chars. Deletes allowed (the saver's version-checked cleanup). |

## Migration (`migrateBoardToV2({ boardId, projectId? })`)

1. Only owners and editors may migrate; the check reuses `authorizeScene` (read-only import). If `sceneHeads/{id}` already exists, the call returns it.
2. It reads the legacy content: the chunked `boardScenes` head revision, or for never-chunked boards the merged embedded scene from the board documents. It refuses while a legacy restore is in progress.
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

- `run.mjs` builds `functions/src` with `tsc --outDir <temp>` and never touches `functions/lib`. It links `functions/node_modules` into the temp runtime with a junction and assembles the rules there. It then runs `firebase emulators:exec` with `v2-backend.firebase.json`: project `demo-v2-backend`, ports 9500–9599, UI off.
- **Java.** It uses Android Studio's JBR if present (firebase-tools 15 needs Java 21+). It sets `JAVA_TOOL_OPTIONS=-Djdk.net.unixdomain.tmpdir=<drive>:\v2j`. The directory must be short: the user temp directory is too long and fails with "Unable to establish loopback connection". Override with `V2_JAVA_HOME` / `V2_JAVA_SOCKET_DIR`.
- **Phase A** runs `*.test.mjs` sequentially (they share emulator state): rules, checkpoint, cleanup, migration, format contract. Client requests use REST with unsigned emulator ID tokens.
- **Phase B** starts the functions emulator with an entry that exports only the v2 functions. It runs `trigger.e2e.mjs`: the real trigger reacts to head writes, and the callable answers over HTTP.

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

1. **Head creation by editors.** `firebase-cloud-backend.ts` currently sets `ownerId: uid` on create, so an editor creating the first head of a shared board is rejected. Rules require the board owner's id (B20). The client should pass the board's `ownerId` / `projectId`.
2. **Upload metadata.** Before the first head exists, uploads must declare `ownerId` / `projectId` in custom metadata. `uploaderUid` is needed for the client's best-effort delete. `putObject` currently sends only `contentType`.
3. **Private boards and RTDB.** Boards without a `boardShares` doc have no `boardAccess` mirror, so they cannot use rooms (same as today). Is that acceptable for solo boards (lazy collaboration only)?
4. **Legacy writers after migration.** Old clients can keep writing `boardScenes` after a board migrates. A rollout gate (refuse legacy commits when `sceneHeads/{id}` exists) belongs in the legacy code or rules.
5. **Images uploaded and then offline for more than 1 day.** If a client uploads a file, goes offline and saves the scene more than a day later, the sweep may already have removed the file. The client should re-upload missing files on save, since it has the bytes locally.
6. **Indexes.** Queries use single-field indexes only: `versions` by `revision`, `expiresAt` and `objectPath`; `boardScenes/*/versions` by `serverCreatedAt` and `kind`. No composite index is needed.
7. **Deleted heads.** Objects of a board whose head document is deleted are never visited, because the sweep walks `sceneHeads`. Board deletion is soft today, so this does not happen yet.
