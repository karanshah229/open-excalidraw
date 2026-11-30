# Delta saves: design proposal (Track O)

Status: proposal 2026-11-28; built 2026-11-30. Delta saves are on by default; `VITE_DELTA_SAVES=false` turns delta writes off for one release (the tab still reads deltas and writes head format 3). Production has not switched to v2; only the dev project's `coretest-` boards exist in v2 form.

## 1. Recommendation and expected gains

**Write each save as a small Firestore document, `sceneHeads/{boardId}/deltas/{deltaId}`, holding only the elements this tab changed. Keep the gzip base object in Storage, and let a Cloud Function fold the deltas into a new base object in the background.** The head then moves only when a base changes (server compaction, restore, import, named version, very large edit), not on every save.

This works because the scene is already an element-wise last-writer-wins (LWW) merge (`mergeElements` in `apps/whiteboard/src/features/board-core/merge.ts`). That merge does not care about order and ignores duplicates, so deltas need no compare-and-swap (CAS) between editors. Think of a shared shopping list where each person drops a sticky note with their own changes: nobody waits for anyone else, and a clerk now and then copies all notes into a clean list.

| Measure | Today (measured or derived) | With deltas (estimate, section 3) |
|---|---|---|
| Saves per minute, 10 heavy editors, one board | about 21 (measured, all board sizes up to the test) | about 200–300, no conflicts |
| Saves per minute, 1 editor | 20–23 (measured) | 20–30 (bounded by the save cadence, not the backend) |
| Bytes per save, 300 elements | about 28 KB (whole object) | about 1–5 KB |
| Bytes per save, 5,000 elements | about 910 KB (whole object) | about 1–5 KB (independent of board size) |
| Edit → saved, 5,000 elements | 2.4 s (measured) | about 0.9 s (0.45 s debounce + one Firestore write) |
| Board-wide transfer, 10 editors, 5,000 elements | about 100 MB/min up, 165 MB/min down | about 1.5 MB/min up, 8 MB/min down |
| Cold open | 2 sequential round trips | 2 sequential round trips (the delta read runs in parallel) |
| Storage rules | 1–2 Firestore reads per rule | unchanged (no Storage rule changes at all) |

Effort: about 15–20 engineer-days across about 30 files (section 7). Ship the device cache for base objects (section 8) first: it is independent and cuts a Storage download from warm reloads today.

## 2. Format

### 2.1 Options considered

| Option | How a save works | Throughput limit | Bytes per save | Rules impact | Verdict |
|---|---|---|---|---|---|
| **A. Storage delta chain** (base object + append-only list of delta objects in the head) | Upload a small delta object, then CAS the head to append its path | The head CAS: one write to one document per save. Firestore documents allow about one sustained write per second, so roughly 60/min with conflicts. Also a Storage upload costs about 1.2 s however small it is (measured: 1.2 s for 0.18 MB, 1.4 s for 0.91 MB) | 1–5 KB | Storage: 1 doc (`storageAccess`), fine. Head rule must check that the chain grew by exactly one valid path | Runner-up. Fixes bytes, only partly fixes throughput, keeps the 1.2 s upload |
| **B. Firestore delta documents** (recommended) | One create of `sceneHeads/{id}/deltas/{deltaId}` | None per board in practice: each save is its own document, no CAS, no conflicts | 1–5 KB | Firestore rules only (limit 10 doc reads per request, not 2). Storage rules unchanged | **Recommended** |
| **C. RTDB as the delta log**, periodic snapshots | Keep `rooms/{id}/elements` as the durable log | High | 1–5 KB | Private boards have no `boardAccess` mirror, so the RTDB rules deny them; editors may delete room records today (needed for cleanup), so durability would depend on client behaviour | Rejected: a second system of record, private boards excluded, records over 256 KB skipped (B54) |
| **D. Server-side merge** (a callable merges each save into the base) | Send the delta to a function | One function call and one full object rewrite per save, serialised per board | 1–5 KB up, full object written server side | Callable auth only | Rejected: puts a Cloud Function back on every edit (the v2 core has 0 per edit) and adds cold starts |

