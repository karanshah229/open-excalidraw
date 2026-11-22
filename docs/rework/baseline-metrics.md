# Baseline metrics (before the core rework)

**Bottom line:** on local emulators the current core needs **22 callable requests and creates 26 Firestore documents to save one small edit**, which reaches "Synced" about 3.5 s after the mouse-up. A 5,000-element board uploads 9.9 MB to save and downloads 4.3 MB to open. Live collaboration is fast (p50 23 ms, p95 51 ms from an edit to the other tab). Every scenario round-trips correctly except collaboration, where the guest tab dropped 2 of 64 elements it had already displayed.

Baseline: committed tree `aa5fa0b` (security fixes C1–C5 included, no rework code), measured on 2026-11-22 with `node scripts/measure/run.mjs --label baseline --ref aa5fa0b`. Raw data: [metrics/baseline-2026-11-22.json](metrics/baseline-2026-11-22.json); generated summary: [metrics/baseline-2026-11-22.md](metrics/baseline-2026-11-22.md).

The harness is `scripts/measure/`. It drives the real app through its UI and public APIs, observes the network over the Chrome DevTools Protocol and inspects the emulators' stored data. It does not import app modules, so the same command measures the new core after the rework.

## 1. How to run

```powershell
# Full run (static + runtime), measuring a committed tree (recommended for comparisons)
node scripts/measure/run.mjs --label baseline --ref aa5fa0b

# Measure the working tree instead, e.g. after the rework lands
node scripts/measure/run.mjs --label after-rework

# Cheaper variants
node scripts/measure/run.mjs --only static --label quick
node scripts/measure/run.mjs --only runtime --scenarios s3_single_edit,s7_collab --repeats 1 --no-warmup --label probe

# Re-run one disturbed scenario and merge it into an existing file
node scripts/measure/run.mjs --only runtime --scenarios s5_large --merge docs/rework/metrics/baseline-2026-11-22.json
```

