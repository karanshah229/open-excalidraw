# Core stress test on real dev Firebase (2026-11-27)

The v2 scene core was stress-tested against the real dev project `open-excalidraw-dev-2`, not emulators.

- **Real Firebase first blocked every client scene read and write.** Cloud Storage rules may access at most two Firestore documents per evaluation, and `v2CanAccess` accessed up to five. The emulators do not enforce that limit. The coordinator fixed it (a `storageAccess/{boardId}` mirror), and every run after 08:57 used the fix.
- **With the fix, the core is correct under load in almost every check.** Boards up to 50,000 elements round-trip element-for-element, as do 20 images. Five and ten concurrent editors converge, and the version trigger and live room behave as designed.
- **Two correctness bugs:**
  - one deletion was resurrected under ten concurrent editors;
  - a session whose head download fails seeds the whole board into the live room.
- **Several performance problems:**
  - main-thread stalls on large boards come from the persistence core, not Excalidraw;
  - full-scene saves run back-to-back during continuous editing;
  - live-room writes are per frame;
  - a head CAS ceiling of about 20–35 commits per minute per board.

Re-run: `node tests/v2-dev/core-stress.mjs --only=<areas>` (see [How to re-run](#how-to-re-run)).

## Findings

| # | Severity | Finding | Evidence | Cause (file:line, working tree 2026-11-27) | Suggested fix |
|---|---|---|---|---|---|
| 1 | **Blocker (fixed)** | Owners and editors got `storage/unauthorized` on every scene/image read and upload; boards opened "View only" | [Preflight](#blocker-storage-rules-exceed-the-2-document-limit) | `storage.rules` `v2CanAccess`/`v2Access`/`v2BoardLive` read 5 documents; limit is 2 | Done by the coordinator (`storageAccess` mirror). Add a test that counts documents per Storage rule path; emulators will not catch it |
| 2 | **High** | A session whose head download fails starts the live room with an empty base and **seeds the entire board** when the room turns collab: 5,000 RTDB transactions (5.7 MB) for a 5k board. The same session reports `synced` with revision `null` and stays editable | `core-seed-repro.mjs`; also seen in the first 20k run (owner tab: `write failed disconnect` for elements up to `s20000-19999`, status `saving`, revision `null`) | `v2-board-session.ts:298-301` (load failure still sets `loaded`, starts watchers and room); `:555` and `:588` seed `view` elements that "win over" `cloud.baseElements`, which is `[]` without a downloaded head | Do not start the room (or do not seed) until `cloud.hasBase`; seed only elements dirty vs the local record's base; batch seeds (one multi-path update, capped); show "not synced" when no head was downloaded |
| 3 | **High** | **Deleted element resurrected** under 10 concurrent editors: `u9-29`, deleted by its owner (no one else ever edits it), is live in the head and in all 10 converged sessions | 10-session run (board `9d00597e…`): head v4 live, index `d002jO` between `d002j8`/`d002k`, typical of repeated re-indexing; 1 of 101 deletions | Concurrent appends get the same fractional key on two clients; the receiving Excalidraw re-indexes and bumps the version of a live copy; under LWW that bump ties or beats the owner's deletion (`merge.ts` `winsOver`). Also causes version inflation (created elements p50 v4, max v14 vs about v2 expected; none in a moves-only run) and RTDB churn (finding 6) | Generate new-element keys with jitter (e.g. `generateNJitteredKeysBetween`) so concurrent appends do not collide; treat index-only changes from a remote merge as local normalisation (no version bump, no broadcast); never let a change that only re-indexes revive a tombstone |
| 4 | **High (perf)** | Drawing on large boards stalls the main thread. A 40-move stroke takes 3.1 s at 5k, 13.2 s at 20k and 32.7 s at 50k (max long task 2.3 s). CPU profile (5k): board-core 3,029 ms vs Excalidraw 32 ms | [Size](#1-size) | `merge.ts:241` `VersionGuard.normalize` computes an uncached `contentSignature` for every unchanged element on every `saveLocal` (every `onChange`, about every frame; `v2-board-session.ts:384`). `local-scene-store.ts:174` `writeLocalEdit` reads, merges, clones and writes the whole scene to IndexedDB per queued write | Return early when the stamp equals the known stamp, or cache signatures by snapshot object (`WeakMap`, as `SceneContentTracker` does). Throttle local writes during gestures and flush on pointer-up and `pagehide` |
| 5 | **Medium (cost)** | The save loop writes a full scene object **once per save round trip** while editing continues: 38–46 head writes/min on dev for one person drawing. With no pause over 450 ms it writes nothing at all (simulated) | [Rapid editing](#5-rapid-editing-and-write-amplification) | `cloud-scene-store.ts:348/395` trailing debounce restarted per edit, no maximum wait; `:614` and `:420` `again` loop re-saves immediately after an acknowledgement when newer edits exist | Debounce with a maximum wait (for example 2–3 s) plus a minimum interval between commits (for example 2 s, or scaled by object size); flush on pointer-up, `pagehide` and collab exit |
| 6 | **Medium (cost)** | Live-room writes are per frame and full element: one 240-point stroke = 60 RTDB transactions, 205 KB (about 40× the final element). 10 editors: 10,007 transactions (4.3 MB) for 976 user ops, 7,490 of which lost their race | [Live room](#4-live-room-real-rtdb), [Concurrency](#2-concurrency) | `v2-board-session.ts` `saveLocal` broadcasts changed elements on every `onChange`; `live-room.ts` `writeIfNewer` writes each version as a transaction; churn from finding 3 | Throttle in-progress element broadcasts to 10–20 Hz with a final write on pointer-up; fix finding 3 |
| 7 | Medium | Client live-record limit 524,288 chars vs RTDB rule 262,144. A 434k-char freedraw passes the client check (so the B54 fallback is skipped), is denied by RTDB (`permission_denied`) and never reaches peers live | Live area, oversized record | `board-core/format.ts:30` vs `database.rules.json:89` | Set the client constant to 262,144 and add a contract test against the rules |
| 8 | Medium (latency) | Head CAS is a Firestore transaction (read + commit = 2 round trips): 1.46–1.53 s per commit from this machine. That caps a board at about 20–35 commits/min whatever the number of writers; with 10 writers each commit costs about 6 conflicting full-scene uploads and downloads | [Concurrency](#2-concurrency) | `firebase-cloud-backend.ts:63` `runTransaction` | Single `update` with the revision precondition the rules already enforce (1 round trip); back off harder under contention |
| 9 | Low | Orphaned scene uploads: on 4 of 4 boards in the first size run, a full revision-2 object is referenced by neither the head nor a version; 1–2 orphans per concurrency run | `core-board-objects.mjs`; size-run counters showed 2 uploads, 1 commit, 0 conflicts | A save in flight when its session is disposed. A new board's session is recreated once on open, when the share view arrives and `collaboration` flips (`use-board-persistence.ts` `collaboration = isShared && …`). `checkContext()` then throws after the upload, and the upload is left in place by design | Delete own uploads on `BoardContextChangedError`, or avoid the session restart (decide `collaboration` before the first session). The daily sweep removes orphans older than 1 day, so the cost is only storage |
| 10 | Low (UX) | Cold open of 20k–50k boards blocks the main thread for 5.1–5.8 s in one task | [Size](#1-size) | Decode + `restoreElements` + first render in one task | Decode in a worker; chunk `restoreElements` |
| 11 | Info | `versions.expiresAt` has no Firestore TTL policy; expiry depends only on the daily `cleanupV2Scenes` (deployed, ACTIVE) | Field API (read-only) | Design | Alert if the scheduled job stops |

## Blocker: Storage rules exceed the 2-document limit

The probes below are from preflight before the fix (same owner, same moment).

| Probe | Firestore docs the rule needs | Before the fix (08:43) | After the fix (08:57+) |
|---|---|---|---|
| `getBytes` of the board's own head object | 5 | `storage/unauthorized` | ok |
| `getMetadata` of a missing file, board **with** head | 5 | `storage/unauthorized` | `object-not-found` |
| `getMetadata` of a missing file, board id **without** head | 1 | `object-not-found` | `unauthorized` (new rule needs a `storageAccess` doc) |
| Image upload | 5 | `storage/unauthorized` | ok |

- Admin reads showed every document satisfied the rule: project owner matches, board `active`, `boardShares` binding matches, no `projectShares`.
- The deployed ruleset was byte-identical to `storage.rules`.
- The Storage service agent has `roles/firebaserules.firestoreServiceAgent`.
- The Firebase docs state "No more than two Firestore documents may be accessed in a single Rules evaluation."

## 1. Size

Mixed elements: rectangle, ellipse, diamond, arrow, line and text, with every tenth element a freedraw of 200 points. The steps per size:

1. Add N elements and time edit → head committed.
2. Make one small edit.
3. Draw a 40-move mouse stroke.
4. Cold-open the board in a fresh context.
5. Compare elements one by one (id, version, nonce, deleted, x, y, size, text, file id, point count and sum).

Sizes up to 10k ran on the shared Vite dev server (:5173); 20k and 50k ran on a private one (:9390, see [Environment notes](#environment-notes)). The tables split the measurements in two.

**Save and storage**

| Elements | Edit → head committed | Edit → upload starts | Upload | CAS | gzip object | JSON | Head doc | Main thread during save: long tasks total / max |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1,000 | 3.5–5.1 s | 0.7–0.8 s | 1.2–1.3 s | 1.5 s | 0.18 MB | 1.1 MB | 523 B | 0.3 s / 0.16 s |
| 5,000 | 6.3 s | 1.3 s | 1.4 s | 1.5 s | 0.91 MB | 5.7 MB | 523 B | 2.7 s / 0.30 s |
| 10,000 | 8.9 s | 2.1 s | 1.5 s | 1.5 s | 1.82 MB | 11.4 MB | 523 B | 4.8 s / 0.73 s |
| 20,000 | 6.2 s | 3.2 s | 1.5 s | 1.5 s | 3.64 MB | 22.8 MB | 523 B | 3.9 s / 0.67 s |
| 50,000 | 12.7 s | 5.8 s | 5.4 s | 1.5 s | **9.09 MB** | 57.0 MB | 523 B | 7.6 s / 1.62 s |

**Editing and cold open**

| Elements | One small edit → commit | 40-move stroke: wall / max long task | Cold open: canvas / all elements | Open: max long task | Heap after open | Round trip |
|---:|---:|---:|---:|---:|---:|---|
| 1,000 | 3.3 s | 1.0 s / 66 ms | 8.4 / 8.7 s | 0.7 s | 66 MB | identical |
| 5,000 | 4.3 s | 3.1 s / 203 ms | 12.9 / 13.7 s | 3.4 s | 108 MB | identical |
| 10,000 | 4.2 s | 7.4 s / 612 ms | 17.4 / 18.3 s | 5.2 s | 185 MB | identical |
| 20,000 | 5.4 s | 13.2 s / 770 ms | 18.9 / 19.8 s | 5.1 s | 273 MB | identical |
| 50,000 | 8.2 s | 32.7 s / 2,327 ms | 21.3 / 22.8 s | 5.8 s | 497 MB | identical |

- **Nothing broke at 50,000 elements.** The object is 9.1 MB, against the 32 MiB rule and upload limit. Neither the head document (523 B) nor version documents (about 0.5 KB) grow with the scene. No callable carries scene data, and RTDB is not used in solo mode.
- **Where it degrades: the main thread** (finding 4). On a local-only board with no network, the same stroke took 4.6 s at 5k, 14.8 s at 10k and 55 s at 50k (`size-local`). A CPU profile of the 5k stroke attributes 3,029 ms to board-core (`contentSignature` 1,712 ms, IndexedDB callbacks 860 ms, `sortKeys` 234 ms) and 32 ms to Excalidraw.
- `packSceneObject` (JSON + gzip + sha256) costs 0.06 s at 1k, 0.3–0.5 s at 5k, 0.4–0.8 s at 10k, 0.6–2.4 s at 20k and 1.4–5.5 s at 50k (range across runs, with or without contention).
- **Cold open** times include the Vite dev server (unbundled modules). The cold-open context had already signed in, so the app shell was loaded.

**Images** (20 random-noise PNGs, 336 KB average, 6.56 MB in total):

| Measure | Result |
|---|---|
| Edit → head committed | 6.9 s (20 uploads in parallel over 2.9 s) |
| Scene object | 1.6 KB (file metadata only) |
| Second save | 0 image re-uploads |
| Cold open | Canvas 9.5 s; all 20 images hydrated by 9.9 s |
| Bytes check | All 20 SHA-1 hashes of the hydrated data URLs equal their file ids |
| Round trip | Elements identical |

## 2. Concurrency

N signed-in users (separate browser contexts, link editors) each ran an in-page loop for 60 s, one op every 300–800 ms:

- add own rectangles (35%);
- move own (20%);
- delete own (10%);
- move shared shapes (20%);
- re-text shared texts (15%).

Session u1 went offline for 20 s mid-run. Then the harness waited for every session to report synced and compared every page with the head (Admin read).

| Sessions | User ops | Head commits | CAS conflicts | Commit errors (retried) | Scene uploads (KB) | Scene downloads (KB) | RTDB tx / lost races / KB | All synced after stop | Pages == head | Lost / resurrected |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|
| 2 | 218 | 34 | 9 | 0 | 43 (165) | 25 (102) | 362 / 66 / 161 | — | +6 s | 0 / 0 |
| 5 | 536 | 26 | 36 | 4 | 66 (334) | 99 (563) | 2,273 / 1,250 / 997 | 4–6 s | +1 s | 0 / 0 |
| 10 | 976 | 20 | 115 | 6 | 141 (1,161) | 204 (1,722) | 10,007 / 7,490 / 4,269 | 11–14 s | +1 s | 0 / **1** |
| 10 (moves and text only) | 1,033 | 26 | 134 | 23 | 183 (696) | 268 (1,026) | 3,055 / — / — | (dev-server reloads, see notes) | — | 0 / 0 |

- **Convergence holds.** Every created and undeleted element survived, deletions stuck except `u9-29` (finding 3), and the offline session's edits merged.
- **Commit errors** are `permission-denied` (a CAS race reported by rules, handled as a conflict), `failed-precondition` and `unavailable` (transaction contention). All were retried; none surfaced.
- **Head throughput is flat at 20–34 commits/min** whatever the writer count (finding 8). Wasted work grows with writers: at 10 sessions about 6 conflicting uploads per commit, each followed by a delete and a full download.
- **Versions created: 0** (all within one 5-minute window, as designed). Storage objects left besides head and versions: 1–2 per run (finding 9).

## 3. Version trigger (real `checkpointSceneHead`)

Head writes went through the app's own `CloudBackend.commitHead` (real Firestore rules and CAS). This area ran before the rules fix, so its scene objects were uploaded with the Admin SDK; the trigger reads them identically.

| Check | Expected | Measured |
|---|---|---|
| First edit after the migration head | `versions/1`, `keptBecause: migrated`, 30-day expiry | pass; version doc **2.1 s** after commit |
| 4 quick edits (1.5 s apart) | replaced objects deleted, no versions | pass; object deleted **0.4–1.3 s** after the replacing commit |
| Named checkpoint | previous kept (`named`); named object listed with label, `expiresAt: null` | pass; **1.4 s** |
| Edit right after the named write | named object survives | pass |
| Edit 40 s before the window ends | no version | pass |
| Edit 5 min after the newest version | `keptBecause: interval`, expiry exactly 30 days after `createdAt` | pass; **1.5 s** |
| Objects left | head + versions only | pass (revisions 1, 6, 7, 9 + head 10) |
| **Restore reaches a collaborator live** (UI restore of v1 on a shared board, after the fix) | collaborator shows the restored scene; head `reason: restore`; pre-restore object kept | pass; **peer canvas 1.19 s** after the click; initiator's dialog closes (durable) at 3.2 s; `versions/2 keptBecause: restore` |

## 4. Live room (real RTDB)

Element latency is measured from the sender's `LiveRoomController.broadcast` (the RTDB LWW transaction the editor's `onChange` triggers) to the receiver's Excalidraw `onChange` (live room → session → adapter → canvas). This area ran on the shared server before the fix, entering at `broadcast` because `saveLocal` was refused then. The receiving side is the full app path.

| Metric | Run 1 | Run 2 |
|---|---:|---:|
| RTDB transaction round trip (sender, median) | — | 304 ms |
| Firestore server read (median) | — | 674 ms |
| Element A → B p50 / p95 / max (60 edits) | 388 / 593 / 802 ms | 292 / 485 / 538 ms |
| Element B → A p50 / p95 (20 edits) | 377 / 501 ms | 305 / 1,458 ms |
| Join: navigation → canvas → peer visible on A | 6.4 s → +0.96 s | 5.4 s → +0.87 s |
| Clean leave → peer gone on A | 328 ms | 340 ms |
| Killed Chrome process → session record removed / peer gone | 1.9 / 2.1 s | 1.4 / 1.7 s |
| Live-editor cap 2: third session is a spectator with banner | 512 ms | 265 ms |
| Spectator promoted after a slot frees | 358 ms | 465 ms |
| Stroke burst: 60 frames to 240 points | 60 tx, 205 KB; peer rendered 5 versions; last 0.58 s after the last frame | same |
| 434k-char freedraw | denied (`permission_denied`), peer never got it | — |

- Latency is about one network round trip from this machine to `us-central1`. The emulator figure (23/51 ms) is not comparable.
- Missing samples (8 of 60) are intermediate versions of the moved element that the receiver coalesced, which is expected.
- A killed process cleans up quickly because the OS closes the socket. A silent network loss (laptop sleep) relies on the server's connection timeout and was not tested.

## 5. Rapid editing and write amplification

**Real app** (one signed-in user drawing freedraw strokes with the mouse, 2 minutes per pattern, private server):

| Pattern | Strokes | Head writes / min | Scene uploads / min | Upload / min | Longest stretch without a commit | Synced after stopping |
|---|---:|---:|---:|---:|---:|---:|
| about 1 s strokes, 150 ms gaps | 176 | 45.8 | 45.8 | 267 KB | 2.3 s | 1.9 s |
| about 1 s strokes, 700 ms gaps | 97 | 38.1 | 38.1 | 488 KB | 2.5 s | 1.9 s |

Final board: 253 elements, 15 KB gzip, revision 170 after 4 minutes.

**Same `CloudSceneStore` module, in-memory backend** (`rapid`; fixed cadence, no driver jitter, faster backend):

| Pattern (60 s) | Head writes / min | Longest stretch without a commit |
|---|---:|---:|
| Continuous strokes, 150 ms gaps (never a 450 ms pause) | **0** | 60.5 s |
| Strokes with 700 ms gaps | 102 | 2 s |
| Discrete edits every 300 ms | **0** | 59.7 s |
| Discrete edits every 1 s | 60 | 1 s |

**Design intent** (`v2-client.md`): a "debounced (450 ms) single-flight save loop". While drawing, `saveLocal` and `enqueue` run about every frame (p50 gap 17 ms, `core-onchange-probe.mjs`). The actual behaviour is:

```mermaid
flowchart LR
  E[edit, about every frame] --> D{"next edit within 450 ms?"}
  D -- yes --> R[debounce restarted] --> E
  D -- "no (rare pause)" --> S[save: compose, upload whole scene, CAS]
  S --> F{"edits arrived meanwhile?"}
  F -- "yes (always while drawing)" --> S
  F -- no --> I[idle]
```

- **No runaway beyond one write per round trip, but no coalescing either.** Once a pause above 450 ms starts a save, saves chain back-to-back for as long as edits continue: one whole-scene object per round trip, 38–46 per minute on dev. On a tiny board that is 0.3–0.5 MB/min. On a 5k board (0.9 MB object) it would be about 35–40 MB/min of uploads per drawer, plus a download in every other open session.
- An uninterrupted edit stream (no pause above 450 ms) writes nothing until it stops (simulation). Real drawing has occasional longer frames, so it did not starve in the app.
- Fix: finding 5.

## Environment notes

- **Shared dev server.** Other agents edited `cloud-scene-store.ts`, `use-board-persistence.ts`, `board-access.ts`, `v2-board-session.ts`, `scene-reader-*.ts` and `sharing-service.ts` during the run. Vite hot-reloaded pages on :5173 mid-test ("Execution context was destroyed"), which aborted several runs and probably contributed to the first 20k cold-open hang.
- **Private server.** Runs from 10:10 used a private, non-watching Vite dev server (`core-vite-server.mjs`, :9390). Its code is the working tree as of about 10:05.
- **CORS.** The dev bucket's CORS list allows only `localhost:5173`, `127.0.0.1:5173`, `127.0.0.1:15179` and the hosted origins. Downloads from any other origin fail with `retry-limit-exceeded`. For :9390 the throwaway headless test Chrome was started with `--disable-web-security`; no project or bucket setting was changed. Note for anyone serving the app from another port, such as a preview build on 9380–9389.
- **Timings** include the Vite dev server (unbundled modules) and about 300 ms RTDB / 670 ms Firestore round trips from this machine to `us-central1`.

## Cost of this run (estimate)

| Resource | Amount |
|---|---|
| Test users | about 95 `coretest-` users with their boards (cleanup: `node tests/v2-dev/dev-env.mjs cleanup`) |
| Storage written | about 90 MB (scene objects up to 9 MB, 2 × 6.6 MB images); far under the 1 GB budget |
| Storage read | about 100 MB |
| Firestore | about 15k operations (CAS, head listeners × sessions, Admin polling) |
| RTDB | about 150 MB downloaded (10-session fan-out, seed repro) |
| Functions | about 300 invocations (`migrateBoardToV2`, `checkpointSceneHead`, access mirrors) |
| Cost | under $0.25 |

## How to re-run

```sh
# Needs: Vite on :5173 against dev (or the private server below), gcloud ADC for dev, Chrome.
node tests/v2-dev/core-stress.mjs --only=preflight                      # Storage access check
node tests/v2-dev/core-stress.mjs --only=size,images --sizes=1000,5000,10000,20000,50000
node tests/v2-dev/core-stress.mjs --only=concurrency --conc=2,5,10 --conc-secs=60   # --conc-ops=moves: no adds
node tests/v2-dev/core-stress.mjs --only=versions                       # about 6 min (waits for the 5-minute window)
node tests/v2-dev/core-stress.mjs --only=restore,live
node tests/v2-dev/core-stress.mjs --only=rapid-real --rapid-secs=120
node tests/v2-dev/core-stress.mjs --only=rapid,size-local               # save-loop simulation; local-only boards

# Stable runs while others edit the tree: private non-watching Vite on :9390
node tests/v2-dev/core-vite-server.mjs &
V2_DEV_BASE=http://127.0.0.1:9390 node tests/v2-dev/core-stress.mjs --only=...

# Focused repros and probes
node tests/v2-dev/core-seed-repro.mjs --n=5000          # finding 2
node tests/v2-dev/core-profile.mjs --n=5000             # finding 4 (CPU profile of a stroke)
node tests/v2-dev/core-onchange-probe.mjs               # saveLocal cadence while drawing (finding 5)
node tests/v2-dev/core-collab-big.mjs --n=20000         # two tabs on a large board
node tests/v2-dev/core-orphan-repro.mjs --n=1000        # finding 9
node tests/v2-dev/core-open-diag.mjs <boardId>          # slow/hung cold open
node tests/v2-dev/core-version-dist.mjs <boardId>; node tests/v2-dev/core-index-check.mjs <boardId>   # finding 3
node tests/v2-dev/dev-env.mjs cleanup                   # orchestrator only
```

- `size`, `images`, `concurrency`, `rapid-real` and `restore` run `preflight` first and are skipped while Storage is blocked.
- Results go to `core-<area>-<timestamp>.json` in `--out` (default: OS temp directory).
- Files: `core-stress.mjs` (runner, size, images), `core-areas.mjs` (preflight, versions, live, restore, rapid, rapid-real, size-local, concurrency), `core-lib.mjs` (browser and Admin helpers, page instrumentation of the session's CloudBackend and room transport), `core-scene-gen.mjs`, and the repro/probe scripts above plus `core-board-objects.mjs`, `core-room-count.mjs`, `core-fn-list.mjs` and `core-wait-fix.mjs` (all read-only on test boards).

## Fixes: merge and live room

Findings 3, 4 (the board-core part), 6 and 7 are fixed. Before and after ran the same day on the same working tree and the same private Vite (:15179, dev project). For "before", a Vite plugin served the `HEAD` versions of the four changed source files; nothing else differed.

### What changed

| Finding | Fix | Code |
|---|---|---|
| 3 Resurrected deletion, version inflation | Excalidraw's index normalisation of a remote merge stays local. After `updateScene`, the adapter puts back the stamp (`version`, `versionNonce`, `updated`) of every element Excalidraw re-indexed, and records the persisted key. The session gets the persisted key (`persistedKeys`), so a re-index is never saved or broadcast and never competes in LWW. The load path (`restoreElements`) gets the same treatment before the first interaction. A later real edit carries the canvas key. | `scene-adapter.ts:96-129` (`LocalKey`, `onlyKeyChanged`), `:156-208`, `:291-306`, `:376-378` |
| 4 `VersionGuard.normalize` per onChange | Signatures are computed lazily and cached per element object. An element that is the known copy itself (the session reuses unchanged snapshots) needs no comparison. Same-stamp content changes are still bumped (B36). | `merge.ts:194-285` |
| 6 Live writes per frame | Per-element throttle, about 15 Hz (66 ms). The first change is written at once, later ones are coalesced, and the newest is written when the interval ends, so the final frame always lands. | `live-room.ts:86-92`, `:334-386` |
| 7 Live record limit | `MAX_ROOM_ELEMENT_DATA_CHARS` = 262,144, the RTDB rule. Larger records are not sent (peers get them from the head, B54), with one warning per element and no retries. | `format.ts:29-33`, `live-room.ts:388-406` |

**Root cause of the resurrection.** Two clients that append at the same time get the same fractional key. When a merge puts both elements in one scene, Excalidraw's `updateScene` runs `syncInvalidIndices`. That re-indexes the later duplicate through `mutateElement`, which also bumps `version` and draws a random `versionNonce`. The adapter then saved and broadcast that bump as an edit by a client that never touched the element. If its nonce was lower than the author's deletion at the same version, LWW kept the live copy: in the room (the deletion's transaction is refused), on every canvas, and in the head. Repeated re-indexing produced versions above the deletion, which is the source of the inflation.

**Deterministic repro** (`tests/v2-wire/scene-adapter.test.ts`, "index normalisation of a remote merge…"): a real session and room fake, plus a fake Excalidraw that runs Excalidraw 0.18's `syncInvalidIndices` with the real `fractional-indexing` (`tests/v2-wire/fake-excalidraw.ts`). On the old code this tab broadcasts `theirs@v2/n1 live` for an element it never edited. The author's deletion `v2/n400` is then refused by the room (`committed: false`) and never renders.

**Alternatives considered.**

- **Jittered keys for new elements.** Not taken. They would make collisions rarer, but z-order actions (bring to front) produce colliding keys too, and the key generator lives in Excalidraw's minified bundle (a patch).
- **A merge rule that a deletion beats an index-only bump.** Not taken. Merge cannot tell a re-index from a user's z-order change without history.

### Results

**Unit tests** (all fail on the old code, pass now):

- `scene-adapter.test.ts`: the resurrection repro, and "load normalisation of colliding keys is not saved with the first edit";
- `merge.test.ts`: "VersionGuard.normalize costs what changed" (0 content reads over 20 frames of 2,000 unchanged elements, against 2,000 per frame before);
- `live-room.test.ts`: the throttle with its final-frame guarantee, and the size limit as a contract against `database.rules.json`.

`pnpm test:v2-client` 59/59, `pnpm test:v2-wire` 26/26, `tsc --noEmit` clean.

**E2E on dev** (`run-e2e.mjs --dev`): 20/20 scenarios passed, 0 page errors (live, guest20, gesture, undo-remote, offline and history included).

**Concurrency, 10 sessions × 60 s, mixed ops:**

| Run | Ops | Lost / resurrected | Converged | Created elements: version p50 / p90 / max | Sum of (version − 2) over created | RTDB tx / lost races / KB |
|---|---:|---|---|---|---:|---|
| Before | 916 | 0 / 0 (the 1-in-101 case did not recur) | +1 s | 4 / 8 / 13 | 907 | 9,124 / 6,808 / 3,899 |
| After, run 1 | 972 | 0 / 0 | +1 s | 3 / 4 / 8 | 284 | 2,082 / 976 / 994 |
| After, run 2 | 997 | 0 / 0 | +1 s | 2 / 4 / 9 | 265 | 2,011 / 886 / 951 |

- About 30% of ops move or delete the user's own elements, roughly 280–300 per run. Only owners edit created elements, so after the fix the sum of increments matches the owners' own ops.
- Before the fix the sum was about 3× that: about 600 versions nobody authored.
- The high single values after the fix are elements created early and moved often.
- The head still has duplicate keys (66 values on run 1): each author's key persists, and each canvas resolves duplicates locally and consistently (ties by id).

**Stroke on large boards** (`--only=size`; wall time of the 40-move stroke, then long tasks):

| Elements | Before: wall / long tasks total / max | After: wall / long tasks total / max |
|---:|---|---|
| 5,000 | 3,467 ms / 3,483 / 302 ms | 835 ms / 63 / 63 ms |
| 20,000 | 15,896 ms / 16,131 / 887 ms | 1,531 ms / 403 / 216 ms |
| 50,000 | 43,451 ms / 43,292 / 2,540 ms | 5,945 ms / 5,858 / 1,057 ms |

- Single edit at 50k: main-thread long tasks fell from 10.5 s to 3.9 s.
- Round trips stayed identical at every size.
- The same work in Node (`session.saveLocal` × 40, in-memory backends) took 2.2 s, 11.8 s and 24.0 s before, and 0.1 s, 0.5 s and 1.6 s after.

**What remains at 50k: about 145 ms per frame, none of it in the guard.**

| Cost | When | Size or share | Owner |
|---|---|---|---|
| Content signatures, once per element | First `onChange` after load | About 1.2 s at 50k | merge.ts |
| `mergeElements` / `changedElements` maps over the whole view | Every `saveLocal` | O(n) per frame | `v2-board-session.ts` (another agent's file) |
| Full-scene local write (structured clone / IndexedDB) | Every `saveLocal` | Largest per-frame share in a Node profile | `local-scene-store.ts` (another agent's file) |

**Live room** (`--only=live`):

| Measure | Before | After |
|---|---|---|
| 60-frame, 240-point stroke | 60 tx, 205 KB | 16 tx, 55 KB; peer saw the final version 403 ms after the last frame (before: 387 ms) |
| 434k-char freedraw | denied (`permission_denied`) | not sent, no failure, one warning; peers get it from the next head |
| Element latency A → B, p50 / p95 | — | 308 / 540 ms (unchanged) |

- **Rule change not needed.** 256 KiB per record is enough for live editing; larger elements arrive via the head.
- **Stale harness comment.** `core-areas.mjs:351` still mentions the old 524,288 limit.

## Fixes: session and save path

Findings 2, 5 and 8 are fixed, and the full-scene local write behind finding 4 is coalesced. "After" ran on a private non-watching Vite (:5173, dev project) serving the working tree with these fixes and the merge/live-room fixes above. "Before" is the measurements earlier in this report (same harness, same day) and, for the open path, [dev-open-2026-11-27.md](dev-open-2026-11-27.md) and [dev-2026-11-27.md](dev-2026-11-27.md).

### What changed

| Finding | Fix | Code |
|---|---|---|
| 2 Failed head download seeds the board | A cloud load that fails while the device is online (not a denial or invalid scene) no longer counts as loaded. `load()` rejects with `BoardLoadError`, the status is `error` with `readOnly: 'not-downloaded'` (never `synced`), nothing starts (no watchers, no room, no saves), and the local copy is untouched. The editor shows the existing "Could not load board" screen with Retry; a re-created session that fails also unmounts the canvas. Offline opens keep the local-first behaviour (B09, B12). | `v2-board-session.ts:137` (`BoardLoadError`), `:343-358`, `:749-753`; `use-board-persistence.ts:396`; `status-map.ts:45` (no close warning on that screen) |
| 2 Room and seeding without a base | The live room starts only once the session holds a downloaded head (offline opens wait for `recover()`), so nothing is broadcast or seeded against an empty base. Seeding sends only elements newer than the base, at most `MAX_SEED_ELEMENTS` (200); more reach peers through the head the accompanying flush commits. A session without a base reports `offline`, or `error` when online, never `synced`. | `v2-board-session.ts:132`, `:423-434`, `:626-642`, `:769-774` |
| 5 Save cadence | Debounce 450 ms (unchanged) plus a **maximum wait of 3 s** (a stream with no pause still saves) and a **minimum interval of 2 s** between the starts of two debounced saves, at least twice the previous save's duration (capped at 15 s). Edits made during a save no longer chain the next save at once. `flush()` (pagehide, collaboration, restore, named checkpoint) ignores both. | `cloud-scene-store.ts:61-80`, `:443-460`, `:469-486`, `:685` |
| 8 CAS transaction | `commitHead` is one write: `update` with `revision = base + 1` (`set` for the first head). The `sceneHeads` rules are the compare-and-swap: Firestore evaluates them against the stored head at commit time, so of two writers on one base exactly one wins. A denial whose server re-read shows the head moved is a conflict carrying the newer head; the store re-reads an unchanged head twice more (250 and 500 ms) before treating a denial as real, because a server read can lag a fresh commit. Sent as a transaction **without reads**: one commit request, fails fast offline (no SDK write queue), and never applied to the local cache, so the head listener never sees an uncommitted head. Rules unchanged. | `firebase-cloud-backend.ts:62-115`; `cloud-scene-store.ts:558-575` |
| 4 Local writes | `LocalWriteScheduler`: a local write 200 ms after the last edit, and while edits continue at most once per 1 s, or three times the previous write's duration when longer (capped at 5 s). Each write stores the latest view, so nothing is skipped. `flush()` (pagehide, navigation, restore) and `dispose()` write at once. `pending` follows the view, not the device write: a peer's live edit that is not in the head makes the receiver pending immediately. | `local-scene-store.ts:46-171`; `v2-board-session.ts:202-217`, `:575`, `:697-699`, `:722-726` |

**Choice of cadence.** A save on dev is an upload (about 1.2 s) plus the CAS (now about 0.35 s). A 2 s minimum interval keeps the loop idle at least as long as it saves; the 2× duration rule lets big boards (5–9 MB objects, several seconds per save) back off on their own. A 3 s maximum wait bounds how far the cloud lags a continuous stroke; every edit is on the device within about 1 s anyway, and a reload or close flushes both.

**Crash window.** A tab that crashes (no pagehide) loses at most the current local-write interval (1 s, up to 5 s on very large boards) of edits on this device; a reload, close or navigation loses nothing.

### Results (real dev)

**Seed repro** (`core-seed-repro.mjs --n=5000`, Storage scene downloads blocked on tab B):

| | Before | After |
|---|---|---|
| B's status after the failed download | `synced`, revision `null`, editable | `error`, `readOnly: not-downloaded`, "Could not load the board: … storage/retry-limit-exceeded" |
| B's room mode when A joins | collab | `off` (never joined) |
| RTDB writes from B over 69 s | 5,000 transactions, 5.7 MB | 0 |
| Room element records | 5,000 | 0 |

**Head CAS race** (`core-cas-race.mjs --k=6 --rounds=10`, new): six tabs of one owner commit the same base at the same moment through the app's `commitHead`.

| Check | Result |
|---|---|
| Winners per round | exactly 1 in 10/10 rounds |
| Losers | 50/50 got a conflict carrying the winner's head (`conflict@base+1`); none denied as real |
| Stored head | the winner's object path in every round |
| Uncontended commit, p50 / max (10) | **374 / 878 ms** (before: 1,460–1,530 ms) |

**Rapid editing** (`--only=rapid-real --rapid-secs=120`, then `--only=rapid`):

| Pattern | Head writes / min before → after | Longest stretch without a commit before → after | Synced after stopping |
|---|---|---|---|
| Real app, about 1 s strokes, 150 ms gaps | 45.8 → **19.9** | 2.3 → 3.8 s | 1.9 → 2.3 s |
| Real app, about 1 s strokes, 700 ms gaps | 38.1 → **23.3** | 2.5 → 3.0 s | 1.9 → 0.9 s |
| Simulation, continuous strokes (no 450 ms pause) | **0** → 18.8 | 60.5 → 3.3 s | — |
| Simulation, strokes with 700 ms gaps | 102 → 23 | 2 → 3.3 s | — |
| Simulation, discrete edits every 300 ms | **0** → 19 | 59.7 → 3.3 s | — |
| Simulation, discrete edits every 1 s | 60 → 29.7 | 1 → 2 s | — |

**Concurrency** (`--only=concurrency --conc=5,10 --conc-secs=60`, mixed ops, one session offline for 20 s):

| Sessions | Ops | Head commits | Commit latency p50 / p95 (winning commits) | Conflicts / commit errors (all resolved) | Scene uploads | All synced after stop | Pages == head | Lost / resurrected |
|---:|---:|---:|---|---|---:|---|---|---|
| 5 (before) | 536 | 26 | about 1.5 s | 36 / 4 | 66 | 4–6 s | +1 s | 0 / 0 |
| 5 (after) | 541 | 24 | **347 / 705 ms** | 73 / 11 | 108 | 6–8 s | +1 s | 0 / 0 |
| 10 (before) | 976 | 20 | about 1.5 s | 115 / 6 | 141 | 11–14 s | +1 s | 0 / 1 |
| 10 (after) | 1,000 | 21 | **386 / 669 ms** | 148 / 9 | 178 | 5–7 s | +1 s | 0 / 0 |

- **Correctness holds**: every session converged to the head, 0 lost, 0 resurrected, no session left blocked or in error.
- The "commit errors" are `permission-denied` races where the backend's first re-read still showed the old head; the store's re-check resolved every one as a conflict.
- **Head throughput did not rise** (21–24 commits per minute). Under contention it is now bounded by the scene upload (about 1.2 s per attempt) that every writer does before its CAS, not by the CAS. More conflicts per commit than before because each writer's saves are larger and less frequent. Remaining idea: back off harder under contention, or skip the upload when a newer head arrived during it.

**Open and save path** (`scripts/measure/run.mjs --target dev --only runtime --scenarios s2_open,s3_single_edit,s4_burst --label dev-save`, 3 repeats; [dev-save-2026-11-27.md](dev-save-2026-11-27.md)):

| Metric | Before | After (repeats) |
|---|---|---|
| S2 cold open (300 el.) | 3,729 ms (2,960–4,062) | 3,783 ms (3,347–4,059) |
| S2 warm reload | 1,946 ms (1,705–2,383) | 2,127 ms (1,771–2,270) |
| S3 single edit → Synced | 1,998 ms | **1,571 ms** (1,490–1,706) |
| S4 burst (50 edits over 10 s): last edit → Synced | 2,998 ms | **2,474 ms** (2,169–3,159) |
| S4 burst: backend bytes up | 6.8 KB | 23.8 KB |

- Open times are within the earlier spread; the open path was not changed.
- S4 now uploads about 3–4 objects instead of one because its 10 s burst never pauses 450 ms: before, nothing was saved until the burst ended, which is the data-at-risk case the maximum wait fixes.

**Tests.** New unit tests, each failing on the old code (checked against a copy of `HEAD`'s `board-core`) and passing now:

- `cloud-scene-store.test.ts`: "a continuous edit stream … still commits within the maximum wait" (old: 0 commits), "edits made during a save do not chain the next save back-to-back" (old: 130 ms apart), "a CAS denial whose re-read still shows the old head … is re-checked, not a block" (old: blocked). Also "flush saves pending edits at once, ignoring the interval" (B67, an invariant that passes on both).
- `v2-board-session.test.ts`: "online, a failed scene download leaves the board not loaded" (old: load resolved), "opened offline, then online with the download still failing: never synced; the room waits for the head" (old: room joined offline), "entering collaboration seeds only unsaved elements, and at most MAX_SEED_ELEMENTS" (old: 201 writes), "local writes are coalesced while editing …" (old: 40 writes for 40 edits), "a peer live edit not yet in the head makes the receiver pending at once" (fails without the eager `pending`).

`pnpm test:v2-client` 60/60, `pnpm test:v2-wire` 26/26, `tsc --noEmit` clean, `run-e2e.mjs --dev` 20/20.

**Not measured here.** The stroke timing at 20k/50k with coalesced local writes (`--only=size`); the merge fix above was measured before this change landed.

**Harness changes.** `core-cas-race.mjs` (new); `core-areas.mjs` concurrency reports `commitMs`; `dev-env.mjs` and `tests/v2-wire/e2e-helpers.mjs` accept any `.vite*` dependency cache, so the e2e suite runs against `core-vite-server.mjs` (its `.vite-core-stress` cache broke sign-in).

## Fixes: big boards and contention (backlog items 11–13, 2026-11-28)

Per-frame work on big boards now scales with what changed, the cold open's decode runs in a worker, and the save loop stops spending a CAS on an attempt it already knows has lost. Before and after ran back to back on the same private Vite (:5173, dev project, `core-vite-server.mjs`). For "before", the server served the `HEAD` versions of the 11 changed source files (`CORE_VITE_GIT_REF=HEAD CORE_VITE_GIT_FILES=…`, a new option); nothing else differed. Other tracks shared the machine (a SonarQube scan, emulators), so single numbers carry noise.

### What changed

| Item | Change | Code |
|---|---|---|
| 11 per frame | The session's view keeps an id index with positions (`ViewIndex`). A frame costs one lookup and an identity check per element; `mergeElements` and `changedElements` no longer build maps over the whole view. Remote updates cost what they carry. Same semantics as `mergeElements` (randomized equivalence test; duplicate ids fall back to it). | `board-core/view-index.ts:24-140`; `v2-board-session.ts:482`, `:549-565`, `:635` |
| 11 per frame | The view's dirty state is kept per changed id (`IncrementalDirtySet`) and recomputed once per new base (a commit or an adopted head), not per frame. | `dirty.ts:39-95`; `v2-board-session.ts` `isDirty` |
| 11 per frame | `surelySameContent`: a reference-first structural comparison before content signatures. Copies of an element share nested values, so the first edit after load no longer builds two canonical signatures per element. | `merge.ts:87-140`, `:300` |
| 11 per frame | The snapshotter compares stamps instead of building a stamp string per element per frame. | `merge.ts:358` |
| 11 per frame | Adapter: the known-elements map is updated in place; vanished elements are detected by counting instead of building a set; the fractional-index sort is skipped when the scene is already in order. | `scene-adapter.ts:96`, `:168-171`, `:230-237` |
| 11 per frame | Scene observation (`scene-session.ts`, approved by the orchestrator) compares stored stamps instead of building a fingerprint string over all elements: about 15 ms → 0.8 ms per changed frame at 50k (Node), 0.35 ms for an identical frame. | `scene/scene-session.ts:31-83` |
| 11 local store | IndexedDB backend: each update also writes a small token beside the record and remembers what it wrote. The next update reads only the token and, while it is still ours, does not read the whole record back. 50k-element record in real Chrome: update 2.7 s → 0.9–1.0 s. Any writer through the backend (another tab, a fixture) changes the token and forces a full read. | `local-scene-store.ts:200-295`; checked by `tests/v2-dev/core-idb-check.mjs` |
| 11 local store | A commit is recorded by the next coalesced local write (`base` option) instead of `markPersisted` reading and rewriting the whole record per commit. `pending` is still computed on the merged record (B07). | `v2-board-session.ts:266`, writer `:220-237`; `local-scene-store.ts:349` |
| 11 local store | Accepted cloud scenes (on open and for every adopted head) are stored coalesced: on open 2 s after the load (`LOAD_CLOUD_WRITE_DELAY_MS`), so off the open path; heads 200 ms later, newest only. A queued local write stores the waiting scene with the view; flush and dispose write it at once (B11). | `v2-board-session.ts:136`, `:577-625` |
| 11 local store | Local-only boards: `maybeCheckpoint` remembers the newest checkpoint's time instead of reading the checkpoint list (up to 50 scenes) on every edit. | `local-scene-store.ts:457` |
| 11 open | Scene objects of 512 KB or more are decoded in a worker (gunzip, UTF-8, `JSON.parse`, validation). Elements come back as JSON text in 2,000-element chunks, each parsed in its own task. It falls back to the main thread when workers are missing or fail; scene errors stay `SceneFormatError`. History previews use it too. | `scene-decode.ts`, `scene-decode.worker.ts`; `cloud-scene-store.ts:100`; `history-client.ts:113` |
| 12 | The save loop tracks the newest announced head. An attempt is not uploaded when a newer head is already known, stops waiting for its upload when one is announced, and is not committed if the head moved meanwhile. It merges onto the new head instead of paying a CAS, a backoff and a re-download for a certain conflict. When the merged content equals the new head (a peer committed it), nothing is uploaded. Real CAS conflicts back off with full jitter (250 ms base, 4 s cap). | `cloud-scene-store.ts:311-350`, `:580-620`, `:633-670`, `:867` |
| 13 | Own uploads that no commit can reference are deleted: abandoned attempts (once their upload settles); uploads finished after dispose (same user only, B08); attempts whose commit failed before applying, once their revision is known to hold another object (the CAS admits one object per revision). Lost replies with an unknown outcome are still never deleted (B17). | `cloud-scene-store.ts:358-376` |

**Not changed, and why.**

- Excalidraw's own work dominates what is left of the open: `restoreElements` (editor `initial-elements.ts`, outside this track) plus the first render of 50,000 elements is the 3–7 s task that remains. It needs the whole element set at once (bindings), so it was not chunked here.
- A full local write still serializes the whole record: about 0.9 s at 50k, at most once per three times its duration while editing. Making it incremental would change the record format, which e2e fixtures read directly.

### Results

**Size** (`--only=size --sizes=5000,20000,50000`):

| Elements | 40-move stroke: wall, max long task | Single edit → commit | Cold open: all elements, max long task | Round trip |
|---:|---|---|---|---|
| 5,000 | 908 ms, 106 ms → 812 ms, 68 ms | 2.9 → 2.4 s | 10.1 s, 3.0 s → 8.6 s, 2.7 s | identical |
| 20,000 | 2,611 ms, 375 ms → 999 ms, 187 ms | 4.7 → 3.5 s | 16.3 s, 4.6 s → 9.5 s, 2.5 s | identical |
| 50,000 | 11,035 ms, 1,239 ms → **1,957 ms, 435 ms** | 9.3 → 4.7 s | 21.4 s, 6.5 s → **14.3 s, 3.0 s** | identical |

- Whole-board save at 50k: edit → head committed 11.2 → 6.8 s; main-thread long tasks during it 5.0 → 2.8 s.
- Local-only board, 50k stroke (`core-profile.mjs --n=50000`): 9.1 → 4.0 s; board-core self time 6.9 → 1.8 s.
- Cold-open CPU profile (`core-open-profile.mjs`, new): board-core main-thread time 4.0 → 1.9 s, and the decode is about 25 tasks of about 50 ms each. The longest remaining tasks are Excalidraw's restore and first render.
- Unit tests pin the per-frame cost structurally: no map or set over the whole scene per frame, in the session or the adapter.

**Concurrency** (`--only=preflight,concurrency --conc=5,10 --conc-secs=60`, mixed ops, one session offline for 20 s):

| Sessions | Ops | Commits/min | CAS conflicts | Commit errors (resolved) | Scene uploads (KB) | Downloads | All synced after stop | Pages == head | Lost / resurrected | Orphans |
|---:|---:|---:|---:|---:|---:|---:|---|---|---|---:|
| 5 before | 536 | 19.0 | 35 | 11 | 65 (357) | 111 | 3–5 s | +1 s | 0 / 0 | 0 |
| 5 after | 530 | **24.6** | **23** | 7 | 83 (445) | 129 | 6–13 s | +1 s | 0 / 0 | 0 |
| 10 before | 1,004 | 20.7 | 106 | 19 | 146 (1,018) | 268 | 8–11 s | +1 s | 0 / 0 | 0 |
| 10 after | 981 | 20.7 | **50** | 13 | **129** (1,067) | 236 | 11–14 s | +1 s | 0 / 0 | 0 |

- Conflicts per commit fell from 1.8 to 0.9 (5 sessions) and from 5.0 to 2.4 (10 sessions). Uploads per commit at 10 sessions fell from 7.0 to 6.1.
- **Throughput at 10 editors did not rise.** Every commit still needs one writer to finish an upload (about 1.2 s) and its CAS with no other commit in between. That round trip caps a board at roughly 20–35 commits per minute; raising it needs a different write path (for example small delta objects or a server-side merge), not tuning.
- "Synced after stop" is a few seconds longer: losers now wait a jittered backoff (up to 4 s) instead of retrying in step.
- **Head CAS race** (`core-cas-race.mjs --k=6 --rounds=10`): exactly one winner in 10/10 rounds, 0 violations, uncontended commit p50 502 ms.
- **Orphans:** none in either run. The runs that showed 1–2 earlier came from sessions disposed mid-save and failed commits; the unit tests below prove each deletion path, and the daily sweep stays the backstop.

**Tests.** `pnpm test:v2-client` 76/76 (new: `big-board.test.ts`, `scene-session.test.ts`, five contention tests in `cloud-scene-store.test.ts`, decode and guard tests in `merge.test.ts`); `pnpm test:v2-wire` 27/27 (new: the big-board adapter test); `tsc --noEmit` clean; `run-e2e.mjs --dev` 24/24 with 0 page errors.

- These fail on the old code: no whole-scene map or set per frame (session and adapter); no signatures on the first edit after load; no re-read of the checkpoint list per edit; a superseded upload gets no CAS and is deleted; a failed-before-apply attempt and a post-dispose upload leave no object.
- Invariants pinned: `ViewIndex` equals `mergeElements` over 400 randomized rounds (duplicates, view-only ids); undo to the head is clean (B66); the record stays pending until the head covers it (B07); a lost reply is recognised and kept (B17); nothing is written under another user (B08); the cloud scene reaches the device on dispose (B11); scene-session publishes on every stamp, theme, background and file change and skips identical frames.

**Harness changes.** `core-vite-server.mjs` (`CORE_VITE_GIT_REF`, `CORE_VITE_GIT_FILES`); `core-open-profile.mjs` and `core-idb-check.mjs` (new); `core-areas.mjs` concurrency reports `commitsPerMin` and `orphanObjects`.