Why B over A:
- The measured bottleneck is the Storage upload in front of every commit (`docs/rework/metrics/dev-stress-2026-11-27.md`, "Throughput at 10 editors did not rise"), and its cost is mostly fixed per request. A keeps one upload per save; B has none.
- A still funnels every save through one head document. B spreads saves over separate documents, so editors never conflict.
- B needs no Storage rule change, so the 2-document limit is not touched.

### 2.2 Data model (B)

```mermaid
flowchart LR
  H["Firestore sceneHeads/{id}<br/>revision, objectPath (base), foldedCount, foldedThrough"] --> O["Storage boards/{id}/scenes/{rev}-{uuid}.json.gz<br/>base object (format 2, unchanged)"]
  H --> D["Firestore sceneHeads/{id}/deltas/{deltaId}<br/>gzip of changed elements, appState, file metadata"]
  H --> V["sceneHeads/{id}/versions/{rev}<br/>always point at base objects"]
  O --> F["Storage boards/{id}/files/{fileId}"]
  D --> F
```

| Location | Shape | Written by |
|---|---|---|
| `sceneHeads/{id}` | As today, plus `foldedCount` (int) and `foldedThrough` (timestamp or null). `formatVersion: 3`. New server-only reason `compact` | Clients (full writes, CAS as today), compaction (server) |
| `sceneHeads/{id}/deltas/{deltaId}` (new) | `{ formatVersion: 1, baseRevision, body (bytes: gzip JSON of { elements, appState?, files, fileIds }), sizeBytes, elementCount, createdAt, createdBy }` | Editors, create only |
| Storage `boards/{id}/scenes/*` | Unchanged base object, `formatVersion: 2` | Clients (full writes), compaction, migration |
| `versions/*`, files, RTDB room | Unchanged | Unchanged |

- **The scene** = LWW merge of the base object and every delta in the collection. A delta already folded into the base changes nothing when applied again.
- **Element order.** Every fold (readers, compaction, `compactDeltas`) returns elements in fractional `index` order (`orderByFractionalIndex`; a scene with an unkeyed element keeps its merge order). Excalidraw's `restoreElements` re-indexes every element that is out of index order with the array, and each re-index bumps `version` and `versionNonce`: a fold that put delta elements first made a cold open re-version every element of the board (dev stress 2026-11-30). Readers also re-order a base an older compactor wrote out of order.
- **`deltaId`** is client-chosen (`{sessionId}-{seq}`), so a retry is recognisable (section 4.6).
- **Size cap.** A delta whose gzip body exceeds 256 KiB (a big paste, a long offline session) is written as a full base instead, through today's upload-and-CAS path. Firestore documents stop at 1 MiB.
- **appState** (four keys, `PERSISTED_APP_STATE_KEYS` in `format.ts`) has no element stamps. A delta carries it only when changed; the newest by server `createdAt` wins.
- **The scene object format does not change**, so versions, the migration output and the existing `coretest-` objects stay valid.

### 2.3 Compaction

A new Firestore trigger, `onDocumentCreated sceneHeads/{id}/deltas/{deltaId}`, decides whether to fold. It fires once per save, the same rate as today's `checkpointSceneHead` (once per head write).

```mermaid
flowchart TD
  T[delta created] --> Q{"pending >= 64, or >= 1 MiB of bodies,<br/>or the oldest is >= 5 min old?"}
  Q -- no --> X[return]
  Q -- yes --> L{"take lease compaction/{id}<br/>(server-only doc, 60 s)"}
  L -- held --> X
  L -- taken --> R["read head + base + pending deltas<br/>(one consistent read)"]
  R --> M["LWW merge, prune tombstones > 30 days,<br/>recompute fileIds"]
  M --> U["upload new base object (Admin SDK)"]
  U --> C{"transaction: head.revision unchanged?"}
  C -- no --> DEL["delete own upload, release lease"]
  C -- yes --> W["head: revision+1, reason compact,<br/>foldedCount, foldedThrough"]
  W --> G["delete exactly the folded delta ids"]
  W -.-> CP["checkpointSceneHead: keep or delete previous base (unchanged rules)"]
```

