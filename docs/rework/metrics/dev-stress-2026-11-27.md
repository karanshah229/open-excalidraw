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
