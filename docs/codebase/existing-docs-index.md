# Existing docs index

This is a classified index of every file under `docs/` that existed before `docs/codebase/`; the `docs/codebase/` folder is newly generated reference material and is not listed. Dates are the document's own date, or the date git first added it when the document has none. Status was judged on 2026-11-21 against the code at `fcddd8b`, then updated on 2026-11-22 after Phase 3 of the core rework deleted the v1 scene, history and collaboration core. Docs that describe that core now carry a one-line "Historical" or "Superseded" banner at the top (22 files).

**Bottom line:** 57 pre-rework files: 7 ADR files (two numbered 007, none numbered 001), 19 feature docs and their data files, 1 guide, 9 handoff files, 10 plans, 9 research notes, 1 security audit and the slideshow doc, plus the rework docs and ADR 008 added on branch `rework/simple-core` ([§ Rework](#docsrework-and-adr-008-added-2026-11-22)). Most are point-in-time records written by agents during implementation. The current docs a newcomer should start with are:

- `docs/codebase/README.md` and [ADR 008](../decisions/008-simple-board-core.md)
- `docs/rework/PROGRESS.md`
- `docs/slideshow.md`
- ADR 005 (live presentation role)
- `docs/features/board-behavior-contract-2026-10-04.md`

ADRs 003, 006 and both 007s are superseded by ADR 008; the chunked-board guide, the scene-maintenance and history handoffs and plans are historical.

Status key:

- **Current**: matches the shipped code.
- **Historical**: an accurate record of a past moment, superseded or not meant to be maintained.
- **Possibly stale**: written as living guidance, but parts now conflict with the code or later docs.

## Top level

| Path | Type | Date | Summary | Status |
| --- | --- | --- | --- | --- |
| `docs/slideshow.md` | feature | 2026-10-10 (updated 2026-10-20) | Slides as native frames tagged in `customData`; scene session, commands, thumbnails, speaker notes, MCP slideshow tool contracts; deployment limits | Current. Linked from `README.md:59`. |
| `docs/security-audit-2026-10-02.md` | report | 2026-10-02 | Audit of commit `134fba5`: high and medium findings with emulator reproductions (`tests/security-*.mjs`) | Historical. Finding 1 (public `boardShares` listing) is fixed (`firestore.rules:58-59`). The doc has no remediation tracker, so the status of the other findings is unknown. |

## `docs/decisions` (ADRs)

| Path | Type | Date | Summary | Status |
| --- | --- | --- | --- | --- |
| `002-storage-seam-and-local-indexeddb.md` | ADR | 2026-09-22 | `WorkspaceStore` interface with IndexedDB as the first adapter; future Tauri, React Native and cloud adapters | Current as a principle (`packages/storage`). It predates Firebase sync, so read it alongside ADR 006. No ADR 001 exists. |
| `003-image-access-and-soft-delete.md` | ADR | 2026-10-03 | Image bytes go through the `boardAsset` callable gateway; Storage rules deny direct reads; tokens revoked; soft-deleted assets retained | Superseded by ADR 008 for v2 boards (banner added); the `boardAsset` gateway was deleted in Phase 3. |
| `004-presentation-only-sharing.md` | ADR | 2026-10-09 | Publish audience slides as a separate snapshot | Historical. Marked superseded by ADR 005. |
| `005-live-presentation-sharing.md` | ADR | 2026-10-09 | `presentation` is a role over the live board, resolved alongside owner, editor and viewer | Current |
| `006-chunked-firestore-board-persistence.md` | ADR | 2026-10-10 | Boards stored as immutable Firestore chunks plus an atomically published revision manifest, to get past the 1 MiB document limit | Superseded by ADR 008 (banner added); code deleted in Phase 3. |
| `007-board-version-history-and-restore.md` | ADR | 2026-10-11 | Automatic complete-content history, offline outbox, 30-day retention, coordinated restore into a new "universe" (841 lines, includes a test plan) | Superseded by ADR 008 (banner added); code deleted in Phase 3. |
| `007-scene-maintenance-and-safe-garbage-collection.md` | ADR | 2026-10-20 | Phased repacking, tombstone compaction, orphan GC and retained versions, with fences and pins | Superseded by ADR 008 (banner added); code deleted in Phase 3. |

## `docs/features`

| Path | Type | Date | Summary | Status |
| --- | --- | --- | --- | --- |
| `additional-fonts.md` | feature | 2026-10-10 | 20 extra font families, idle background loading, offline and failed-download fallbacks | Current. Its test `tests/fonts.test.mjs` is not wired to any script. |
| `board-behavior-contract-2026-10-04.md` | feature (contract) | 2026-10-04 | Five behaviours the user confirmed: anonymous local boards, lazy sessions, live permission changes, close-and-reopen persistence, pending-close warning | Current. Enforced by `tests/board-behavior-contract.test.mjs`. |
| `board-behavior-contract-results-2026-10-04.json` | data | 2026-10-04 | `npm test` exit 0 with source SHA-256s, baseline `fdc41d5` | Historical evidence |
| `board-sharing-permissions.md` | feature | 2026-10-03 | Restricted means owner plus invitees; project inheritance and the "Via project" UI; who may change what | Possibly stale. Predates the Presentation role (ADR 005, 2026-10-09), which it never mentions. |
| `board-sharing-permissions.csv` | data | 2026-10-03 | Project × board access matrix and the effective role for each combination | Possibly stale (no presentation role) |
| `deployment-chunk-recovery.md` | feature | 2026-10-09 | Recovery from Vite preload errors after a Hosting release: reload at most once a minute, never reload an active editor | Current |
| `frame-reload-recovery-2026-10-05.md` | feature (fix note) | 2026-10-05 | Saved frames failed to reopen; loading switched from `convertToExcalidrawElements` to `restoreElements` | Historical (fixed in PR #4) |
| `full-regression-report-2026-10-04.md` | report | 2026-10-04 | 19 repaired browser suites pass; 13/13 `npm test` stages; how fixtures were repaired | Historical. Today's runner has 42 regression suites and 25+ stages; the README still quotes "19". |
| `full-regression-results-2026-10-04.json` | data | 2026-10-04 | Machine-readable results for the report above, with macOS absolute paths | Historical |
| `image-deployment-status.json` | data | 2026-10-02 | Bucket, CORS, gateway and billing snapshot for dev and prod (from `tests/image-deployment-status.py`) | Historical snapshot |
| `image-format-e2e-report.md` | report | 2026-10-04 | All nine image formats pass locally, on emulators and with the production bundle; "not deployed" at the time | Historical |
| `image-format-test-results.json` | data | 2026-10-04 | Per-format check results for 3 modes | Historical |
| `image-test-results.json` | data | 2026-10-03 | Local, emulator, dev-live and prod signed-in image checks | Historical |
| `image-upload-persistence.md` | feature | 2026-10-02 (updated 2026-10-04) | Captures Excalidraw `files`; uploads before committing references; private and shared Storage paths; deduplication | **Historical** (banner added 2026-11-22): describes the v1 core deleted in Phase 3. Images now live at `boards/{id}/files/*`. |
| `projects-and-bulk-download.md` | feature (requirements) | 2026-10-03 | Project menu (Share, Rename, Download, Archive, Delete), inheritance and ZIP download requirements | Possibly stale. Status says "production deployment pending", but the feature shipped in PR #1. |
| `projects-architecture.md` | feature (architecture) | 2026-10-03 (updated 2026-10-04) | Implemented architecture with a Mermaid diagram; `boardShares` as the shared scene path | Possibly stale. Describes branch `codex/first-class-projects` and the scene storage that came before chunked scenes. |
| `realtime-collaboration-architecture.md` | feature (architecture) | 2026-09-25 | RTDB delta and presence design, anonymous profiles, lazy collaboration, testing | **Historical** (banner added 2026-11-22): describes the v1 core deleted in Phase 3. See [realtime-collaboration.md](realtime-collaboration.md). |
| `sharing-boards-and-projects.md` | feature (spec) | 2026-09-22 (updated 2026-09-25) | Original sharing contract for a cloud `WorkspaceStore` adapter | Historical. It says "the current browser adapter is local-only". |
| `structured-diagrams-on-excalidraw.md` | feature (proposal) | 2026-09-22 (updated 2026-09-25) | Swim-lane, ER, sequence and object-model tools on top of Excalidraw | Never implemented. No matching code in `apps/whiteboard/src` or `packages`. Treat as a backlog idea. |

## `docs/guides`

| Path | Type | Date | Summary | Status |
| --- | --- | --- | --- | --- |
| `chunked-board-maintenance.md` | guide / runbook | 2026-10-22 | Why deletes don't shrink a board; layout repack vs tombstone compaction; how to run them | **Historical** (banner added 2026-11-22): describes the v1 core deleted in Phase 3. |

## `docs/handoffs`

| Path | Type | Date | Summary | Status |
| --- | --- | --- | --- | --- |
| `chunked-board-implementation-log.md` | handoff (log) | 2026-10-10 to 2026-10-11 | Multi-agent implementation log for ADR 006: ownership table and checkpoints | **Historical** (banner added 2026-11-22): describes the v1 core deleted in Phase 3. |
| `realtime-collaboration-and-lazy-collab.md` | handoff | 2026-09-26 (updated 2026-09-29) | What was built for lazy collaboration and sync optimisation, and the agreements with the user | **Historical** (banner added 2026-11-22): describes the v1 core deleted in Phase 3. |
| `resilient-collab-lifecycle-and-compaction.md` | handoff (spec) | 2026-10-02 | Spec for server-side room compaction, monotonic version guards and zero-loss teardown | **Historical** (banner added 2026-11-22): describes the v1 core deleted in Phase 3. |
| `scene-maintenance-implementation-log.md` | handoff (log) | 2026-10-20 to 2026-10-23 | Phase checklist, reviews, production release on 2026-10-22, follow-up deploy on 2026-10-23 | **Historical** (banner added 2026-11-22): describes the v1 core deleted in Phase 3. |
| `scene-maintenance-reader-writer-matrix.md` | handoff (inventory) | 2026-10-22 | Every reader and writer of `boardScenes/{boardId}`, with pin and fence status (Phase 0) | **Historical** (banner added 2026-11-22): describes the v1 core deleted in Phase 3. |
| `scene-maintenance-dev-canary-…07a590cd….json` | data | 2026-10-22 | Synthetic dev canary: orphan collected and verified (epoch 3) | Historical evidence |
| `scene-maintenance-dev-canary-…2504c7e8….json` | data | 2026-10-22 | Same, epoch 2 | Historical evidence |
| `scene-maintenance-dev-canary-…655d4874….json` | data | 2026-10-22 | Same, epoch 2 | Historical evidence |
| `scene-maintenance-tombstone-dev-canary-2026-10-21.json` | data | 2026-10-21 | `compactAbandonedCollaborationRoom` canary with the flag on in dev: passed | Historical evidence |

## `docs/plans`

| Path | Type | Date | Summary | Status |
| --- | --- | --- | --- | --- |
| `board-history-adr-audit-2026-10-11.md` | plan (audit) | 2026-10-11 | One conflict and nine ambiguities in the history ADR, all resolved the same day | **Historical** (banner added 2026-11-22): describes the v1 core deleted in Phase 3. |
| `board-history-dev-deployment-2026-10-12.md` | plan (deploy record) | 2026-10-12 | History deployed to `open-excalidraw-dev-2` only: 20 functions, 70 access mirrors refreshed | **Historical** (banner added 2026-11-22): describes the v1 core deleted in Phase 3. |
| `board-history-divergence-e2e.md` | plan (test design) | 2026-10-19 | Offline-divergence E2E scenario and its independent oracles; emulator vs explicit dev-live run | **Historical** (banner added 2026-11-22): describes the v1 core deleted in Phase 3. Its suite `tests/board-history-divergence-ui.test.mjs` was deleted in `d698374`. |
| `board-history-e2e-coverage-2026-10-12.md` | report | 2026-10-12 | Audit of the ADR's 64 named cases, with execution evidence | **Historical** (banner added 2026-11-22): describes the v1 core deleted in Phase 3. |
| `board-history-e2e-report-2026-10-12.md` | report | 2026-10-12 | Puppeteer evidence; the dev `boardHistory` endpoint returned 404 then | **Historical** (banner added 2026-11-22): describes the v1 core deleted in Phase 3. |
| `board-history-implementation-log.md` | handoff (log) | 2026-10-11 to 2026-10-19 | Implementation log for history; macOS Codex worktree paths | **Historical** (banner added 2026-11-22): describes the v1 core deleted in Phase 3. |
| `dev-cost-guardrails.md` | plan (policy) | 2026-10-02 | Dev billing budget facts; no Firestore liveness; RTDB-only presence | Current as policy. Re-check the billing state before relying on it. |
| `resilient-collab-deployment-order.md` | runbook | 2026-10-02 | Deploy functions, run `backfill:access`, then rules, then the client | **Historical** (banner added 2026-11-22): describes the v1 core deleted in Phase 3. |
| `resilient-collab-implementation-plan.md` | plan | 2026-10-02 | Fresh-load comparison, compaction, user-scoped undo plan | **Historical** (banner added 2026-11-22): describes the v1 core deleted in Phase 3. |
| `slideshow-implementation-plan.md` | plan | 2026-10-07 | Slide product contract; "proposed; implementation has not started" | Historical (implemented in PRs #6, #5 and #12) |

## `docs/research`

| Path | Type | Date | Summary | Status |
| --- | --- | --- | --- | --- |
| `collaboration-liveness-patterns.md` | research | 2026-10-01 | Public evidence on Docs and Excalidraw+ presence; keep durable state separate from presence | Current reference |
| `industry-collaboration-liveness.md` | research | 2026-10-01 | Transport-owned liveness; no Firestore heartbeat | Current reference |
| `firebase-region-and-data-locality.md` | research | 2026-10-02 | `asia-south1` support for 2nd-gen functions, Firestore and Storage | Current reference. Prod functions use `asia-south1` (Firestore) and `asia-southeast1` (RTDB and sync access). |
| `excalidraw-plus-presentations-2026-10-06.md` | research | 2026-10-06 | First-party Excalidraw+ presentation capabilities | Historical reference |
| `slideshow-architecture-2026-10-06.md` | research | 2026-10-06 | Proposed frame-based slides design | Historical (its banner says the 2026-10-07 plan supersedes it) |
| `excalidraw-sidebar-customization-2026-10-08.md` | research | 2026-10-08 | Public sidebar APIs in Excalidraw 0.18.1; recommends a Slides tab in the default sidebar | Historical (implemented in PR #5; the probe is `tests/sidebar-customization-probe.mjs`) |
| `sharing-flow-audit-2026-10-09.md` | research (audit) | 2026-10-09 | Diagnosed the slow, flickering share flow | Historical (its banner says ADR 005 fixed it) |
| `large-board-storage.md` | research | 2026-10-10 | Recommended Cloud Storage snapshots plus deltas | Historical (banner added). ADR 006 chose Firestore chunks; ADR 008 later moved to whole-scene Storage objects, close to this recommendation. |
| `version-history-feasibility.md` | research | 2026-10-02 (banner added 2026-10-19) | Checkpoint-based history design | Historical (banner updated). Superseded by ADR 007, then ADR 008. |

## `docs/rework` and ADR 008 (added 2026-11-22)

| Path | Type | Summary | Status |
| --- | --- | --- | --- |
| `decisions/008-simple-board-core.md` | ADR | The simple core: scene head + immutable objects, server checkpoints, lazy LWW room, `BoardSession` seam; implementation status and behaviour changes in §5 | Current |
| `rework/PROGRESS.md` | log | Phases, commits, working rules, paused state and resume steps | Current (owned by the orchestrator) |
| `rework/phase3-plan.md` | plan | Deletion steps and the deploy order | Current for the deploy order |
| `rework/v2-backend.md` | design + results | Functions, rules, migration, revocation triggers; Phase 2 sections marked | Current |
| `rework/v2-client.md` | design + results | Board-core modules, behaviour contract coverage, deviations | Current |
| `rework/v2-integration.md` | design + results | Editor wiring, scene readers, E2E scenarios, metrics, known gaps; Phase 3 client changes in §9 | Current |
| `rework/phase1-editor-split.md` | record | The editor split behind `useBoardPersistence`; v1 sub-hooks marked deleted | Historical in part |
| `rework/bug-ledger.md` | ledger | 94 fixed bugs, the 52-item contract, and where each is tested after Phase 3 | Current |
| `rework/security-fixes.md` | record | C1–C5, #11, #13 with deploy notes | Current |
| `rework/ci-and-test-baseline.md` | record | Current suites and CI (§0); the Phase 0d baseline (§1–4) | Current §0, historical §1–4 |
| `rework/baseline-metrics.md`, `rework/metrics/*` | data | v1 baseline and later measurements | Historical evidence |

## Project timeline

Built from `git log` (49 commits, 2026-09-22 to 2026-10-23) and document dates. `main` has had no commits since 2026-10-23; the rework branch adds the 2026-11-22 work.

| Date | Milestone |
| --- | --- |
| 2026-09-22 | `v1` and `v2` commits: Excalidraw app with MCP bridge; ADR 002 storage seam; sharing and structured-diagram specs |
| 2026-09-23 | Firebase Auth and workspace sync, durable IndexedDB sync outbox, sync hardening (12 commits) |
| 2026-09-25 | Real-time multi-user collaboration over RTDB, plus the first E2E collaboration suite and architecture doc |
| 2026-09-29 | Firebase as single source of truth; App Check with reCAPTCHA Enterprise; MCP expanded to 25 tools with live E2E |
| 2026-10-02 | Resilient collaboration lifecycle and compaction (`134fba5`); security audit; image upload persistence; dev cost guardrails |
| 2026-10-03 | First-class projects with inherited sharing and bulk download (PR #1); image gateway ADR 003 |
| 2026-10-04 | Image upload support merged (PR #3); unified `npm test` runner; full regression report; board behaviour contract |
| 2026-10-05 | Persisted frame reload fix (PR #4) |
| 2026-10-06 to 10-09 | Slideshow and sidebar research; ADR 004, then ADR 005 (live Presentation role); sharing-flow audit |
| 2026-10-10 | Slides and presenter notes (PR #6); shared sidebar, Present access and MCP slideshow tools (PR #5); app icons and worktree setup (PR #7); searchable fonts (PR #8) |
| 2026-10-11 | Chunked Firestore persistence (PR #9, `4cd058e`, pinned as the "legacy functions" test baseline); history ADR 007 drafted and audited |
| 2026-10-12 | Board history deployed to dev only; E2E coverage reports |
| 2026-10-19 | Board version history and restore (PR #10) |
| 2026-10-20 | Regression stabilisation (PR #11); convert selected frames to slides (PR #12); scene-maintenance ADR 007 |
| 2026-10-21 | Scene-maintenance Phase 5 dev canaries (GC and tombstone compaction) |
| 2026-10-22 | Safe maintenance and repacking of large scenes (PR #13); production rollout recorded (PR #14) |
| 2026-10-23 | Board history and collaboration regression fixes (PR #15); follow-up production rollout (PR #16), the last commit |
| 2026-11-21 | Codebase docs written (`docs/codebase`, at `fcddd8b`) |
| 2026-11-22 | Core rework on branch `rework/simple-core` (not deployed): security fixes C1–C5, editor split (Phase 1), simple core v2 (Phase 2), v1 core deleted (Phase 3: `69bfa2c`, `eb8c8c1`, `d698374`), fixes `ca0c937`, `cbee537`; v1-era docs marked historical |