- The compactor deletes **only the delta ids it read**, and only after its head commit. Deltas created meanwhile stay and apply on top of the new base.
- A crash between the head commit and the deletes is harmless: the next compaction folds them again.
- The daily `cleanupV2Scenes` compacts any board with leftover deltas (backstop for lost triggers and idle boards).
- The merge used by the compactor is a port of the client's `mergeElements`, `pruneTombstones` and `referencedFileIds`, pinned by a contract test like `tests/v2-backend/format-contract.test.mjs`.

## 3. Save rate and throughput (napkin math)

### 3.1 Measured inputs

| Input | Value | Source |
|---|---|---|
| Storage upload of a scene object, dev | 1.2–1.3 s (0.18 MB), 1.4 s (0.91 MB), 1.5 s (3.6 MB): mostly fixed cost | `docs/rework/metrics/dev-stress-2026-11-27.md`, "Save and storage" |
| Head commit (one Firestore write), dev | p50 374 ms uncontended; winning commits p50 386 / p95 669 ms at 10 editors | same file, "Head CAS race" and "Concurrency" |
| Object size | 300 elements ≈ 28 KB (board load download); 5,000 elements = 0.91 MB gzip, 5.7 MB JSON | `docs/rework/proof-report.md` §3; dev-stress "Save and storage" |
| One element as JSON | 5.7 MB / 5,000 ≈ 1.1 KB | derived |
| Save cadence | debounce 450 ms; max wait 3 s; next save no sooner than max(2 s, 2 × last save time), capped at 15 s | `apps/whiteboard/src/features/board-core/cloud-save-queue.ts` |
| 1 editor drawing, after the cadence fix | 19.9–23.3 head writes/min | dev-stress "Rapid editing" |
| 10 editors | 20.7–21 commits/min; 6.1 uploads per commit; 50 conflicts/min | dev-stress "Concurrency"; `docs/rework/metrics/proof-evidence-2026-11-28.json` `newCore.knownLimits` |

### 3.2 Today

| Case | Working | Saves/min | Bytes per save |
|---|---|---|---|
| 1 editor, 300 el. | save ≈ upload 1.2 s + commit 0.4 s = 1.6 s; interval = max(2, 2 × 1.6) = 3.2 s; 60 / 3.2 | **≈ 19** (measured 20–23) | 28 KB |
| 1 editor, 5,000 el. | save ≈ compose and pack about 0.9 s + upload 1.4 s + commit 0.4 s ≈ 2.7 s; interval 5.4 s; 60 / 5.4 | **≈ 11** | 910 KB (≈ 10 MB/min) |
| 10 editors, 300 el. | each commit needs one writer's upload + commit with no other commit in between ≈ 1.6 s, plus backoff | **≈ 21** (measured) | 28 KB × 6.1 uploads per commit ≈ 170 KB per commit |
| 10 editors, 5,000 el. | critical section ≈ 2.7 s (re-pack after each lost race + upload + commit) | **≈ 15–20** (estimate, not measured at 5k) | 6.1 × 0.91 MB ≈ 5.6 MB per commit: ≈ 100 MB/min up; downloads ≈ 10 tabs × 18 × 0.91 MB ≈ 165 MB/min |

### 3.3 With deltas

A save is one Firestore create: about 0.4 s p50, 0.7 s p95, no upload and no whole-scene pack. Computing the delta costs only the changed elements, because `dirty.ts` already tracks changed ids.

| Case | Working | Saves/min | Bytes per save |
|---|---|---|---|
| 1 editor, 300 or 5,000 el. | interval = max(2, 2 × 0.4) = 2 s; continuous edits save every 2–3 s | **20–30** | 1–5 changed elements × 1.1 KB JSON, gzip ≈ **1–5 KB** (a freedraw stroke is at the top end) |
| 10 editors, 300 or 5,000 el. | no shared CAS, so rates add up: 10 × 20–30 | **200–300**, 0 conflicts | **1–5 KB**; board-wide ≈ 300 × 5 KB = 1.5 MB/min up; each delta reaches 9 listeners ≈ 8 MB/min down (worst case) |
| Compaction (server) | every 64 deltas or 5 min: at 300 saves/min ≈ 5 per minute | — | at 5k: 0.9 MB in and out on Google's network; clients skip the download (section 4.5) |