| Option                                      | Default                   | Meaning                                                                                                                                                                                |
| ------------------------------------------- | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--label <name>`                            | `baseline`                | Output name: `docs/rework/metrics/<label>-<YYYY-MM-DD>.json` and `.md`                                                                                                                 |
| `--only static\|runtime`                    | both                      | Run one category                                                                                                                                                                       |
| `--scenarios a,b`                           | all                       | `s1_create, s2_open, s3_single_edit, s4_burst, s5_large, s6_history, s7_collab`                                                                                                        |
| `--repeats <n>`                             | 3                         | Repeats per timing scenario; the report uses the median                                                                                                                                |
| `--large-repeats <n>` / `--large-sizes a,b` | `--repeats` / `2000,5000` | Large-board scenario                                                                                                                                                                   |
| `--ref <commit>`                            | working tree              | Measure a committed tree: `git archive` snapshot in `.system_generated/measure/snapshot-<sha>`, wired to the installed `node_modules` by directory junctions. The repo is not touched. |
| `--no-warmup`                               | warm-up on                | Skip the unmeasured warm-up pass                                                                                                                                                       |
| `--merge <file>`                            | —                         | Replace only the re-measured parts of an existing metrics file                                                                                                                         |

A full run takes about 20 minutes on this machine. Each run writes a JSON file (everything, including every repeat) and a markdown summary with the same rows for every label, so two summaries can be compared side by side.

Requested root script (the CI agent owns `package.json`): `"measure": "node scripts/measure/run.mjs"`.

### Prerequisites and environment notes

- **Java 21+.** `firebase-tools` 15 refuses Java 17, which is the default on this machine. The harness picks, in order: `MEASURE_JAVA_HOME`, `java` on `PATH` if it is 21+, Android Studio's bundled JBR (`C:\Program Files\Android\Android Studio\jbr`, Java 25), other common JDK folders. Only the emulator child process gets the new `JAVA_HOME`/`PATH`.
- **Own TEMP folder.** The emulator child runs with `TEMP`/`TMP` set to `.system_generated/tmp-measure`. Under `C:\Users\…\AppData\Local\Temp` the Firestore emulator dies with "Unable to establish loopback connection" (Java AF_UNIX selector). The Storage emulator also keeps upload blobs in `<TEMP>/firebase/storage` and wipes that folder on start and stop, so emulators of other agents running at the same time made our image uploads fail with `ENOENT` until each instance had its own TEMP. `JAVA_TOOL_OPTIONS` is deliberately not used: Java echoes it on stderr and `firebase-tools` then reports Storage rules-runtime errors.
- **Ports.** Everything stays inside block 9300–9399 (`measure.firebase.json`): hub 9300, logging 9301, auth 9310, Firestore 9320 (websocket 9321), RTDB 9330, Storage 9340, Functions 9350, Eventarc 9360, Tasks 9370, app preview 9380. The app's MCP bridge points at 9399, where nothing listens, so it never reaches a developer's real bridge. Emulator UI is off. Project ID `demo-measure`.
- **Functions.** The current compiled `functions/lib` of the measured tree is copied into `.system_generated/measure/emulator-runtime/functions` with a junction to `functions/node_modules`. Nothing is built into `functions/lib`.
- **App build.** `vite build --mode measure` (env in `apps/whiteboard/.env.measure`) twice: a plain production build for bundle sizes, and the same production build with `import.meta.env.DEV` forced on, so the app exposes `window.__excalidrawAPI`. That build is served by `vite preview` (minified, React production), not the dev server.
- **Sign-in.** Users are created in the Auth emulator over REST, then the Firebase SDK's own persisted-user record is written to the browser context's IndexedDB before the app loads. This depends only on Firebase Auth, not on app code. The collaboration guest is anonymous (fresh context, no user).
- **Chrome** `C:\Program Files\Google\Chrome\Application\chrome.exe` through `puppeteer-core`, headless, 1440×900, one browser context per session (separate cache, cookies and IndexedDB).

## 2. What is measured

```mermaid
flowchart LR
  R[run.mjs] --> S[static/: lines, complexity, any,<br/>functions, rules, bundle, deps]
  R --> E[runtime/environment: emulators +<br/>vite preview + headless Chrome]
  E --> SC[scenarios s1–s7]
  SC -->|UI + window.__excalidrawAPI| APP[app in browser contexts]
  APP -->|CDP Network events| NET[network.mjs:<br/>requests, bytes, WS frames]
  SC -->|REST, Bearer owner| INV[backend-inventory:<br/>Firestore docs, Storage objects, RTDB size]
  SC --> RT[observe.mjs: settled-Synced,<br/>round trip in fresh context]
  NET & INV & RT --> J[metrics JSON + markdown]
