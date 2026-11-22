# Backend: Firebase Functions, chunked scenes, maintenance and assets

Scope: `functions/` (excluding the internals of board history, sharing/access and collaboration, which have their own documents), `storage.rules`, `firebase.json`, `.firebaserc`, every `*.firebase.json` emulator config, `storage-cors.*.json`, and the two scene-maintenance operator scripts. Code wins over docs; disagreements are listed in [section 9](#9-observed-risks).

All paths are repository-relative. Line numbers refer to the tree at commit `fcddd8b`.

---

## 1. Purpose, summary and deployment topology

The backend is a single Firebase Cloud Functions (2nd gen, Node 22, ESM) codebase that:

- Stores every cloud board as **immutable, size-bounded Firestore chunks** referenced by a paginated, digest-checked **revision manifest**, with a single mutable **head** document per board (`boardScenes/{boardId}`). All scene payload reads and writes go through fenced callables.
- Runs **maintenance** over those chunks: layout repack, tombstone compaction (from the RTDB abandoned-room checkpoint), orphan-chunk quarantine/collection (GC), and owner-triggered **generation reset** (restore of a named version as generation G+1).
- Serves **image bytes** only through an authorizing callable (`boardAsset`); Storage rules deny all direct access to image objects.
- Hosts the collaboration, sharing and history callables owned by other areas (catalogued below, documented elsewhere).

### Build and packaging

| Item | Value | Source |
| --- | --- | --- |
| Package | `@agentic-whiteboard/functions`, `"type": "module"`, `main: lib/index.js`, Node 22 | `functions/package.json` |
| Dependencies | `firebase-admin ^13`, `firebase-functions ^6`; dev `typescript ^5.8` | `functions/package.json` |
| Compiler | `tsc`, ES2022, `NodeNext`, `strict`, `rootDir: src`, `outDir: lib` | `functions/tsconfig.json` |
| Scripts | `build`, `check` (`--noEmit`), `backfill:access` (`node lib/backfill-board-access.js`) | `functions/package.json` |
| `functions/lib` | **Compiled output is committed to git** (24 `.js` files, one per `src/*.ts`). A fresh `tsc` build into a scratch directory was byte-identical to the committed `lib` apart from CRLF line endings, so `lib` is currently in sync with `src`. | `git ls-files functions/lib` |
| Who consumes `lib` | Firebase deploy (`firebase.json` has no `predeploy` build hook), the regression runner (copies `functions/lib` into a temp runtime, `tests/run-regression-tests.mjs:85`), and both operator scripts (`scripts/scene-maintenance-dry-run.mjs:9`, `scripts/scene-maintenance-dev-canary.mjs:20`). | |

### Projects and environments

| Alias (`.firebaserc`) | Project ID | RTDB functions | Firestore triggers | Callables ("sync access") | App Check on callables | Tombstone compaction |
| --- | --- | --- | --- | --- | --- | --- |
| `default`, `development` | `open-excalidraw-dev-2` | `us-central1` | `us-central1` | `us-central1` | `false` | `true` |
| `production` | `open-excalidraw-b2ab4` | `asia-southeast1` | `asia-south1` | `asia-southeast1` | `true` | `false` |
| emulator `demo-image-persistence` | n/a | `us-central1` | `us-central1` | `us-central1` | `false` | default `false` |
| emulator `demo-regression` | n/a | `us-central1` (written at runtime) | same | same | `false` | `true` only for tombstone E2E |

Sources: `functions/.env.open-excalidraw-dev-2`, `functions/.env.open-excalidraw-b2ab4`, `functions/.env.demo-image-persistence`, `tests/run-regression-tests.mjs:89-91`. `functions/.env.example` documents the four parameters.

Region and flag parameters (`firebase-functions/params`):

| Param | Used by | Default |
| --- | --- | --- |
| `RTDB_FUNCTION_REGION` | `compactAbandoned*Room`, `mintSceneConnectionEpoch` (`functions/src/index.ts:59`) | none (deploy fails if unset) |
| `FIRESTORE_FUNCTION_REGION` | `mirrorBoardAccessToRtdb` (`functions/src/index.ts:60`), project-access Firestore triggers | none |
| `SYNC_ACCESS_FUNCTION_REGION` | every callable, the scheduled history jobs and the canary (`functions/src/index.ts:61`, `functions/src/board-scenes.ts:38`, `functions/src/board-assets.ts:12`, `functions/src/scene-generation-reset.ts:12`) | none |
| `ASSET_ENFORCE_APP_CHECK` | `enforceAppCheck` on scene, reset, asset, history and notes callables | `true` |
| `SCENE_TOMBSTONE_COMPACTION_ENABLED` | abandoned-room checkpoints (`functions/src/index.ts:62`) | `false` |

Hosting: `firebase.json` serves `apps/whiteboard/dist` with an SPA rewrite (`** -> /index.html`) and `Cache-Control: no-cache, must-revalidate` on everything. Production URL `https://open-excalidraw-b2ab4.web.app/`.

Storage CORS (`storage-cors.*.json`) allows only `GET` for one hour of preflight caching. Production: the two `open-excalidraw-b2ab4` hosting origins. Development: the two dev hosting origins plus `localhost:5173`, `127.0.0.1:5173` and `127.0.0.1:15179`. Image bytes never use CORS (they come through the callable); the only browser-direct Storage object is the collaboration snapshot.

```mermaid
flowchart LR
  subgraph Browser["Browser (apps/whiteboard)"]
    SS[scene-service.ts]
    SA[scene-assets.ts]
    COL[collaboration]
  end
  subgraph SEA["asia-southeast1 (prod)"]
    CALL[Scene / reset / asset / history / sharing callables]
    RTDBF[compactAbandoned*Room<br/>mintSceneConnectionEpoch]
    SCHED[cleanupExpiredBoardHistory<br/>recoverBoardRestores]
    RTDB[(Realtime Database)]
  end
  subgraph SOUTH["asia-south1 (prod)"]
    FST[(Firestore)]
    FTRIG[mirrorBoardAccessToRtdb<br/>mirrorProjectAccess<br/>publishProjectBoard]
  end
  GCS[(Cloud Storage bucket)]
  SS -- callables --> CALL
  SA -- boardAsset --> CALL
  COL -- presence / deltas --> RTDB
  COL -- snapshots/latest.json --> GCS
  CALL --> FST
  CALL --> RTDB
  CALL --> GCS
  RTDB -- onValueDeleted presence --> RTDBF
  RTDBF --> FST
  FST -- onDocumentWritten --> FTRIG
  FTRIG --> RTDB
  SCHED --> FST
```

The Firestore location is implied (not recorded in code) by `FIRESTORE_FUNCTION_REGION=asia-south1`; callables run in `asia-southeast1`, so every scene transaction in production crosses regions (see risk R16).

---

## 2. Function catalogue

Every export of `functions/src/index.ts`. "Auth" is what the handler enforces itself; App Check is enforced in addition where the column says so. Region names refer to the params in section 1.

| Name | Trigger | Definition | Region param | Auth | What it does | Collections / paths touched |
| --- | --- | --- | --- | --- | --- | --- |
| `ensureBoardScene` | callable, 120 s, 512 MiB | `functions/src/board-scenes.ts:2052` | SYNC | signed in; read access to register, edit access to migrate history (`authorizeScene`) | Registers or migrates a board scene: legacy embedded-scene bootstrap into chunks, then `initializeBoardHistory`. Returns head summary. | `boardScenes/{id}` (+`maintenance/control`, `maintenanceJobs`, `chunks`, `revisions`, `chunkReferences`, `legacyArchive`), `boardShares`, `users/*/projects/*/boards/*`, `boardAssetLocations`, `system/boardHistoryRollout`, RTDB `boards/{id}` |
| `beginBoardSceneUpload` | callable | `functions/src/board-scenes.ts:1138` | SYNC | signed in + editor | Creates the immutable upload candidate (`uploads/{commitId}`) bound to expected head, generation, fence, epoch, counts and digest. Idempotent for an identical retry. | `boardScenes/{id}`, `maintenance/control`, `uploads` |
| `stageBoardSceneChunk` | callable | `functions/src/board-scenes.ts:1223` | SYNC | signed in + editor + upload owner | Verifies SHA-256 of the payload and creates `chunks/{commitId}_{slot6}`. Idempotent for identical bytes. | `chunks`, `uploads`, head, control |
| `stageBoardScenePage` | callable | `functions/src/board-scenes.ts:1292` | SYNC | signed in + editor + upload owner | Creates `uploads/{commitId}/pages/{page6}` with up to 100 references. | `uploads/*/pages` |
| `commitBoardScene` | callable, 120 s, 512 MiB, concurrency 4, maxInstances 10 | `functions/src/board-scenes.ts:2072` | SYNC | signed in + editor + upload owner | Validates the candidate under a lease and publishes the new head (`commitSceneCandidate`). | head, control, `uploads`, `chunks`, `revisions`, `chunkReferences`, `maintenanceJobs`, history `versions`/`branches` |
| `acquireBoardSceneReadPin` | callable | `functions/src/board-scenes.ts:1353` | SYNC | signed in + read access | Creates a 5-minute `board-load` pin on the head revision and returns page 0 plus up to 8 chunks inline. | `readerPins`, `revisions`, `chunks` |
| `readBoardScenePage` | callable | `functions/src/board-scenes.ts:1847` | SYNC | signed in + read + pin owner | Returns one manifest page and its first 8 chunks from the pinned revision. | `readerPins`, `revisions/*/pages`, `chunks` |
| `readBoardSceneChunks` | callable | `functions/src/board-scenes.ts:1930` | SYNC | signed in + read + pin owner | Returns 1-8 referenced chunks (at most 4 MiB). | same |
| `renewBoardSceneReadPin` | callable | `functions/src/board-scenes.ts:1953` | SYNC | signed in + read + pin owner | Extends `expiresAt` by 5 min, capped at `maxExpiresAt` (30 min). Allowed while admission is closed. | `readerPins` |
| `releaseBoardSceneReadPin` | callable | `functions/src/board-scenes.ts:2028` | SYNC | signed in + read + pin owner | Deletes the pin. | `readerPins` |
| `createNamedBoardSceneVersion` | callable | `functions/src/board-scenes.ts:1454` | SYNC | signed in + **owner** | Registers the current head revision as a named version root. | `versions` (named schema) |
| `listNamedBoardSceneVersions` | callable | `functions/src/board-scenes.ts:1627` | SYNC | signed in + read | Lists the newest 100 named versions (`orderBy createdAt`). | `versions` |
| `acquireNamedBoardSceneVersionReadPin` | callable | `functions/src/board-scenes.ts:1659` | SYNC | signed in + read | Creates a `history-preview` pin for a named version's revision. | `readerPins`, `versions`, `revisions` |
| `prepareBoardSceneGenerationReset` | callable | `functions/src/board-scenes.ts:1512` | SYNC | signed in + **owner** | Creates the `generation-reset` job (phase `prepared`) and a `pre_restore_{op}` recovery version. Idempotent per operation ID. | `maintenanceJobs`, `versions` |
| `repackBoardScene` | callable, 120 s | `functions/src/board-scenes.ts:2087` | SYNC | signed in + **owner** | Layout-only repack via `checkpointScene(..., { layoutRepack: true })`. No UI caller. | as commit |
| `fenceBoardSceneGenerationReset` | callable | `functions/src/scene-generation-reset.ts:32` | SYNC | signed in + **owner** | Closes Firestore and RTDB admission, defers if sessions/deltas exist, moves the RTDB room generation to G+1. | head, control, `maintenanceJobs`, RTDB `system/compactionLocks`, `system/sceneMaintenance`, `boards/{id}/generation`, `presence`, `activeSessions` |
| `publishBoardSceneGenerationReset` | callable, 540 s, 1 GiB | `functions/src/scene-generation-reset.ts:212` | SYNC | signed in + **owner** | Builds a clean (tombstone-free) snapshot of the target revision and publishes it as generation G+1. | `revisions`, `chunks`, head, control, job |
| `activateBoardSceneGenerationReset` | callable | `functions/src/scene-generation-reset.ts:383` | SYNC | signed in + **owner** | Removes old connection epochs, reopens Firestore then RTDB admission, completes the job. | head, control, job, RTDB `system/sceneConnectionEpochs`, `system/sceneMaintenance` |
| `boardAsset` | callable, 60 s, 512 MiB, concurrency 4, maxInstances 10 | `functions/src/board-assets.ts:60` | SYNC | **may be unauthenticated** for public-link reads; policy-checked per operation | `stat` / `upload` / `read` of image objects. | Storage `users/*/boards/*/assets/*`, `boards/*/assets/*`; `boardShares`, `projectShares`, `boardAssetLocations`, `users/*/projects`, `boardScenes/*/assetResources` |
| `compactAbandonedCollaborationRoom` | RTDB `onValueDeleted /presence/{boardId}/{sessionId}`, 120 s | `functions/src/index.ts:110` | RTDB | none (trusted trigger) | Legacy (non-history) rooms: after a 30 s grace, folds RTDB deltas into a checkpoint and prunes them. | RTDB `presence`, `boards/{id}/elements`; `boardScenes`, `boardShares` |
| `compactAbandonedGenerationRoom` | RTDB `onValueDeleted /presence/{boardId}/generations/{generation}/{sessionId}`, 120 s | `functions/src/index.ts:170` | RTDB | none (trusted trigger) | Same for generation-scoped history rooms; optional tombstone compaction. | RTDB `boards/{id}/generations/{g}/elements`; Firestore scene |
| `mirrorBoardAccessToRtdb` | Firestore `onDocumentWritten boardShares/{boardId}` | `functions/src/index.ts:262` | FIRESTORE | none (trigger) | Mirrors sharing policy into RTDB (`mirrorCurrentPolicy`). | `boardShares` -> RTDB `boardAccess` |
| `syncBoardAccessToRtdb` | callable | `functions/src/index.ts:274` | SYNC | signed in + **owner** of `boardShares` | Synchronous mirror after an owner saves policy. | same |
| `mintSceneConnectionEpoch` | callable | `functions/src/index.ts:293` | RTDB | signed in (checked in `scene-connection-epoch.ts`) | Mints the server collaboration epoch for a session. | RTDB `system/sceneConnectionEpochs` |
| `sceneMaintenanceCanary` | HTTPS `onRequest`, `invoker: 'private'`, 120 s | `functions/src/index.ts:309` | SYNC | IAM-only; returns 404 unless `GCLOUD_PROJECT === 'open-excalidraw-dev-2'`; board ID must match `scene_maintenance_canary_*` | Runs `quarantineSceneOrphanChunks` or `collectQuarantinedOrphanChunks` with the synthetic fast-track. Excluded from production by deploy allowlist. | maintenance collections |
| `mintSceneConnectionEpochForSession` | **not a trigger** (plain async function re-exported) | `functions/src/index.ts:46` | n/a | n/a | Re-export of a helper; Firebase discovery ignores it. | n/a |
| `boardHistory` | callable, 512 MiB | `functions/src/board-history.ts:175` | SYNC | signed in | History area (other doc). | history collections |
| `updateBoardContent` | callable | `functions/src/board-history.ts:348` | SYNC | signed in | History area. | |
| `restoreBoardVersion` | callable, 120 s, 512 MiB, concurrency 4 | `functions/src/board-history.ts:789` | SYNC | signed in | History area. | |
| `importBoardVersion` | callable, 120 s, 512 MiB | `functions/src/board-history.ts:806` | SYNC | signed in | History area. | |
| `cleanupExpiredBoardHistory` | **scheduled** `every 60 minutes`, 120 s | `functions/src/board-history-cleanup.ts:51` | SYNC | n/a | History area; **also deletes scene revisions and chunks** (see R1). | `versions`, `revisions`, `chunks`, `chunkReferences`, receipts |
| `recoverBoardRestores` | **scheduled** `every 1 minutes`, 120 s | `functions/src/board-history-cleanup.ts:89` | SYNC | n/a | History area. | `restoreOperations` |
| `manageProject` | callable | `functions/src/project-access.ts:158` | SYNC | signed in | Sharing area. | |
| `manageBoardAccess` | callable | `functions/src/project-access.ts:257` | SYNC | signed in | Sharing area. | |
| `listSharedProjects` | callable | `functions/src/project-access.ts:319` | SYNC | optional (`request.auth?.uid`) | Sharing area. | |
| `createProjectBoard` | callable | `functions/src/project-access.ts:495` | SYNC | signed in | Sharing area; calls `ensureScene`. | |
| `mirrorProjectAccess` | Firestore `onDocumentWritten projectShares/{projectId}` | `functions/src/project-access.ts:146` | FIRESTORE | n/a | Sharing area. | |
| `publishProjectBoard` | Firestore `onDocumentWritten users/{ownerId}/projects/{projectId}/boards/{boardId}` | `functions/src/project-access.ts:558` | FIRESTORE | n/a | Sharing area. | |
| `slideNotes` | callable | `functions/src/slide-notes.ts:14` | SYNC | signed in | Slides area. | |

Totals: 38 deployable triggers (30 callables, 1 HTTPS, 2 RTDB, 3 Firestore, 2 scheduled), plus one non-trigger re-export. Not exported (operator or test only): `quarantineSceneOrphanChunks`, `collectQuarantinedOrphanChunks`, `recoverSceneMaintenanceProposal`, `recoverAbandonedSceneChunkCollection`, `recoverAbandonedSceneWriterJob` (`functions/src/scene-maintenance-gc.ts`), and the pure `nextGenerationResetAction` / `assertGenerationResetAdvance` (`functions/src/scene-generation-transition.ts`, used only by `tests/scene-generation-transition.test.mjs`).

Shared callable conventions:

- IDs must match `^[A-Za-z0-9_-]{1,160}$` (`functions/src/board-scenes.ts:112`).
- Every scene callable except `ensureBoardScene`, `listNamedBoardSceneVersions` and `releaseBoardSceneReadPin` requires `sceneProtocolVersion === 2` and returns `failed-precondition` with `reason: 'client-upgrade-required'` otherwise (`functions/src/board-scenes.ts:129`).
- Busy maintenance returns `unavailable` with `{ reason: 'maintenance', retryAfterMs: 1000 }` (`functions/src/board-scenes.ts:54`).
- Head races return `aborted` with `{ currentHeadRevisionId, generation }`.
- Actor email is used only when `email_verified === true` and is lowercased (`functions/src/board-scenes.ts:118`).

---

## 3. Chunked scene storage

### 3.1 Data model

```mermaid
flowchart TD
  H["boardScenes/{boardId} (head)<br/>ownerId, projectId, headRevisionId, generation,<br/>sceneFormatVersion=1, maintenanceAdmission, maintenanceEpoch,<br/>restoreFence, restoreOperationId, historyProtocolVersion,<br/>chunkReferencesReady, lastLayoutRepackAt, currentVersionId..."]
  C["maintenance/control<br/>admission open|closed, epoch, jobId, token,<br/>leaseUntil, phase, lastSceneWriterAt, abandonedRoomOwner"]
  R["revisions/{revisionId}<br/>generation, pageCount, chunkCount, candidateDigest,<br/>parentRevisionId, reason, sceneProtocolVersion,<br/>assetResourceIds, createdAt (ISO string)"]
  RP["revisions/{id}/pages/{000000..000005}<br/>references: [{chunkId, digest}] (<=100)"]
  K["chunks/{chunkId}<br/>payload (JSON string), digest, uploadId, slot,<br/>uploaderUid, generation, kind='records'"]
  U["uploads/{commitId}<br/>uploaderUid, expectedHeadRevisionId, generation, expectedFence,<br/>maintenanceEpoch, pageCount, chunkCount, newChunkCount,<br/>candidateDigest, createdAt, expiresAt, leaseId, leaseUntil,<br/>status, receipt, maintenanceJobId..."]
  UP["uploads/{commitId}/pages/{page6}"]
  P["readerPins/{pinId}<br/>uid, ownerId, generation, revisionIds[1], purpose,<br/>expiresAt, maxExpiresAt"]
  V["versions/{versionId}<br/>TWO schemas: named (revisionId, kind='named')<br/>and history (sceneRevisionId, expiresAt)"]
  J["maintenanceJobs/{jobId}<br/>kind, status, epoch, token, leaseUntil,<br/>protectedRevisionIds, protectedChunkIds<br/>+ censusPages / quarantinePages / deletePages / collectionReceipts"]
  CR["chunkReferences/{chunkId}/revisions/{revisionId}"]
  LA["legacyArchive/{private|share} (30-day expiresAt)"]
  H --> C & R & K & U & P & V & J & CR & LA
  R --> RP
  U --> UP
  RP -. references .-> K
```

### 3.2 Limits

| Limit | Value | Source |
| --- | --- | --- |
| Encoded chunk document | 512 KiB including a 4 KiB envelope reserve; single record must fit in `512 KiB - 4 KiB - 2` | `functions/src/scene-codec.ts:7-8,124-133` |
| References per manifest page | 100 | `functions/src/scene-codec.ts:9` |
| Pages / chunks / total bytes per revision | 6 / 512 / 64 MiB | `functions/src/board-scenes.ts:40-42` (duplicated in `scene-generation-reset.ts:16`, `scene-maintenance-planner.ts:66-68`, client `scene-service.ts`) |
| Callable read batch | 8 chunks, 4 MiB | `functions/src/board-scenes.ts:50-51` |
| Reader pin | 5 min lease, 30 min max lifetime, 5 active pins per user per board | `functions/src/board-scenes.ts:45-47` |
| Commit validation lease | 120 s | `functions/src/board-scenes.ts:44` |
| Browser upload expiry | 23 h (rules allow 24 h) | `functions/src/board-scenes.ts:1169` |
| Trusted checkpoint upload expiry | 1 h | `functions/src/board-scenes.ts:1074` |
| Repack cooldown / threshold | 24 h; save at least 2 chunks and at least 25% | `functions/src/board-scenes.ts:43,931` |
| Deletion ledger | at most 100,000 entries | `functions/src/scene-codec.ts:238` |

### 3.3 Codec format (`functions/src/scene-codec.ts`)

- `SCENE_FORMAT_VERSION = 1` is the payload format; `SCENE_PROTOCOL_VERSION = 2` is the callable contract (v2 clients preserve deletion-ledger metadata) (`scene-codec.ts:2-6`).
- A scene is flattened into **records** `{ key, kind, value, order? }` (`scene-codec.ts:81-104`):
  - `$header` (`kind: header`, value `{ hasFiles }`), `$appState`.
  - `element:{id}` with `order` = array index (IDs must be unique and nonempty).
  - `file:{id}` sorted by ID.
  - `extra:{field}` for any other top-level scene field, including `deletionLedger` when nonempty.
- A chunk payload is `canonicalStringify(records[])`: JSON with sorted object keys, `undefined` dropped, non-finite numbers rejected (`scene-codec.ts:38-57`). Chunk digest = lowercase hex SHA-256 of the payload string (`scene-codec.ts:65`).
- `packScene(scene, previousChunks)` first refills each previous chunk with the same keys it held (membership retention), skipping records that no longer fit; remaining records are packed first-fit in scene order. An unchanged group keeps its old chunk ID; a changed group gets `chunkId = digest`, which callers rename to `{commitId}_{slot6}` (`scene-codec.ts:119-172`; client `apps/whiteboard/src/features/scenes/scene-service.ts:973-980`).
- `assembleScene` rejects duplicate chunk IDs, digest mismatches, duplicate record keys, missing header/appState, gaps in element order and files without `hasFiles` (`scene-codec.ts:174-234`).
- **Manifest digest** = SHA-256 of `canonicalStringify({ sceneFormatVersion: 1, generation, references })` (`scene-codec.ts:77`). Binding the generation means the same chunk list in G+1 has a different digest.

### 3.4 Deletion ledger and tombstones (`functions/src/scene-deletion-ledger.ts`)

- Element conflict rule everywhere: higher `version` wins; on equal version the **lower** `versionNonce` wins (`scene-deletion-ledger.ts:21`).
- A deleted element is first a **full tombstone** (`isDeleted: true`) plus a ledger record `{ id, version, versionNonce, firstObservedDeletedAt, compacted: false }`. Compaction drops the full element and keeps `compacted: true` metadata (`scene-deletion-ledger.ts:136-157`).
- `reconcileElementsAndDeletionLedger` merges two (elements, ledger) sides and keeps the earliest `firstObservedDeletedAt` for the same logical deletion (`scene-deletion-ledger.ts:31-108`).
- `observeSceneTombstones` stamps server time on newly seen tombstones (`scene-deletion-ledger.ts:114-133`). Only trusted checkpoints call it; a browser commit whose ledger differs from the base ledger is rejected (`functions/src/board-scenes.ts:605-609`), so the clock is server-owned.
- Compaction runs only from the abandoned-room worker when `SCENE_TOMBSTONE_COMPACTION_ENABLED` is true (`functions/src/index.ts:151,221`), inside the RTDB/Firestore admission fence.

### 3.5 Write path: browser commit protocol

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser scene-service
  participant F as Callables (board-scenes.ts)
  participant DB as Firestore
  B->>F: beginBoardSceneUpload(expectedHead R1, gen, fence, counts, candidateDigest)
  F->>DB: tx: read control+head+upload, authorize(editor), admission open, head==R1, create uploads/c1 {maintenanceEpoch, expiresAt=+23h}
  loop each new chunk slot
    B->>F: stageBoardSceneChunk(c1, slot, payload, digest)
    F->>DB: tx: upload writable & same epoch/fence/head, create chunks/c1_00000s
  end
  loop each manifest page
    B->>F: stageBoardScenePage(c1, page, references)
    F->>DB: tx: create uploads/c1/pages/00000p
  end
  B->>F: commitBoardScene(c1)
  F->>DB: T1: receipt? return it. Else check bounds/expiry/epoch, set leaseId/leaseUntil(+120s)
  F->>DB: read upload pages + all referenced chunks, verify digests, load base revision R1, new chunks must be c1-owned slots 0..n-1
  F->>DB: BulkWriter: chunkReferences/{chunk}/revisions/c1 for EVERY reference
  F->>DB: T2: create revisions/c1 + pages (idempotent on retry)
  F->>DB: T3: re-authorize, fence, lease, head still R1, chunks still exist, asset resources valid, publishContentVersion(head=c1), receipt on upload
  F->>DB: finally: clear lease if still ours
  F-->>B: receipt {revisionId: c1, generation, candidateDigest, committedAt, versionId...}
```

Key checks in `commitSceneCandidate` (`functions/src/board-scenes.ts:465-807`):

| Check | Line |
| --- | --- |
| Admission open, initial migration complete, editor authorization | 484-487 |
| History fence (`assertContentWritable`, `expectedFence`) | 492-498 |
| Candidate belongs to caller; stored receipt short-circuits | 500-502 |
| Generation, expected head and maintenance epoch match | 511-519 |
| Count/format bounds, expiry window at most 24 h, no foreign live lease | 520-542 |
| Page shape (exactly `references`, 1-100) and manifest digest | 555-572 |
| Chunk kind/generation/digest recomputed; budget; new chunks owned by this upload in slot order | 579-601 |
| Deletion ledger unchanged for client commits | 605-609 |
| Asset descriptors are storage paths under this board (no `dataURL`/URLs) | 610, 808-824 |
| Final: chunks still present with matching digest/generation | 745-758 |
| Only a trusted compaction holding the matching token may close admission | 766-768 |

### 3.6 Read path: pinned callable reads

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser
  participant F as Callables
  participant DB as Firestore
  B->>F: acquireBoardSceneReadPin(boardId)
  F->>DB: tx: authorize(read), admission open, fewer than 5 live pins for uid, create readerPins/p {revisionIds:[head], expiresAt +5m, maxExpiresAt +30m}
  F->>DB: load revision R, page 000000, first 8 chunks (digests rechecked, pin rechecked)
  F-->>B: {pinId, revisionId, generation, initialPage{revision, references, chunks}}
  loop remaining chunks of page 0, then pages 1..5
    B->>F: readBoardScenePage / readBoardSceneChunks(pinId, revisionId, pageId, chunkIds<=8)
    F-->>B: chunks (<=4 MiB)
  end
  B->>F: renewBoardSceneReadPin (periodically, works while gate closed)
  B->>F: releaseBoardSceneReadPin (finally)
```

`loadPinnedPageContext` re-authorizes before and after reading, verifies the pin's owner, purpose (`board-load` or `history-preview`), protocol version, single revision target, revision bounds and digest shape, and rechecks the pin after the page read (`functions/src/board-scenes.ts:1744-1844`). `readPinnedSceneChunks` rejects any chunk not referenced by that page and re-hashes every payload (`functions/src/board-scenes.ts:1876-1927`).

### 3.7 Worked example

Board `b1` has head `R1` (generation 1, fence 0, epoch 1) with three chunks:

| Slot | chunkId | Records |
| --- | --- | --- |
| 0 | `initial_9f..._000000` | `$header`, `$appState`, `element:e1` (order 0) ... `element:e40` |
| 1 | `initial_9f..._000001` | `element:e41` ... `element:e80` |
| 2 | `initial_9f..._000002` | `element:e81` ... `element:e95`, `file:img1` |

**Write.** The user moves `e50` (version 7 -> 8).

1. The client merges its scene over the base and calls `packScene(scene, baseChunks)`. Chunks 0 and 2 reproduce byte-identical payloads, so they keep their IDs. Chunk 1's payload changes; its new ID is its digest `d41a...`. The client renames it to `c1_000000` (`commitId = c1`, first fresh slot).
2. References: `[initial_000000, c1_000000, initial_000002]`, one page. `candidateDigest = sha256(canonical({sceneFormatVersion:1, generation:1, references}))`.
3. `beginBoardSceneUpload{ expectedHeadRevisionId: R1, generation: 1, expectedFence: 0, pageCount: 1, chunkCount: 3, newChunkCount: 1 }` creates `uploads/c1` with `maintenanceEpoch: 1`.
4. `stageBoardSceneChunk{ slot: 0 }` creates `chunks/c1_000000`. `stageBoardScenePage{ pageIndex: 0 }` creates `uploads/c1/pages/000000`.
5. `commitBoardScene{ c1 }`: chunks 0 and 2 are in the base map with matching digests (reused). `c1_000000` is not, so it must have `uploadId: c1`, `slot: 0`, the caller as uploader, and `newChunkCount` must equal 1. Three `chunkReferences/*/revisions/c1` docs are written, then `revisions/c1` and its page, then the head flips to `headRevisionId: c1`.
6. A retry of `commitBoardScene{ c1 }` after a lost response returns the stored `uploads/c1.receipt`.

Firestore cost of this one-element save: 4 callables, about 7 transactions, reads of every referenced chunk twice (candidate and base), and writes of 1 chunk + 1 upload + 2 pages + 1 revision + 3 `chunkReferences` + head + history version. The `chunkReferences` count grows with board size, not with change size (R7).

**Read.** A viewer opens `b1`. `acquireBoardSceneReadPin` creates `readerPins/p1 { revisionIds: [c1], expiresAt: +5m }` and returns page `000000` with all three chunks inline (3 <= 8). The client calls `assembleScene` with the three payloads, sorts elements by `order`, then releases `p1`. A 20-chunk board needs 2 more `readBoardSceneChunks` calls (8 + 8 + 4).

### 3.8 Bootstrap of legacy boards (`ensureScene`)

`functions/src/board-scenes.ts:215-463`:

1. Rollout gate `system/boardHistoryRollout.migrationEnabled === false` blocks new migrations (`:226-231`).
2. Reserve the head binding `{ ownerId, projectId, headRevisionId: null, generation: 1 }` in a transaction before any payload write, so a board-ID collision cannot leak another owner's chunks (`:273-293`).
3. Merge the private (`users/.../boards/{id}.scene`) and shared (`boardShares/{id}.scene`) embedded scenes, pack, and create a `bootstrap` maintenance job declaring the output chunk IDs (`:294-342`).
4. BulkWriter-create chunks (`initial_{uuid}_{slot6}`), pages and revision (`:359-384`).
5. Publish only if the legacy sources' `updateTime` is unchanged; otherwise retry up to 4 times (`:385-462`). Embedded scenes stay as read-only recovery data, later archived into `legacyArchive` with a 30-day expiry by `initializeBoardHistory` (`:2234-2249`).
6. `initializeBoardHistory` (`:2096-2271`) fences the RTDB room, checkpoints legacy deltas, moves them under `generations/{G}` and sets `historyProtocolVersion: 1`, `chunkReferencesReady: true`. Owned by the history area; noted here because it writes chunk data.

### 3.9 Trusted checkpoint, repack and tombstone compaction (`checkpointScene`)

`functions/src/board-scenes.ts:826-1126`:

1. Transaction: authorize (trusted actor bypasses roles but requires a live published share, `functions/src/scene-access.ts:42-46`), admission open, head unchanged, repack cooldown, per-user pin quota (skipped for maintenance), then create a `checkpoint-base` reader pin.
2. Load the base, apply the updater (RTDB delta merge), observe tombstones, optionally compact them.
3. No-op if canonical JSON is unchanged (not for repack). Repack packs from scratch and reuses byte-identical chunks; it aborts below the savings threshold.
4. Transaction: transfer protection from the pin to a `maintenanceJobs/checkpoint_{commitId}` job (protects base revision + new chunk IDs) and create the upload; delete the pin.
5. BulkWriter the new chunks and upload pages, then call `commitSceneCandidate`. On failure, cancel the job only if the epoch is unchanged; otherwise leave it for recovery.

The compaction worker passes `closeAdmissionOwner = lockToken`; the final publication then closes Firestore admission (`epoch + 1`, `abandonedRoomOwner`) atomically with the head change (`functions/src/board-scenes.ts:791-797`). Reopening is done by `runWithAbandonedRoomFence` (collaboration area).

### 3.10 Generation reset (restore a named version as G+1)

```mermaid
stateDiagram-v2
  [*] --> prepared: prepareBoardSceneGenerationReset<br/>(job + pre_restore version, lease 30d)
  prepared --> closing_admission: fence: lock RTDB, close Firestore control (epoch+1)
  closing_admission --> prepared: deferred (sessions / deltas / room mismatch)<br/>reopen both gates, epoch+1
  closing_admission --> fenced: RTDB gate closed, admissionEpoch+1,<br/>boards/{id}/generation = G+1
  fenced --> fenced: publish: stage restore_* chunks + pages (BulkWriter set)
  fenced --> published: tx: create revision restore_{sha(op)[0:48]},<br/>head = {revision, generation G+1}
  published --> activated: activate: tx phase=activated
  activated --> complete: remove sceneConnectionEpochs, reopen Firestore,<br/>reopen RTDB gate, job status=complete
  complete --> [*]
```

- All three phases run under the RTDB lock `system/compactionLocks/{boardId}` (180 s) (`functions/src/scene-generation-reset.ts:70-81,246-251,417-422`).
- `fence` refuses if any other `maintenanceJobs` doc has `status == 'running'` (`:102-103`).
- Failures after the Firestore claim leave admission closed; the next `fence` call may take over only after the 150 s lease expires (`:94-99,203-207`).
- `publish` keeps only live elements and an empty deletion ledger (`:306-310`); chunk IDs are `restore_{hash}_{slot}` (unpadded, `:311`).
- Activation opens Firestore before RTDB so no collaboration token can be minted for a half-open board (`:469-494`).
- `scene-generation-transition.ts` encodes the same legal phase transitions as pure functions but is not used by the callables (only by `tests/scene-generation-transition.test.mjs`).

### 3.11 Abandoned-room checkpoint (`functions/src/index.ts`)

```mermaid
flowchart TD
  A[presence child deleted] --> B{"legacy trigger on a history board?"}
  B -- yes --> X[return]
  B -- no / generation path --> C{presence still exists?}
  C -- yes --> X
  C -- no --> D[sleep 30 s in-function]
  D --> E{presence exists now?}
  E -- yes --> X
  E -- no --> F[runWithAbandonedRoomFence lock]
  F --> G[read deltas, share, head, room generation]
  G --> H{generation and restore state match?}
  H -- no --> X
  H -- yes --> I[checkpointScene with mergeDeltas, up to 4 attempts on aborted]
  I --> J[recheck head/room/presence]
  J --> K[pruneCheckpointedRecords: per-key RTDB CAS delete if unchanged]
```

`pruneCheckpointedRecords` (`functions/src/scene-compaction-cleanup.ts:5-21`) deletes a record only if its canonical JSON still equals the captured value and stops as soon as presence reappears, so a newer same-ID delta survives.

---

## 4. Scene maintenance and GC

### 4.1 Admission control

One board-scoped gate, `boardScenes/{id}/maintenance/control { admission, epoch, jobId, token, leaseUntil, phase }`, mirrored on the head as `maintenanceAdmission` / `maintenanceEpoch` so rules and listeners avoid a second read (`functions/src/board-scenes.ts:52-96`). A missing control doc means `{ open, epoch 1 }`.

- Every writer transaction reads control and fails with `unavailable/maintenance` when closed.
- Uploads record `maintenanceEpoch`; any epoch change invalidates staged uploads even after reopening (`functions/src/board-scenes.ts:514,1257,1333`).
- Pin renewal and release work while closed; pin acquisition does not.
- RTDB has a parallel gate at `system/sceneMaintenance/{boardId} { admissionClosed, admissionOwner, admissionEpoch, resetOperationId }` used by resets and abandoned-room fencing.

### 4.2 Planner (`functions/src/scene-maintenance-planner.ts`)

Pure function `planSceneMaintenance(input, now)` (`:115-451`). It never mutates anything.

```mermaid
flowchart LR
  subgraph Roots
    HR[current head revision]
    ALL[every committed revision]
    VR[versions.revisionId]
    PR[live readerPins]
    JR[active maintenanceJobs:<br/>protectedRevisionIds + protectedChunkIds]
  end
  Roots --> M[mark chunk IDs via revision pages]
  M --> REACH[reachable set]
  CH[all chunks] --> D{referenced?}
  D -- yes --> KEEP[preserved]
  D -- no --> PROV{owned by a valid upload slot?}
  PROV -- no --> BLOCK[unknown-chunk-provenance: blocks ALL collection]
  PROV -- yes --> UP{upload committed / unexpired / leased / within 48h age screen?}
  UP -- yes --> KEEP
  UP -- no --> CAND[candidate orphan]
```

- Blocking diagnostics (any one sets `safeToCollect: false` and empties the candidate list): incomplete census, unverified ownership, malformed or missing head/revision/page/reference, version or pin or job pointing at an unknown revision, missing referenced chunk, digest/generation mismatch, unprovable chunk provenance, duplicate upload slot, malformed upload, unknown upload base revision.
- Advisory diagnostics: expired pins, expired job leases, committed-upload chunks, pending age screen.
- **Every committed revision is a root** in the initial policy, so only never-committed upload chunks are collectable. Uploads, revisions, pages and pins are never deleted by GC.
- Asset policy is fixed at `preserve-all`.

### 4.3 Collector (`functions/src/scene-maintenance-gc.ts`)

Two-step, both internal (not exported to clients):

1. **`quarantineSceneOrphanChunks(boardId)`** (`:183-320`): transactionally closes admission (`epoch + 1`) only if no job has `status == 'running'`, heartbeats every 60 s (5 min lease), verifies ownership, reads a full census (paged 200, max 10,000 docs / 128 MiB), runs the planner, writes `censusPages` and `quarantinePages` (`deleteNotBefore = quarantinedAt + 48h`), then reopens admission and marks the job `complete / proposal-only`. Deletes nothing.
2. **`collectQuarantinedOrphanChunks(boardId, sourceJobId)`** (`:348-701`): closes admission again with a new epoch, validates every quarantine page and prior `collectionReceipts`, takes a **fresh** census, reruns the planner, requires each approved entry to still be a matching candidate past `deleteNotBefore` (or the canary fast-track), writes `deletePages`, then deletes in transactional batches of at most 48 chunks / 6 MiB, creating a `collectionReceipts/{chunkId}` per deletion so retries are idempotent. Reopens admission at the end.

Recovery (explicit, operator only): `recoverSceneMaintenanceProposal` (`:323`), `recoverAbandonedSceneChunkCollection` (`:704`), `recoverAbandonedSceneWriterJob` (`:730`, only for `bootstrap` and `checkpoint` job kinds). Lease expiry never reopens a gate by itself.

```mermaid
sequenceDiagram
  participant W as GC worker
  participant C as control
  participant DB as board subtree
  W->>C: tx close (epoch e+1, token t, lease 5m)
  W->>DB: census (paged), planner
  W->>DB: censusPages, quarantinePages (deleteNotBefore = now+48h)
  W->>C: tx reopen (epoch stays e+1), job complete
  Note over W: >= 48 h later
  W->>C: tx close (epoch e+2, token t2)
  W->>DB: verify quarantine pages + receipts, fresh census, planner
  W->>DB: deletePages
  loop batches <= 48 chunks
    W->>DB: tx: fence check, re-verify chunk+upload, create receipt, delete chunk
  end
  W->>C: tx reopen, job complete
```

### 4.4 Operator scripts

| Script | Writes? | How to run | Notes |
| --- | --- | --- | --- |
| `scripts/scene-maintenance-dry-run.mjs` | Firebase: none. Optional local JSON report (`wx`, mode 600). | `pnpm --filter @agentic-whiteboard/functions build` then `node scripts/scene-maintenance-dry-run.mjs --project <id> --board <boardId> [--output new.json]` with Application Default Credentials. | Re-implements the census, calls the compiled planner, prints counts, stored/reachable bytes, writer protocol versions and the plan. Exit 1 when `safeToCollect` is false, 2 for usage/build errors. Never prints Firebase errors. Its ownership check differs slightly from the collector's (requires `privateBoard.id` / `shareData.boardId` fields, `scene-maintenance-dry-run.mjs:141-154`). |
| `scripts/scene-maintenance-dev-canary.mjs` | Yes, **dev project only** (`open-excalidraw-dev-2` hard-coded, refuses others, `:11,233-234`). | `node scripts/scene-maintenance-dev-canary.mjs --prepare`, then `--collect --board <scene_maintenance_canary_...> --job <gc_...>`. Needs ADC plus `gcloud auth print-identity-token` for the private function. | `--prepare` builds a synthetic board (one live chunk, one 90-hour-expired orphan), runs the dry-run, compares it to an independent oracle, calls `sceneMaintenanceCanary` `quarantine`, and writes an audit file to `docs/handoffs/scene-maintenance-dev-canary-{board}.json`. `--collect` calls `collect` (fast-track allowed because the head has `sceneMaintenanceCanary: true`), then verifies the orphan is gone, the live chunk remains, a receipt exists and admission reopened. URL is hard-coded to `us-central1`. |

Package scripts: `test:scene-maintenance:planner`, `test:scene-maintenance:dry-run`, `test:scene-maintenance:gc` (planner, GC, reachability oracle and chaos tests on the `regression.firebase.json` Firestore emulator).

---

## 5. Assets and images

### 5.1 Storage layout

| Path | Written by | Read by |
| --- | --- | --- |
| `users/{ownerId}/boards/{boardId}/assets/{fileId}` | `boardAsset` upload (owner only) | `boardAsset` read (owner, or anyone the board policy allows) |
| `boards/{boardId}/assets/{fileId}` | `boardAsset` upload (editors) | `boardAsset` read |
| `boards/{boardId}/snapshots/latest.json` | Browser direct (collaboration, `apps/whiteboard/src/features/collaboration/collaboration-service.ts:626`) | Browser direct |

Objects are immutable: uploads use `ifGenerationMatch: 0`; a 412 race is treated as success (`functions/src/board-assets.ts:176-186`). Metadata is `contentType` plus `cacheControl: private, no-store`. Admin uploads mint no Firebase download token.

### 5.2 `boardAsset` flow (`functions/src/board-assets.ts:60-200`)

```mermaid
flowchart TD
  R["request: storagePath, operation stat/upload/read, projectId?"] --> P{"path matches private or shared regex, IDs valid?"}
  P -- no --> E1["invalid-argument"]
  P -- yes --> POL["load boardShares + projectShares, canAccessAsset with write = upload"]
  POL --> PRIV{"private path?"}
  PRIV -- yes --> PO{"share exists: same owner and allowed?<br/>uploader must be owner,<br/>reader must be owner or allowed"}
  PRIV -- no --> SH{"sharedAllowed?"}
  PO --> LOC["locateBoard: boardAssetLocations binding,<br/>legacy scan of owner's projects, parent tombstones"]
  SH --> LOC
  LOC --> HV{"head.historyProtocolVersion == 1?"}
  HV -- "yes, upload" --> F1["assertContentWritable + generation/fence match"]
  HV -- "yes, read" --> F2["contextId: authorizeHistoryAsset<br/>else: file must be in CURRENT scene, loads full revision"]
  HV -- no --> GCS
  F1 --> GCS
  F2 --> GCS
  GCS["getMetadata"] --> OP{"operation"}
  OP -- stat --> S["exists"]
  OP -- upload --> U["reserve if history, parse data URL, size under 10 MiB,<br/>save with ifGenerationMatch 0, complete reservation"]
  OP -- read --> RD["size under 10 MiB and image/*: download, return data URL"]
```

- Access tokens: none. Clients receive base64 `data:` URLs from the callable; no download URL, no signed URL (ADR 003).
- Policy: `canAccessAsset` maps the board role (`boardRole` from `access-role.ts`) with optional project inheritance; write requires owner or editor; invited emails count only if verified and are lowercased (`functions/src/asset-policy.ts:10-22`).
- Soft delete: a parent with `active: false` or `deletedAt` denies further reads and writes (`isAssetParentActive`, `functions/src/asset-policy.ts:5-7`; `board-assets.ts:42-44`). Bytes are never deleted by this module. History asset resources in state `deleting` return `unavailable` (`board-assets.ts:121-122`), managed by the history cleanup.
- `boardAssetLocations/{boardId}` binds a board ID to `{ ownerId, projectId }` once, transactionally (`board-assets.ts:45-53`); `ensureScene` refuses to bootstrap when it disagrees (`functions/src/board-scenes.ts:268-270`).
- `validateAssets` keeps scene file descriptors to `storagePath`s under this board's two roots and rejects embedded bytes or URLs (`functions/src/board-scenes.ts:808-824`).

### 5.3 `storage.rules` line by line

| Lines | Meaning |
| --- | --- |
| 1-3 | Rules v2 for every bucket's objects. |
| 4 | `board(id)`: cross-service read of `boardShares/{id}`. |
| 5-6 | `invited(data)`: signed in, verified email, token email in `invitedEmails` (case-sensitive match). |
| 7 | `live(data)`: no `deletedAt`, and either not `pending` or the caller is the owner. |
| 8 | `owner(data)`: `ownerId == auth.uid`. |
| 9 | `readPolicy`: live and (owner, any `anyone_with_link` policy regardless of role, or invited). |
| 10-11 | `editPolicy`: live and (owner, `anyone_with_link` + `generalRole == 'editor'`, or invited with `collaborators[email].role == 'editor'`). A missing collaborator entry errors, which denies. |
| 12 | `parentExists`: board has a nonempty `projectId` and `projectShares/{projectId}` exists. |
| 13 | `project(data)`: reads that project policy. |
| 14-15 | `readBoard`: board live, project live if present, and board read policy or (inheritance on, default true, and project read policy). |
| 16-17 | `editBoard`: same with edit policies. |
| 18-24 | Both image namespaces: **all read and write denied**, including the owner. Only the Admin gateway touches them. |
| 25-27 | Snapshot read: `readBoard` and the board either has no `boardScenes` head or the head is not history protocol 1. |
| 28-30 | Snapshot write: `editBoard` with the same "not a history board" condition. History boards therefore cannot use snapshots at all. |
| (implicit) | Every other path is denied by default. |

Each snapshot request can perform up to five distinct Firestore lookups (share get, project exists, project get, scene exists, scene get), each billed as a document read.

---

## 6. Emulator configurations

| Config | Emulators (ports) | Functions? | Project ID used | Used by |
| --- | --- | --- | --- | --- |
| `firebase.json` | auth 9099, firestore 8080, database 9000, storage 9199, UI 4000 | yes (`functions`) | whichever alias is active | Manual `firebase emulators:start`; also the real deploy config. |
| `image-persistence.firebase.json` | auth 9099, firestore 8080, storage 9199, functions 5001, database 9000, UI off, single project | yes | `demo-image-persistence` (env file `functions/.env.demo-image-persistence`) | `test:images:cloud`, `test:images:formats:cloud`, `test:sync:deleted-project`, `test:slides:notes`; copied by `tests/run-all-tests.mjs:116`. |
| `projects.firebase.json` | auth 29099, firestore 28080, database 29000, storage 29199, functions 25001, hub 24400, logging 24500, eventarc 29299, tasks 29499 | yes | set by runner | `tests/run-projects-e2e.mjs:41` (`test:e2e:projects`), `tests/run-all-tests.mjs:108`. |
| `regression.firebase.json` | auth 49099, firestore 48080 (ws 49500), database 49000, storage 49199, functions 45001, hub 44400, logging 44500, eventarc 49299, tasks 49499 | yes | `demo-regression` | `tests/run-regression-tests.mjs` (all `test:e2e:*`, `test:network`, `test:repro` ...; it rewrites rule paths, writes `.env.demo-regression` and copies `functions/lib` into a temp runtime), `test:scene-maintenance:dry-run`, `test:scene-maintenance:gc` (Firestore only), `test:scenes:backend` (auth, firestore, database). |
| `board-history.firebase.json` | firestore 48181 (ws 49601), database 49091, storage 49391, hub 44491, logging 44591 | no | `demo-regression` | `test:history:backend`. |
| `security-audit.firebase.json` | auth 19099, firestore 18080, database 19000, storage 19199, hub 14400, logging 14500 | no | `demo-whiteboard-security` | Manual command in `docs/security-audit-2026-10-02.md:164` (`tests/security-audit-repro.mjs`). |
| `security-e2e.firebase.json` | same ports as security-audit plus functions 15001 | yes | n/a | `tests/security-e2e.mjs` (connects to 18080/19099). Not wired into `package.json`. Shares ports with `security-audit`, so the two cannot run together. |

`regression` and `board-history` use different ports, so they can run in parallel; `image-persistence` collides with the default `firebase.json` ports.

---

## 7. Invariants and failure handling

| Invariant | How it is enforced |
| --- | --- |
| Head changes only by compare-and-set on `(headRevisionId, generation)` | Every publisher re-reads the head in its final transaction (`board-scenes.ts:725-729`, `scene-generation-reset.ts:353-357`). |
| Immutable payloads | Chunks/pages/revisions are created with `create` (fails if present) in browser paths; rules deny update/delete. Exception: generation-reset publication uses `BulkWriter.set` on deterministic IDs (`scene-generation-reset.ts:342-346`). |
| Commit idempotency | Upload receipt short-circuit (`board-scenes.ts:502,710`); revision creation tolerates an identical existing revision and rejects a collision (`:649-657`); a head already equal to the candidate digest returns a synthesized receipt (`:730-744`). |
| Staging idempotency | Same-bytes chunk/page re-stage returns `staged: true`; different bytes return `already-exists` (`:1268-1277,1343-1346`). |
| Begin idempotency | Same uploader, digest, head, generation, epoch and unexpired: returns existing timestamps (`:1188-1202`). |
| Single validator | Lease `leaseId/leaseUntil` (120 s); a foreign live lease returns `unavailable` (`:541-543`); publication requires own lease (`:711-716`). |
| Fence on every Admin writer | Bootstrap, checkpoint, GC and reset jobs declare `epoch` + `token` and are rechecked inside each transaction. Recovery rotates token and epoch. |
| Fail closed on unknowns | Planner blocks on any malformed or unknown provenance; GC refuses on census limits (`deferred-census-limit`). |
| Pinned reads | Pin rechecked before and after each payload read; digests recomputed on every read. |
| Cross-store ordering for resets | Firestore closed before RTDB; RTDB room generation moved before publication; Firestore opened before RTDB on activation. Ambiguous failures leave gates closed. |
| Retries | Clients: jittered exponential backoff on `aborted`/`failed-precondition` with head reload (`scene-service.ts:1013-1061`). Bootstrap retries 4 times on concurrent legacy edits; checkpoint retries 4 times on `aborted` (`index.ts:140-158,212-228`). Firestore transactions retry internally; GC records retry counts per delete batch. |

---

## 8. Cross-area touchpoints

| Client module | Calls |
| --- | --- |
| `apps/whiteboard/src/features/scenes/scene-service.ts` | `ensureBoardScene` (:494), `acquireBoardSceneReadPin` (:568,576), `readBoardScenePage` (:297), `readBoardSceneChunks` (:417), `renewBoardSceneReadPin` (:618,813), `releaseBoardSceneReadPin` (:708,859), `beginBoardSceneUpload` (:994), `stageBoardSceneChunk` (:1027), `stageBoardScenePage` (:1038), `commitBoardScene` (:924,1071), `createNamedBoardSceneVersion` (:736), `listNamedBoardSceneVersions` (:740), `prepareBoardSceneGenerationReset` (:747), `fenceBoardSceneGenerationReset` (:771), `publishBoardSceneGenerationReset` (:780), `activateBoardSceneGenerationReset` (:788), `acquireNamedBoardSceneVersionReadPin` (:801) |
| `apps/whiteboard/src/features/assets/scene-assets.ts` | `boardAsset` (:21) |
| `apps/whiteboard/src/features/history/history-service.ts` | `boardAsset` (:126), `boardHistory`, `restoreBoardVersion` |
| `apps/whiteboard/src/features/workspace/history-sync.ts` | **Direct Firestore writes** to `uploads`, `uploads/*/pages`, `chunks` (:156-203), then `importBoardVersion`, `updateBoardContent`, `slideNotes` |
| `apps/whiteboard/src/features/collaboration/connection-epoch-service.ts` | `mintSceneConnectionEpoch` (:22) |
| `apps/whiteboard/src/features/collaboration/collaboration-service.ts` | Storage snapshot `boards/{id}/snapshots/latest.json` (:626) |
| `apps/whiteboard/src/features/workspace/export-boards.ts` | `syncBoardAccessToRtdb` (:179) |
| `apps/whiteboard/src/features/sharing/project-service.ts` | `manageProject`, `manageBoardAccess`, `listSharedProjects`, `createProjectBoard` |
| `apps/whiteboard/src/features/slides/notes-store.ts` | `slideNotes` |
| (none) | `repackBoardScene`: no app caller; test fixture only (`apps/whiteboard/tests/chunked-scene-fixture.ts`) |

Server-side couplings:

- `board-scenes.ts` imports history helpers (`assertContentWritable`, `publishContentVersion`, `indexSceneAssets`, `validateSceneAssetResources`, note snapshots) and `authorizeScene` -> `boardRole` (`access-role.ts`).
- `board-assets.ts` imports `authorizeHistoryAsset`, `reserveBoardAssetUpload`, `completeBoardAssetUpload` (history) and `loadSceneRevision`.
- `index.ts` uses `runWithAbandonedRoomFence` (collaboration) and `mirrorCurrentPolicy` (sharing).
- `board-history-cleanup.ts` (history, scheduled) **deletes scene `revisions`, their pages and `chunks`** independently of the maintenance gate (see R1-R3).
- `firestore.rules:111-169` governs direct client access to the scene subtree; `database.rules.json` enforces the RTDB gate and generation-bound tokens.

---

## 9. Observed risks

Severity is a judgment; "likely" means derived from reading code, not reproduced.

| # | Severity | Location | Finding |
| --- | --- | --- | --- |
| R1 | High, latent (verified 2026-11-21: no app caller) | `functions/src/scene-generation-reset.ts:341-372`; `functions/src/board-history-cleanup.ts:239-249` | Generation-reset publication writes the restored head's chunks and revision but **no `chunkReferences`**. The hourly `sweepBoardHistoryResources` deletes any chunk older than 24 h with no `chunkReferences` entry and no unexpired upload (`uploads/{operationId}` does not exist) once `chunkReferencesReady` is true. After a restore, the current head's chunks appear eligible the next day. |
| R2 | High, latent (verified 2026-11-21: no app caller) | `functions/src/board-scenes.ts:1486-1494,1583-1593` vs `functions/src/board-history-cleanup.ts:201-205` | Named scene versions and `pre_restore_*` recovery versions store `revisionId`; the history sweep protects revisions only via `versions where sceneRevisionId == id`. Once the head moves on, named-version revisions (and then their chunks) are swept after 24 h, so restore/preview fails with "Named board version is unavailable". |
| R3 | Medium | `functions/src/board-history-cleanup.ts:199-236` | The history sweep ignores `readerPins`, `maintenanceJobs.protected*`, `maintenance/control` and prepared reset jobs. A revision pinned for a board load or protected by a prepared reset can be deleted. This contradicts ADR 007 ("preserve all committed revisions"). |
| R4 | High (GC never runs) | `functions/src/scene-maintenance-planner.ts:217-221` vs `functions/src/board-history-model.ts:37-54` | History versions in the shared `versions` collection have `sceneRevisionId`, not `revisionId`, so the planner emits blocking `unknown-version-root` for every history-enabled board (every migrated board has a baseline version). Swept revisions also turn old uploads/pins into blocking `unknown-upload-base` / `unknown-reader-pin-root` (`:238,343-346`). The canary passes only because synthetic boards have no history. |
| R5 | Medium (GC permanently deferred) | `functions/src/scene-maintenance-gc.ts:8,93-94` | Census caps at 10,000 documents across revisions, pages, uploads, pins, jobs and chunks. Each save adds at least 4 counted docs and nothing in the GC path deletes uploads, pins, pages or jobs, so active boards reach `deferred-census-limit` after roughly 2,500 saves. |
| R6 | High (security/cost) | `firestore.rules:157-169` | Direct client chunk creation does not bind the document ID to `{uploadId}_{slot}` or limit how many chunks share a slot. An editor can create unlimited 512 KiB chunk documents against one valid upload (storage/cost abuse), and duplicate slots make the planner block (`duplicate-upload-slot`, `scene-maintenance-planner.ts:397-400`). The callable path does bind the ID (`board-scenes.ts:1244`). |
| R7 | Medium (cost) | `functions/src/board-scenes.ts:613-619` | Every commit writes one `chunkReferences` doc for **every** referenced chunk, including reused ones, so a 1-element edit on a 500-chunk board costs about 500 extra writes. Each commit also reads every candidate chunk and the full base revision (up to 64 MiB) into 512 MiB of memory (`:573-600`). |
| R8 | Medium (likely lost edits) | `functions/src/scene-generation-reset.ts:141,147,261,268,432` | Reset deferral and safety checks look only at the legacy path `boards/{id}/elements`. History rooms keep deltas at `boards/{id}/generations/{G}/elements` (`functions/src/index.ts:183`). Uncheckpointed generation-scoped deltas with no presence (for example during the 30 s grace or after a failed compaction) do not defer the reset, and after G+1 the old room can never be checkpointed (`index.ts:197-206`). |
| R9 | Medium (stuck board) | `functions/src/scene-maintenance-gc.ts:730-736`; `functions/src/board-scenes.ts:1028-1042` | `recoverAbandonedSceneWriterJob` handles only `bootstrap` and `checkpoint` kinds. A crashed `layout-repack` or `tombstone-compaction` job stays `running` for 24 h and blocks GC and resets (`scene-generation-reset.ts:102-103`, `scene-maintenance-gc.ts:200-201`). No recovery function is exported or scheduled, and nothing else expires `running` jobs. |
| R10 | Medium (stuck board) | `functions/src/scene-maintenance-gc.ts:313,695`; `functions/src/scene-generation-reset.ts:203-207` | GC and reset failures intentionally leave admission closed. The GC recovery functions are not deployed anywhere, and a reset stuck in `fenced` / `published` needs the owner to call the next callable again. Saves for that board stay blocked until an operator or owner acts, contrary to ADR 007's "must not leave cloud saves blocked indefinitely". |
| R11 | Low | `functions/src/scene-generation-reset.ts:170-172` | A deferred reset reverts the job to `generation-reset-prepared` with `leaseUntil: null`, which the planner treats as a malformed active job (`scene-maintenance-planner.ts:272-275`) and blocks GC until the reset is retried or the job ends. |
| R12 | Medium (cost) | `functions/src/index.ts:120,180` | Each presence deletion that leaves a board's presence empty runs a function that sleeps 30 s in-process before checking again. Many rooms emptying mean many billed concurrent idle invocations. |
| R13 | Low (data loss of malformed deltas) | `functions/src/index.ts:71-92,160-161,254` | `mergeDeltas` silently skips unparsable records and new elements without full geometry, but `pruneCheckpointedRecords` then deletes **all** captured records, including the skipped ones. |
| R14 | Medium (cost/latency) | `functions/src/board-assets.ts:139-140` | An image read on a history board without `contextId` loads and assembles the entire current revision (up to 64 MiB) to check one file path, on every image read. |
| R15 | Low (unbounded query) | `functions/src/board-assets.ts:28-34` | Legacy locator fallback reads every project of the owner, then one board doc per project, sequentially. |
| R16 | Medium (latency/capacity) | `functions/.env.open-excalidraw-b2ab4`; `functions/src/board-scenes.ts:2078-2079`; `functions/src/board-assets.ts:66-67` | Production callables run in `asia-southeast1` while Firestore triggers (and so presumably Firestore) are in `asia-south1`, so each commit's many sequential transaction reads cross regions. `commitBoardScene` and `boardAsset` are each capped at 10 instances x 4 concurrency = 40 concurrent requests globally. |
| R17 | Low (cost) | `functions/src/board-scenes.ts:1353-1404` | Every board load writes a pin, periodic renewals write again, and release deletes it. Pins left behind by closed tabs are only ignored after expiry, never deleted by any function (no TTL policy appears in `firestore.indexes.json`), so they accumulate and count toward R5. |
| R18 | Low (dead check) | `functions/src/board-scenes.ts:747-757` | Commit checks `chunk.deletionFence`, but no code sets `deletionFence` on chunks (only on asset resources, `board-history-cleanup.ts:296`). |
| R19 | Low (ops) | `firebase.json:2`; committed `functions/lib` | No `predeploy` build. Deploying after editing `src` without `pnpm --filter @agentic-whiteboard/functions build` ships stale `lib`; the regression runner also tests the committed `lib`. Currently in sync. |
| R20 | Low (ops) | `functions/src/index.ts:309-336` | `sceneMaintenanceCanary` is kept out of production only by a deploy allowlist and a runtime `GCLOUD_PROJECT` check. A plain `firebase deploy --only functions -P production` would deploy it (it would return 404). |
| R21 | Low | `functions/src/scene-generation-transition.ts` | The documented recovery state machine is not used by the reset callables, so the tested transition rules and the shipped logic can drift. Limits (512/6/64 MiB) are also duplicated in four places. |
| R22 | Low | `storage.rules:5-6,11` | Invite matching is case-sensitive on the token email; the server lowercases. `anyone_with_link` with any `generalRole` (including presentation) grants snapshot reads. |
| R23 | Low | `functions/src/index.ts:46` | Exports the plain helper `mintSceneConnectionEpochForSession` from the entry point; harmless today, confusing in the catalogue. |
| R24 | Low | `functions/src/board-scenes.ts:492-502` | `commitSceneCandidate` runs `assertContentWritable` before the receipt short-circuit, so a retry of an already-committed upload can fail instead of returning its receipt if a restore fence started in between. |


> **Verification note (2026-11-21).** R1 and R2 are real code defects but are not reachable from the shipped UI today. The generation-reset restore (`sceneService.restoreNamedVersion`, `apps/whiteboard/src/features/scenes/scene-service.ts:767`) and named versions (`createNamedVersion`, `:734`) have no callers in `apps/whiteboard/src`. The History dialog Restore goes through `restoreBoardVersion` in `functions/src/board-history.ts`, which does write `chunkReferences` (`board-history.ts:584-588`). They become live data-loss bugs as soon as a UI or MCP tool calls those paths.

### Doc and code disagreements

| Doc | Claim | Code |
| --- | --- | --- |
| `docs/decisions/007-scene-maintenance-and-safe-garbage-collection.md:28,78`; `docs/handoffs/scene-maintenance-reader-writer-matrix.md` (writers table, "Legacy-client" section); `docs/handoffs/scene-maintenance-implementation-log.md:97` | Direct client writes and reads of revisions/pages/uploads/chunks are denied. | `firestore.rules:114-169` allow client `create` of `uploads`, `uploads/*/pages` and `chunks`, owner reads of own uploads, and reads of revisions/pages/chunks on non-history boards. `history-sync.ts:156-203` uses the direct-write path. |
| `docs/handoffs/scene-maintenance-reader-writer-matrix.md` | "Current clients require protocol version 1"; "Historical/version reader: not implemented"; collector functions "unexported/unscheduled". | Protocol is 2 (`scene-codec.ts:6`); named-version pins/reads exist (`board-scenes.ts:1659`); the collector is reachable via the exported dev canary. |
| ADR 007 (Phase 4 text, "Initial retention policy") | No committed revision is eligible for deletion; automatic history expiry is disabled. | The scheduled `cleanupExpiredBoardHistory` deletes expired history versions, unreferenced revisions and chunks (R1-R3). |
| ADR 007 "Gate lease expires" | A crashed worker must not leave cloud saves blocked indefinitely. | No deployed or scheduled recovery path (R9, R10). |
| `docs/decisions/006-chunked-firestore-board-persistence.md:33,76,402` | Browser clients stage payloads directly in Firestore. | Browser saves use the staging callables (`scene-service.ts:994-1071`); ADR 006:167 acknowledges the change. |
| `docs/research/firebase-region-and-data-locality.md` (last section) | "The current source hard-codes `us-central1` for all three functions." | Regions are deploy-time params (`functions/src/index.ts:59-61`); production uses `asia-southeast1` / `asia-south1`. |
| `docs/guides/chunked-board-maintenance.md` ("Firestore uploads" paragraph) | Chunk and page rules check admission on the head. | True for the rules path, but browser saves no longer use it; the callables read `maintenance/control` directly. |
| `docs/decisions/003-image-access-and-soft-delete.md` | Gateway reads check board/project policy and tombstones. | Still true; it additionally requires the file to be in the current revision for history boards (R14), which ADR 003 does not mention. |