The 1-editor rate barely moves because the cadence, not the backend, sets it. The gains there are latency (about 0.9 s instead of 1.6–2.4 s to "Synced") and bytes (about 200–900× fewer at 5,000 elements).

Firestore cost per save: one write, the rules' document reads (about 5, same as a head write today) and one read per listening tab. At 300 saves/min with 10 tabs that is about 2,700 listener reads/min for one very busy board, against about 165 MB/min of Storage egress today.

## 4. Correctness

### 4.1 Load paths

```mermaid
sequenceDiagram
  participant C as Client
  participant FS as Firestore
  participant ST as Storage
  participant IDB as IndexedDB cache
  par round trip 1
    C->>FS: get sceneHeads/{id}
  and
    C->>FS: query deltas (createdAt asc, pages of 500)
  end
  alt base cached under objectPath (warm reload)
    C->>IDB: read base by objectPath
  else cold
    C->>ST: getBytes(base objectPath) (round trip 2)
  end
  C->>C: LWW merge base + deltas, then this device's pending edits
  C->>FS: listen to head and deltas
```

| Path | Reads | Sequential round trips | Notes |
|---|---|---|---|
| Cold open | head, base object, deltas (≤ about 64), files | 2 (head → base; deltas in parallel with the head) | Same depth as today; `openV2Board` in `apps/whiteboard/src/features/editor/persistence/v2/board-open.ts` starts the delta query with its existing prefetch |
| Warm reload | head, deltas, base from IndexedDB | 1 | Section 8 |
| History preview | version doc, its base object, files | 2 | Versions always point at base objects, so preview is unchanged (`history-client.ts`) |
| Thumbnails, export, share reader, presentation | as cold open | 2 | All go through `readHeadScene` in `scene-reader-core.ts`; the presentation's head listener in `apps/whiteboard/src/features/sharing/sharing-service.ts` must also listen to deltas, or it goes stale |

**Bounding the chain.** Compaction fires at 64 pending deltas, 1 MiB of bodies or a 5-minute-old delta, so readers normally see under 64. The daily cleanup compacts leftovers, readers page through any number, and an alert on "pending deltas > 500" catches a broken trigger.

### 4.2 CAS rules and lost races

| Writer | CAS? | On a lost race |
|---|---|---|
| Delta save | No. Create-only document with a fresh id | Cannot lose: concurrent deltas merge by LWW |
| Client full write (restore, import, named, delta over 256 KiB) | Yes, `revision == resource.revision + 1`, exactly as today | Today's path in `cloud-scene-store.ts`: delete own upload, adopt the newer base, merge, retry with jitter |
| Compaction (server) | Yes, in an Admin transaction | Delete its upload, release the lease, delete no deltas; the next trigger retries |

A compaction and a client full write never lose data to each other: both build on LWW merges, and deltas stay until a successful compaction folds them.

### 4.3 Offline edits and recovery

- Unchanged on the device: edits go to the IndexedDB record at once (`local-scene-store.ts`). On reconnect, `recover()` in `session-recovery.ts` re-reads the head and the deltas from the server, merges, then saves.
- The first save after reconnect is one delta with everything newer than the persisted state. Over 256 KiB it becomes a full write.
- B10 stays: no save before a base has been downloaded in this session (or read from the verified cache, section 8).
- `rebaseStaleLocal` (`merge.ts`) still drops elements from a copy older than the 30-day tombstone horizon before they are saved.

### 4.4 Tombstones and deletes