```

### Scenario definitions

| Id             | Scenario                                                                                                                     | Timing definition                                                                          |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| s1_create      | Workspace home → "New board" → name → "Create board", then draw one rectangle                                                | create click → canvas ready; mouse-up → status reads "Synced"                              |
| s2_open        | Board with 300 generated elements; open it in a brand-new context, then reload                                               | navigation → all 301 elements in the scene (cold); reload → same (warm)                    |
| s3_single_edit | Draw one rectangle on a synced board (after one unmeasured edit)                                                             | mouse-up → "Synced"; also → last backend request ("settled")                               |
| s4_burst       | 50 rectangles spread evenly over 10 s                                                                                        | last edit → "Synced"                                                                       |
| s5_large       | 2,000 / 5,000 generated elements + 5 random 256 px PNGs via the Excalidraw API                                               | API call → "Synced"; cold open in a fresh context → all elements, then → all image files   |
| s6_history     | Board with 4 saved edits; open History, preview newest, select an older version, restore                                     | each step until the UI shows its result; restore = click → dialog closed and progress gone |
| s7_collab      | Owner shares "Anyone with the link: Editor"; anonymous guest opens the link; 20 owner edits per round, 3 warm-up edits first | owner mouse-up → element id first present in the guest's scene (5 ms in-page polling)      |
| s8 (derived)   | Inventory diff before/after each save in s3, s4, s5                                                                          | Firestore documents and Storage objects created per save                                   |

"Synced" is the editor's sync-status attribute (`[data-testid="board-info-open"][data-sync-status]`), recorded by an in-page MutationObserver with wall-clock timestamps. A save counts as finished when the status has left "Synced", returned to it, stayed there for 2.5 s, and no backend request was sent for 2 s.

Network categories follow Firebase products, so they stay meaningful after the rework: `callable` (per function name), `firestore.listen`, `firestore.write`, `firestore.rest`, `rtdb` (WebSocket frames and bytes), `storage`, `auth`, `app` (static assets), `other` (the three Excalidraw library files fetched from `libraries.excalidraw.com` on editor open). "Backend" totals exclude `app` and `other`. Upload bytes are request bodies plus WebSocket frames sent; download bytes are encoded bytes received.

**Correctness (C).** After each scenario the board is opened in a fresh browser context as the owner, and the live element ids and image file ids must equal what the initiating tab had. s7 also requires the owner and guest tabs to show the same ids.

## 3. Results

Machine: AMD Ryzen 7 7735HS (16 threads), 31 GB RAM, Windows 11 (10.0.26200), Node 22.17.0, Chrome 157, firebase-tools 15.37.0, Java 25 (Android Studio JBR). Timings are medians of 3 repeats unless noted.

### A. Static (tree `aa5fa0b`)

| Metric                                                          | Value                                                                                                                                                                                                                   |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Production source lines (109 files under the four source roots) | 35,699 (33,025 code lines)                                                                                                                                                                                              |
| Largest areas (lines)                                           | `functions` 8,364 · `app/(root)` 5,322 · `app/routes` 4,261 · `app/features/workspace` 3,815 · `app/features/collaboration` 1,982 · `packages/storage` 1,686 · `app/features/scenes` 1,164 · `app/features/history` 626 |
| Cloud Functions exported                                        | 41 (30 callable, 5 Firestore triggers, 2 RTDB triggers, 3 scheduled, 1 HTTPS)                                                                                                                                           |
| `firestore.rules` / `database.rules.json` / `storage.rules`     | 14.0 KB / 45.8 KB / 2.5 KB                                                                                                                                                                                              |
| Cyclomatic complexity (2,413 functions)                         | total 10,151 · median 2 · p95 15 · max 213 · 81 functions above 20                                                                                                                                                      |
| `any` occurrences                                               | 254 (most in `app/features/collaboration` and `functions`)                                                                                                                                                              |
| Production bundle                                               | JS 3.07 MB gzip (9.47 MB raw, 176 files) · CSS 38 KB gzip · initial load 900 KB gzip (12 files)                                                                                                                         |
| Third-party packages bundled into the app                       | 160                                                                                                                                                                                                                     |
| Dependencies                                                    | 23 declared + 18 dev across 5 workspace packages · 835 packages in `pnpm-lock.yaml`                                                                                                                                     |

Top 10 functions by complexity:

| Complexity | Function                         | Location                                                     |
| ---------- | -------------------------------- | ------------------------------------------------------------ |
| 213        | `planSceneMaintenance`           | `functions/src/scene-maintenance-planner.ts:115`             |
| 168        | `collectQuarantinedOrphanChunks` | `functions/src/scene-maintenance-gc.ts:348`                  |
| 126        | `BoardEditor`                    | `apps/whiteboard/src/routes/board-editor.tsx:241`            |
| 104        | anonymous callback               | `apps/whiteboard/src/routes/board-editor.tsx:2098`           |
| 84         | `importBoardVersion`             | `functions/src/board-history.ts:808`                         |
| 83         | `.then` callback                 | `apps/whiteboard/src/routes/board-editor.tsx:1487`           |
| 73         | `run`                            | `apps/whiteboard/src/features/workspace/history-sync.ts:263` |
| 67         | `boardHistory`                   | `functions/src/board-history.ts:175`                         |
| 64         | `ShareModal`                     | `apps/whiteboard/src/components/share-modal.tsx:31`          |
| 63         | `boardAsset`                     | `functions/src/board-assets.ts:69`                           |

The full top-15 list, per-area `any` counts and the 30 largest chunks are in the JSON.

### B. Runtime

| Scenario                                                 | Time                              | Callables                     | Backend bytes up / down                    |
| -------------------------------------------------------- | --------------------------------- | ----------------------------- | ------------------------------------------ |
| S1 create → canvas ready                                 | 1.6 s                             | —                             | —                                          |
| S1 first edit → "Synced"                                 | 10.7 s (runs: 10.7, 8.1, 11.6)    | 42 for the whole flow         | —                                          |
| S2 cold open, 301 elements                               | 1.9 s                             | 6                             | 10.7 KB / 229 KB (+1.0 MB app assets)      |
| S2 warm reload                                           | 1.2 s                             | 2                             | 12.0 KB / 230 KB                           |
| S3 single edit → local save ("Synced locally")           | 0.45 s                            | —                             | —                                          |
| S3 single edit → "Synced"                                | 3.5 s (3.2, 3.5, 3.6)             | 22                            | 12.2 KB / 44.5 KB                          |
| S4 50 edits over 10 s, last edit → "Synced"              | 4.1 s                             | 21 for all 50 edits           | 94 KB / 192 KB                             |
| S5 2,000 el. + 5 images: save → "Synced"                 | 15.7 s                            | 38                            | 4.83 MB / —                                |
| S5 2,000 el.: cold open → all elements / → all images    | 4.8 s / 4.9 s                     | 17                            | — / 2.51 MB                                |
| S5 5,000 el. + 5 images: save → "Synced"                 | 18.8 s                            | 41                            | 10.4 MB / —                                |
| S5 5,000 el.: cold open → all elements / → all images    | 3.6 s / 6.6 s                     | 16                            | — / 4.54 MB                                |
| S6 history: open dialog / preview newest / preview older | 0.17 s / 0.59 s / 0.49 s          | —                             | —                                          |
| S6 history: restore (click → dialog closed)              | 1.1 s                             | 14 for the whole history flow | 1.5 KB / 32 KB                             |
| S7 share dialog → "Anyone with link: Editor"             | 0.9 s                             | —                             | —                                          |
| S7 guest open (anonymous, cold)                          | 2.0 s                             | —                             | —                                          |
| S7 edit → visible in other tab (60 samples)              | p50 23 ms · p95 51 ms · max 66 ms | 19 in round 1, then 0         | RTDB 2.2 KB sent, 2.0 KB received per edit |

Callables behind one small edit (S3): `boardHistory` 6, and 2 each of `ensureBoardScene`, `beginBoardSceneUpload`, `stageBoardSceneChunk`, `stageBoardScenePage`, `commitBoardScene`, `acquireBoardSceneReadPin`, `releaseBoardSceneReadPin`, `importBoardVersion`. The pairs come from two uploads per save: the scene commit and the history import. During S4 the client coalesces 50 edits into about one save's worth of calls.

### B.8 Storage growth per save

| Save                           | Firestore docs created | Firestore bytes created | Storage objects created |
| ------------------------------ | ---------------------- | ----------------------- | ----------------------- |
| One small edit (S3)            | 26                     | 14 KB                   | 0                       |
| 50-edit burst (S4), total      | 24                     | —                       | 0                       |
| 2,000 elements + 5 images (S5) | 46                     | 2.7 MB                  | 5 (836 KB)              |
| 5,000 elements + 5 images (S5) | 58                     | 6.8 MB                  | 5 (836 KB)              |

No documents were deleted during these saves. Per small edit the 26 new documents are: 10 `boardScenes/chunkReferences/revisions`, 2 each of `chunks`, `readContexts`, `revisions`, `revisions/pages`, `uploads`, `uploads/pages`, `versions`, and 1 each of `importReceipts` and `noteRevisions`. "Bytes" is the JSON size of the document fields, an approximation of stored size.

### C. Correctness (round trip in a fresh context)

| Scenario                       | Result                                                                                                                                                                         |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| S1 create                      | pass (3/3)                                                                                                                                                                     |
| S2 open                        | pass (3/3)                                                                                                                                                                     |
| S3 single edit                 | pass                                                                                                                                                                           |
| S4 burst                       | pass                                                                                                                                                                           |
| S5 large (2k, 5k, with images) | pass (6/6, all image files present)                                                                                                                                            |
| S6 history restore             | pass (3/3)                                                                                                                                                                     |
| S7 collaboration               | **fail**: the fresh context loaded all 64 elements, but the guest tab showed 62. Both missing ids had been displayed in the guest tab and then disappeared ("seen then lost"). |

The S7 failure reproduced in 4 of the 5 collaboration runs made while building the harness (1 or 2 elements each time) and passed once. The owner's saved scene is always complete, so this is a live-view convergence problem in the guest tab, not data loss. It is a useful regression check for the new LWW collaboration.

Console errors seen by the app during the baseline (recorded per scenario as `errors`) were all handled HTTP 4xx/5xx responses from callables, mostly on a new board's first save: 400, 409 "Board bootstrap reservation changed" and 503 "Board history migration is in progress".

## 4. Things noticed while measuring

- **The working tree moves.** Other agents edit `apps/whiteboard/src` and rebuild `functions/lib` while they work. Measuring the working tree at the same moment gave 42,120 source lines and 2,957 functions instead of 35,699 and 2,413, because unfinished Phase 1 files were present. That is why the baseline uses `--ref aa5fa0b`. Use `--ref` with the rework's merge commit for the "after" run too.
- **Large saves are slow mostly because of call chains.** A 2,000-element save makes 38 callables (15 of them `boardAsset` for the images) and takes 16 s on the emulator.
- **An empty new board never reads "Synced".** It stays "Synced locally" until the first edit, even though its first cloud upload already ran. S1 therefore times the first save after one drawn rectangle.

## 5. Caveats

- **Emulator numbers are relative, not production latency.** The Functions emulator runs every function on this laptop, starts one worker process per function on first use (seconds each on Windows), and adds no network round trip. Production adds region latency to every callable and Firestore call, so call counts and bytes matter more than milliseconds. Compare old and new runs made on the same machine with the same harness.
- **Warm-up.** An unmeasured pass (s1, s6, s7 once) runs first so that cold function workers are not charged to the first measured scenario. Without it, s1's first save took 39 s instead of about 8 s.
- **Machine load.** Other agents ran builds and emulators on the same machine during the baseline. Medians of 3 repeats damp this, but single values can move by a second or more; s1 and s5 vary the most.
- **History status.** The "Synced" timing ignores the separate "history pending" indicator. Trailing history uploads show up in the settled time and in the call counts.
- **Generated content.** Large boards use simple generated shapes, not real drawings; payload sizes per element are lower than for hand-drawn freedraw strokes.
- **Bundle measurement** uses the app's own Vite config in `measure` mode; the production config differs only in the Firebase values injected at build time.
- **`any` and complexity** count production TypeScript under `apps/whiteboard/src`, `functions/src`, `packages/storage/src` and `packages/mcp/src`, excluding tests and `.d.ts`.

## 6. Keeping the harness valid after the rework

Implementation-specific assumptions live in three small adapters. Check them first if a scenario breaks on the new core:

| File                                                     | Assumes                                                                                                                                        | Likely to change?                   |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| `scripts/measure/runtime/adapters/editor.mjs`            | UI selectors (workspace "New board", create dialog, share dialog, history dialog test ids, sync-status attribute) and `window.__excalidrawAPI` | Only if the product surface changes |
| `scripts/measure/runtime/adapters/auth.mjs`              | Firebase Auth's IndexedDB persistence format                                                                                                   | No                                  |
| `scripts/measure/runtime/adapters/network-classes.mjs`   | Firebase emulator ports and URL shapes                                                                                                         | No                                  |
| `scripts/measure/runtime/adapters/backend-inventory.mjs` | Emulator REST: kindless all-documents query, GCS listing, RTDB root                                                                            | No                                  |

Nothing else in the harness knows about chunks, revisions, epochs or any other part of the current core.