- A delete is an element with `isDeleted: true` and a bumped version, carried in a delta like any edit. `VersionGuard` and `tombstoneVanished` are unchanged.
- Only compaction prunes tombstones older than 30 days. Re-applying a delta cannot revive a pruned element, because every delta is folded and deleted long before 30 days; a stale offline copy is re-based first (above).
- Room cleanup (`functions/src/v2/room-cleanup.ts`) compares room records with the base only. It therefore keeps records that live only in deltas, which is the safe direction; a later version can compare against base plus deltas.

### 4.5 Concurrent editors and live sessions

- **Writers.** Each tab saves its own edits. A delta carries the elements this tab changed, not peers' live edits it received from the room, so ten tabs do not resend each other's work. The existing 18 s peer fallback (`PEER_PERSIST_FALLBACK_MS` in `format.ts`) still saves for a vanished author.
- **Readers.** Tabs listen to the delta collection and merge each new delta by LWW, instead of downloading a whole object per commit.
- **Compaction heads.** A tab adopts one without a download when it has already applied `foldedCount` deltas created at or before `foldedThrough`. Otherwise it downloads the new base once (rare: a listener that missed a short-lived delta). Built in phase 4 (`compactLocally` in `cloud-scene-store.ts`, `DeltaSet.folded` and `compactDeltas` in `scene-deltas.ts`): the head must be the next revision of the base the tab holds; the server-timed deltas it holds up to `foldedThrough` must number `foldedCount` and their ids must give the head's `foldedDigest` (SHA-256 of the folded ids sorted by code unit and joined with a newline, written by the compactor; an own delta still on the local clock is left out, and the digest catches it if it was folded); the rebuilt element count must equal the head's; and no tombstone may be near the 30-day horizon (the compactor may have pruned it by its own clock). Any doubt, or a head without a digest, downloads. Clients must write `foldedDigest: null` (rules), like the other folded fields. The rebuilt object equals the compactor's, element order included (randomized test against `functions/src/v2/merge.ts`); it is not written to the object cache, so a reload downloads that base once.

### 4.6 Idempotent retries

- A delta keeps its id across retries of the same save. A retry whose create is denied reads the document: if it exists and `createdBy` is this user, the save is done (the B17 pattern, by id instead of object path).
- Writes use a transaction without reads, as `commitHead` does in `firebase-cloud-backend.ts`. That fails fast offline and never shows an uncommitted delta to listeners.
- Saving the same element twice, in two deltas or in a delta and a base, is harmless.

### 4.7 Images and files

- Unchanged order: image bytes are uploaded once to `boards/{id}/files/{fileId}` (`cloud-files.ts`), then the delta that references them is written.
- The daily file sweep in `functions/src/v2/cleanup-board.ts` must add the `fileIds` of pending deltas to its referenced set. Otherwise an image referenced only by a delta older than one day could be deleted. It fails closed if a delta cannot be decoded.

### 4.8 Garbage collection

| Leftover | Who removes it |
|---|---|
| Folded deltas | The compactor, right after its commit; a crash leaves them for the next compaction |
| Compactor uploads that lost the CAS | The compactor deletes them; the daily orphan sweep (objects older than 1 day) is the backstop |
| Client full-write uploads that lost the CAS | `deleteOwnUpload`, as today |
| Deltas of a purged board | `recursiveDelete` of `sceneHeads/{id}` in `functions/src/v2/purge-board.ts` already removes subcollections |

A delta document is never orphaned: every delta in the collection is part of the scene until folded.

### 4.9 History versions and restore

- Versions are still made by `checkpointSceneHead` when the head moves, with the same `decideKeepPrevious` rules. Reason `compact` is treated like `edit`.
- So history keeps at most one automatic version per 5 minutes of activity, taken at compaction points instead of at arbitrary saves. The 5-minute age trigger keeps that cadence; the state just before a pause is folded at the next edit and kept by the following compaction.
- Restore, import and named versions stay full writes with their reasons, so they keep their "always keep the previous object" behaviour. Pending deltas that the restoring tab had not seen still merge by LWW, as concurrent edits do today.

### 4.10 Purge and cleanup

- **Purge:** no change beyond counting deltas. A compaction racing a purge finds the head gone and aborts; delta creates are denied once the head is deleted (the rule reads it).
- **Daily cleanup:** add the backstop compaction and the delta file references (above).

### 4.11 Migration

| Data | Plan |
|---|---|
| v1 boards (production, later) | `migrateBoardToV2` writes a base and a head as today, with head `formatVersion: 3` and no deltas (`functions/src/v2/migrate-common.ts`, `migrate-legacy.ts`, `migrate.ts`) |
| v2 `coretest-` boards on dev | No data migration. A head with `formatVersion: 2` and no deltas is read as a base with an empty delta list; the first new write sets 3 |
| Old v2 bundles on dev | Fail closed: the rules accept only `formatVersion: 3` on head writes, so an old bundle cannot write a base that ignores deltas. It shows "Sync failed" until reloaded |

Built: migration writes head `formatVersion: 3` (`HEAD_WRITE_FORMAT_VERSION` in both `format.ts` files; scene objects stay 2), every client full write sends 3 whether or not the tab writes deltas (any reader applies deltas, so any full write is a valid format 3 head), and `v2ValidHead` in `firestore.rules` requires `formatVersion == 3`. Compaction updates a head in place and keeps its stored format. Rollout: the rules and a hosting bundle that writes 3 deploy together; the rules deny the previous bundle's format 2 head writes.

## 5. Security

### 5.1 Rule changes

| File | Change | Document reads |
|---|---|---|
| `storage.rules` | **None.** Scene objects and files keep today's rules | 1 (`storageAccess`), 2 for the uploader's delete: within the limit of 2 |
| `firestore.rules`, new `match /sceneHeads/{boardId}/deltas/{deltaId}` | `get, list`: board readers, the same expression as `versions/*`. `create`: `v2Access(..., true)` with the binding from `get(sceneHeads/{boardId})`; exact key set; `formatVersion == 1`; `body is bytes` and `body.size() <= 262144`; `createdAt == request.time`; `createdBy == request.auth.uid`; `baseRevision is int`. `update, delete`: false | about 5–6 (head, owner's project, board metadata, `boardShares`, `projectShares`), the same set the `versions` read rule already uses; Firestore allows 10 per request |
| `firestore.rules`, `sceneHeads/{boardId}` | `formatVersion == 3` on writes (built); optional keys `foldedCount`, `foldedThrough` and `foldedDigest` must be `0`, `null` and `null` on client writes; reason `compact` stays server-only (not in the client list) | unchanged |
| `firestore.indexes.json` | Field override: no index on `deltas.body` | — |
| `database.rules.json` | None | — |

### 5.2 Who can write deltas

Owners and editors, under exactly the rule that decides who may move the head today (`v2Access` with `editing == true`), including link editors and invited editors. Revoked editors are denied on their next save, as with head writes now.

### 5.3 Viewers

A viewer fails `v2Access(..., true)`, so the create is denied. The client also never saves as a viewer (`canWrite()` in `v2-board-session.ts`, invariant 8 in `docs/codebase/board-editor-and-scenes.md`). Viewers may read deltas, as they read the head, versions and objects today.

Editors remain trusted with content, as today (risk C5 in `docs/codebase/realtime-collaboration.md`). The size cap and the per-save rules check bound what one write can do.

## 6. Rollout and testing

```mermaid
flowchart LR
  P0["0. Base-object cache<br/>(works with today's format)"] --> P1["1. Server: format, merge port,<br/>compaction trigger, rules, cleanup"]
  P1 --> P2["2. Readers apply deltas<br/>(session, scene reader, presentation)"]
  P2 --> P3["3. Writers save deltas<br/>(dev flag first)"]
  P3 --> P4["4. Dev stress + proof re-measure"]
  P4 --> P5["5. Production v2 rollout<br/>ships with deltas on"]
```

Readers must ship before writers: a reader that ignores deltas shows stale content.

Status (2026-11-30): phases 0 to 3 are built and green on dev Firebase; writers save deltas by default, with `VITE_DELTA_SAVES=false` as a one-release escape hatch, and the rules accept only head format 3 (§4.11).

### 6.1 Existing suites that change

| Suite | Change |
|---|---|
| `tests/v2-backend/rules.test.mjs` | Delta matrix: owner, editor, link editor, viewer, link viewer, revoked, deleted board, missing head; head `formatVersion: 3`; `compact` refused from clients |
| `tests/v2-backend/checkpoint.test.mjs` | Reason `compact`; the 5-minute version cadence through compactions |
| `tests/v2-backend/cleanup.test.mjs` | Delta file references; backstop compaction |
| `tests/v2-backend/purge-deleted.test.mjs` | Deltas gone after purge |
| `tests/v2-backend/format-contract.test.mjs` | Delta format and the client/server merge contract |
| `tests/v2-backend/migration.test.mjs` | Head `formatVersion: 3` |
| `tests/v2-backend/trigger.e2e.mjs` | The real delta trigger compacts |
| `tests/v2-client/fakes.ts`, `cloud-scene-store.test.ts`, `v2-board-session.test.ts`, `merge.test.ts`, `big-board.test.ts`, `open-path.test.ts` | Fake backend with deltas; delta save path; full-write fallback; compaction heads without download |
| `tests/v2-client/emulator-sync.test.mjs`, `tests/v2-wire/e2e.mjs` | End-to-end saves and loads through deltas |
| `tests/v2-dev/core-areas.mjs`, `core-stress.mjs`, `core-board-objects.mjs` | Report saves/min, deltas pending, compactions, bytes; replace the head-CAS race in `core-cas-race.mjs` with a compaction-versus-restore race |

### 6.2 New failure-injection tests

| Fault injected | Expected |
|---|---|
| Delta create reply lost, then retried | One document; the retry recognises its id |
| Offline for the whole session, then reconnect | One delta (or a full write over 256 KiB); 0 lost |
| Compactor crashes after its head commit, before deleting deltas | Scene unchanged; the next compaction deletes them |
| Compactor loses the CAS to a client restore | Restore wins; the compactor's upload is deleted; no delta deleted |
| Two compactors at once (lease expired) | One head commit; the other deletes its upload |
| Delta trigger never runs | Readers page through 1,000 deltas correctly; daily cleanup compacts |
| A listener misses a delta that is folded and deleted quickly | Count check fails; the tab downloads the base; content matches |
| Delta older than 1 day references an image | The file sweep keeps the image |
| Random interleavings of deltas, compactions and restores (property test) | Final scene equals the LWW merge of every write that was not superseded |
| Viewer, revoked editor, deleted board try to append | Denied |
| Old (format 2) bundle writes a head | Denied |

The release gate is the dev stress run at 5 and 10 editors on 300, 5,000 and 50,000 elements: 0 lost, 0 resurrected, all tabs equal to the head plus deltas, and saves/min at or above the estimate.

## 7. Effort and risk

### 7.1 Files and modules

| Area | Files | Size |
|---|---|---|
| Client core | `format.ts`, `cloud-backend.ts`, `firebase-cloud-backend.ts`, `cloud-scene-store.ts` (largest change), `cloud-object.ts`, `cloud-save-queue.ts` (cadence check), `v2-board-session.ts`, `session-view.ts` (own vs peer edits), `scene-reader-core.ts`, new `object-cache.ts` — all in `apps/whiteboard/src/features/board-core/` | about 6–8 days |
| Client callers | `apps/whiteboard/src/features/editor/persistence/v2/board-open.ts`, `apps/whiteboard/src/features/sharing/sharing-service.ts`, `apps/whiteboard/src/features/scenes/scene-reader-v2.ts` | about 1 day |
| Server | `functions/src/v2/format.ts`, new `merge.ts`, new `compact.ts`, new `delta-trigger.ts`, `index.ts`, `checkpoint-trigger.ts`, `versions.ts`, `cleanup-board.ts`, `migrate-common.ts`, `purge-board.ts` (counts only) | about 4–5 days |
| Rules and indexes | `firestore.rules`, `firestore.indexes.json` | about 1 day |
| Tests | about 15 files (section 6) | about 4–5 days, plus 1–2 days of dev stress |

Total: about 30 files, **15–20 engineer-days**.

### 7.2 Main risks

| # | Risk | How to retire it |
|---|---|---|
| 1 | **Compaction loses or revives data** (server merge differs from the client's, or deletes a delta it did not fold) | One pure merge module with a client/server contract test; delete only the ids read, only after the commit; the property test and fault table in section 6; dev stress gate with 0 lost, 0 resurrected |
| 2 | **Firestore cost and limits per save** (rules reads per create, listener fan-out, 1 MiB documents) | Measure reads/min and bytes in the dev stress run before production; size-cap fallback tested; compaction thresholds as constants that can be tuned |
| 3 | **History changes shape** (versions only at compaction points; a lagging trigger delays them) | Checkpoint tests for the 5-minute cadence; a 20-minute dev session comparing the version list with today's; daily backstop |
| 4 | Stale readers (any path that still reads only the base) | Readers ship first; one shared reader (`readHeadScene`); a test that every scene consumer goes through it |
| 5 | Lease or trigger failure grows the delta list | Alert above 500 pending deltas; paging reader test; daily compaction |

## 8. Warm reload without a download

**Yes.** A base object's path (`boards/{id}/scenes/{revision}-{uuid}.json.gz`) is never reused or overwritten: the Storage rules allow create once and no update. So bytes cached under that path are exactly the bytes in the cloud.

- **Store (as built, `object-cache.ts`).** A separate IndexedDB database `open-excalidraw-object-cache-v1` (stores `entries` and `bytes`), keyed `{uid}:{objectPath}`. Not a store in `open-excalidraw-board-core-v2`: adding one needs a version upgrade, which an open older tab would block, stalling the scene store. Keeps the newest base per user and board, with a 200 MB cap (least recently used out).
- **Use.** On open, the head read still happens: it applies the rules (revoked access still shows "access denied") and names the current base. If that path is cached and its SHA-256 matches the head's `sha256`, the Storage download is skipped. A mismatch drops the entry and downloads.
- **Gain.** One Storage round trip and its transfer: about 0.3–1.2 s on dev and 0.91 MB at 5,000 elements. The decode (about 50 ms tasks in a worker, `scene-decode.ts`) still runs.
- **Exposure.** No new data on the device: the local scene record (`local-scene-store.ts`) already holds the merged scene with image bytes per user. The cache is keyed by user like that record. The local scene record is never cleared in code today, so the cache instead drops the signed-out user's entries on sign-out.

**Fit with deltas.** The cache holds bases; deltas are always read fresh, which is small. A board edited by others since the last visit usually has a new compacted base, so that reload downloads once and caches it. Solo and quiet boards hit the cache. A later step could skip even that download: the server writes a digest of the base's element stamps into the head, and a tab that rebuilds the same content from its cached base plus the deltas it knows adopts the head without a download.

Section 8 works with today's format too, so it can ship first as phase 0.

## Sources

- `docs/rework/v2-backend.md`, `docs/rework/proof-report.md`, `docs/rework/metrics/dev-stress-2026-11-27.md`, `docs/rework/metrics/proof-evidence-2026-11-28.json`, `docs/decisions/008-simple-board-core.md`
- `docs/codebase/board-editor-and-scenes.md`, `docs/codebase/realtime-collaboration.md`, `docs/codebase/version-history.md`
- Client: `apps/whiteboard/src/features/board-core/` (`cloud-scene-store.ts`, `cloud-object.ts`, `cloud-save-queue.ts`, `cloud-backend.ts`, `firebase-cloud-backend.ts`, `format.ts`, `merge.ts`, `v2-board-session.ts`, `session-recovery.ts`, `local-scene-store.ts`, `history-client.ts`, `scene-reader-core.ts`)
- Server: `functions/src/v2/` (`checkpoint-trigger.ts`, `versions.ts`, `format.ts`, `cleanup-board.ts`, `purge-board.ts`, `room-cleanup.ts`, `storage-access.ts`)
- Rules: `firestore.rules`, `storage.rules`, `database.rules.json`
