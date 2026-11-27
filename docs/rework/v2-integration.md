# v2 board core wired into the app

Part of the [core rework](PROGRESS.md). The [v2 client](v2-client.md) (`features/board-core`) and the [v2 backend](v2-backend.md) (`functions/src/v2`, merged rules) run behind the editor's persistence boundary from [Phase 1](phase1-editor-split.md).

> **Status after Phase 3 (2026-11-22).** v2 is the only core. The build flag `VITE_BOARD_CORE`, `core-flag.ts`, the v1 hook, the v1 Vite on port 5191, the rollout gate and its "board was upgraded — Reload" notice, the legacy `sceneService` adapter (`installV2SceneService`) and the viewer's legacy-read fallback are deleted (`69bfa2c`, `eb8c8c1`). §1–§5 below describe the current wiring; where Phase 2 text describes something Phase 3 removed, it says so. §9 lists the Phase 3 client changes.

## 1. The boundary (formerly the flag)

During Phase 2, `VITE_BOARD_CORE=v1|v2` picked the core at build time. Since Phase 3 there is one hook: `useBoardPersistence` in `features/editor/persistence/use-board-persistence.ts` is the former v2 hook, with an explicit `BoardPersistence` interface. The editor route calls nothing else for persistence.

```mermaid
flowchart TD
  BE["routes/board-editor.tsx"] --> P["useBoardPersistence<br/>(persistence/use-board-persistence.ts)"]
  P --> ACC["v2/board-access.ts<br/>role, metadata, lazy migration"]
  P --> BS["useBoardSession → BoardSession<br/>(features/board-core)"]
  P --> AD["v2/scene-adapter.ts<br/>onChange ↔ saveLocal, remote$ → Excalidraw (NEVER)"]
  P --> HS["v2/history-source.ts → HistoryDialog"]
  R["thumbnails, export, presentation,<br/>share reader, Make a copy"] --> SR["scenes/scene-reader.ts (facade)"]
  SR --> SR2["scenes/scene-reader-v2.ts"] --> BC["board-core/scene-reader-core.ts"]
```

## 2. The editor (`features/editor/persistence/`)

| File                          | Job                                                                                                                                                                                                                          |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `use-board-persistence.ts`    | The `BoardPersistence` boundary (Phase 2 name: `v2/use-board-persistence-v2.ts`). Composes access, session, adapter, room, history, rename, import, MCP bridge members.                                                      |
| `board-access.ts`             | Before a session exists: who may open the board, in which role, with which metadata (workspace store + `boardShares`/`projectShares` views), local-only vs cloud, deleted project. `prepareV2Scene` runs the lazy migration. |
| `policy-role.ts`              | Effective role (strongest of direct and inherited grants), the same rules as `sharing-service.policyRole`, without Firebase imports so it is unit-testable.                                                                  |
| `scene-adapter.ts`            | Excalidraw `onChange` → `session.saveLocal`; `remote$`, restore and undo resets → the Excalidraw API with `captureUpdate: NEVER`. Framework-free.                                                                            |
| `history-source.ts`           | `BoardHistory` → the existing `HistoryDialog` contract (`HistorySource`).                                                                                                                                                    |
| `status-map.ts`               | `SyncStatus` → the existing status labels and the close warning.                                                                                                                                                             |

### Behaviour

- **Open.** `resolveV2BoardAccess` → `prepareV2Scene` → `useBoardSession` loads the head plus pending local edits → `initialData` (through `restoreElements`, B04). Nothing is written on open (B02); the only exception is the lazy migration below.
- **Lazy migration.** When `sceneHeads/{id}` is missing, owners and editors call `migrateBoardToV2` before the session starts. That covers legacy boards and brand-new boards (the rules refuse a head the client creates itself). `createProjectBoard` no longer creates a `boardScenes` document; the v1 workspace sync of a v1 client still does for private boards. The migration also flattens the legacy note snapshot into `slideNotes/{id}/notes/*`, and on the first v2 open on a device unsynced v1 local edits are imported (§7). For a new private board the workspace metadata is flushed first (`workspaceApi.ensureBoardInCloud`), so the server binds the head to the real owner and project (B20). Viewers migrate boards that have legacy content too (any reader may; the server only converts what exists). *Phase 3:* there is no client legacy reader any more; a viewer whose migration fails gets "Could not load board", and no v1 client exists to create legacy content.
- **Edits.** `onChange` publishes slides and the MCP mirror, absorbs everything before the first real interaction (B02, B65), turns elements that vanished after an interaction into versioned tombstones (B01), and calls `saveLocal`. The session bumps deletions and resurrections (B36) and sends the bump back as a `local-bump` update, which the adapter applies.
- **Remote.** Updates are merged LWW into the canvas with `captureUpdate: NEVER` (B41). The appState from a head never overwrites the viewer's theme. A guard holds until the next animation frame (B34); when it ends, the adapter re-offers the canvas to `saveLocal`, so an edit made inside the guard window is not lost (the session ignores echoes). Updates are queued while Excalidraw is not mounted yet, and while the user is mid-gesture (drawing, dragging, resizing, typing): an `updateScene` at that moment drops Excalidraw's in-progress element. The merged array is kept in fractional-index order, so Excalidraw does not re-index and re-version elements differently on each client.
- **Status.** `saved-locally`/`saving` → "Saving"; `synced` → "Synced"; `offline`/`reconnecting` with pending → "Synced locally"; `error`/`blocked` → "Sync failed"; `conflict` → "Conflict"; local-only → "Synced locally". The close warning is `status.pending` (plus error/conflict) and fires for local-only boards only while a device write is in flight (contract 44; changed after `4e903c4`). `edits.flush()` → `session.flush()` (leave guard, `pagehide`).
- **Undo.** Cleared on `undoReset$` (disconnect, offline), restore, board switch and unmount (B62). Remote applies never enter it.
- **Collaboration.** The live room runs for shared boards only (private boards have no RTDB access mirror; `collaboration: false`). Presence avatars come from `room.peers$` and cursors from Excalidraw `collaborators`, with `room.setCursor` on pointer moves. The collaboration banner shows for 700 ms when a second person joins after at least 1 s solo (never for a solo user, B55). In v2 the banner is informational: the canvas stays editable (`board-canvas.tsx`), because v2 merges by LWW at any time and freezing the canvas dropped strokes that were in progress. **Spectator cap (v1 parity):** editing sessions (`canEdit: true`, since `4e903c4`) ranked after the first 10 by server join time (`rooms/{id}/sessions`, ties by session id) are spectators (`room.spectator$`): view mode, the "Viewing mode (Room at editor capacity)" banner, no element writes, no presence (no avatar); they become editors when a slot frees. DEV/emulator builds read a lower cap from `localStorage["board-core:max-live-editors"]` (tests only).
- **Roles.** Viewers and the "View only" header; owners and editors edit. Present-role recipients get `PresentationView`, which is fed live by `sharingService.subscribeToSharedBoard` over the v2-aware share reader. A deleted project gives a read-only "Project deleted" view (B73). Access changes re-resolve the role live: since `4e903c4` the editor watches `boardShareViews/{id}`, the caller's `members/{email}`, the inherited `projectShareViews/{pid}` and its member record, and the `workspace-changed` event, debounced 250 ms; an unchanged result is a no-op, lost access unmounts cleanly, and a restored project re-creates the session (B72, B73). A denied tab polls every 4 s, so a later grant opens the board. If the owner's share-policy read times out, the owner's copy opens (`policyUnavailable`, no live room) and the policy is retried every 15 s (B70). Sharing a board while it is open restarts the session with the live room (B94); the canvas is merged, not remounted.
- **History.** List and preview never write (B26). Previews show the version's speaker notes, and a restore writes them back (v1 parity). The first entry is a synthetic "Current version". Restore is `history.restore` → the result is applied with NEVER → undo is cleared → the dialog waits until the restore is durable. The blocking restoration modal shows only for the initiator while saving; collaborators just receive the new revision. There is no data-loss prompt, because pending edits merge by LWW instead of being discarded.
- **Rename.** Owner: `workspaceApi.renameBoard` (the v2 workspace sync writes the name to the metadata document; no legacy history outbox entry), plus the share policy's `boardName` for shared boards. Editor: the `renameBoardV2` callable writes the owner's metadata document and `boardShares.boardName` with v1's authorization (owner or editor via `authorizeScene`), so it does not depend on the v1 client-update rule for `boardShares`.
- **MCP bridge, import.** These keep the same `bridge` and `imports` members. Import uses `replaceSceneTransform` and saves with reason `import` (B05). `publishToShareIfPrivate` is a no-op, because v2 has one scene location (B94).

## 3. Scene readers and workspace

| Reader / writer | Behaviour | Where |
| --- | --- | --- |
| Share reader (`getSharedBoard`, `subscribeToSharedBoard`, presentation) | Reads the policy views and the v2 head (`loadV2Scene`); `subscribeToSharedBoard` listens to `sceneHeads/{id}` and the policy views. *Phase 2 used a v2 adapter installed into the legacy `sceneService` (`installV2SceneService`); deleted in Phase 3* | `sharing/sharing-service.ts`, `scenes/scene-reader-v2.ts` |
| Facade for everything else | `sceneReader.load(boardId)` (v2 head only since Phase 3); `sceneReader.seedNewBoard` (first head of a new board, B20) | `scenes/scene-reader.ts` |
| Workspace thumbnails | Always read the committed head (the workspace store holds no v2 scene) | `workspace/board-preview.tsx` |
| Bulk export | Head plus this device's pending v2 edits, merged LWW. A board without a head or local record is migrated first (else the legacy local scene, else an empty scene); a missing cloud image fails the board retryably (B80, `4e903c4`) | `workspace/export-boards.ts` (`capture`) |
| Presentation page | `subscribeToSharedBoard` → v2 head listener → v2 read | `routes/presentation.tsx` |
| Make a copy | Create board → `ensureBoardInCloud` → `seedNewBoard` | `editor/use-make-copy.ts` |
| Slide data ops (MCP `get_slides`, previews) | Work on the editor/presentation scene snapshot | — |
| Workspace sync | Metadata only (name included, never `scene`/`sceneId`, which the rules refuse). No history hydration, cloud-scene or sync-status subscriptions since Phase 3 | `workspace/workspace-api.ts` |
| Board creation, delete | `createProjectBoard` writes no legacy `boardScenes` doc. The first head comes from `migrateBoardToV2` on first open | `functions/src/project-access.ts` |
| Speaker notes | `slideNotes` callable, `slideNotes/{board}/notes/*` (authoritative). Version notes: `slideNotes/{board}/versions/{revision}` (checkpoint trigger; migration copies legacy snapshots); local-only boards keep a note log. See §7 | `functions/src/slide-notes.ts`, `functions/src/v2/notes.ts` |

**Rollout gate in v1** (Phase 2 only, deleted in Phase 3): `features/editor/board-upgrade.ts` showed "This board was upgraded — Reload" to v1 tabs whose legacy writes the gate refused. With no v1 client and no legacy callables, both sides are gone.

**Changes inside `features/board-core`** (found by the E2E):

- `merge.ts` `VersionGuard.normalize` no longer bumps a **strictly older** local copy. That copy is a stale render, not an undo. Bumping it resurrected elements that a peer or a restore had deleted.
- `v2-board-session.ts`: after our own commit, the committed appState becomes the persisted baseline. Before this, a collaborator's later background change was never adopted. A failed reconnect re-read is now retried with backoff.

## 4. Running v2 locally against emulators

```sh
# one shot: emulators + Vite (5190) + E2E, then stop
node tests/v2-wire/run-e2e.mjs                 # add --only=create,live ... or --keep

# or by hand (Git Bash), two terminals:
bash tests/v2-wire/emulators.sh                # auth/firestore/rtdb/storage/functions on 9900-9999
pnpm --filter @agentic-whiteboard/whiteboard exec vite --mode v2 --host 127.0.0.1 --port 5190 --strictPort
node tests/v2-wire/e2e.mjs

# unit tests (no emulators)
pnpm test:v2-wire                              # scene-adapter + boundary

# measurement harness (the current tree; measure v1 from history with --ref aa5fa0b)
node scripts/measure/run.mjs --label <name>
```

Since Phase 3 there is no second (v1) Vite on 5191: the `legacy`, `notes` and `v1draft` scenarios seed v1 data with admin writes (`tests/v2-wire/legacy-fixture.mjs`), and the harness's `--core`/`--mode` options are gone.

- `apps/whiteboard/.env.v2`: Vite mode `v2` (emulator settings only; the name is historical), emulator ports 9910–9950. The MCP bridge points at 9999, where nothing listens.
- `v2.firebase.json`: hub 9900, auth 9910, Firestore 9920/9921, RTDB 9930, Storage 9940, functions 9950. It uses the real `firestore.rules`, `storage.rules`, `database.rules.json` and `functions/` (`lib` as committed).
- **Project id:** the project id is `demo-image-persistence`, because `functions/.env.demo-image-persistence` supplies the function params (regions, App Check off) and `functions/**` was outside this change.
- **Windows:** use Android Studio's JBR (Java 21+), with its `bin` first on PATH in `/c/...` form, not `C:/...` (in Git Bash the colon breaks PATH). Leave `JAVA_TOOL_OPTIONS` unset and keep a private `TMP`/`TEMP` (`.system_generated/tmp-wire`).
- **After editing a stateful module, restart Vite** (for example `workspace-api.ts`). HMR then serves the app a `?t=` copy, while `page.evaluate(import('/src/...'))` in tests gets a second instance with its own state.

## 5. Test results

*Phase 2 results (2026-11-22, with both cores). Rows that mention the v1 tab, the v1 Vite (5191), the rollout-gate notice or the v1 regression suites describe the Phase 2 setup; Phase 3 results are in §9 and [ci-and-test-baseline.md](ci-and-test-baseline.md#0-current-state-after-phase-3-2026-11-22).*

### Unit (`tests/v2-wire`, tsx `--test`)

| Suite                                                                                                                                                                                                      | Result   |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| `scene-adapter.test.ts`: real `BoardSession` over the in-memory backend + fake Excalidraw API                                                                                                              | 11/11    |
| `boundary.test.ts`: flag default, status mapping, close warning, role arithmetic, rollout-gate error, history source (list/preview/restore), whole-scene writer (binding, images, denial), reconnect retry | 10/10    |
| Regression: `tests/v2-client/*` (merge 10, cloud store 13, session 10) after the board-core changes                                                                                                        | 33/33    |
| Regression: `tests/editor/*` (H1, H2, M1, M2), `remote-scene-autosave`, `import-scene`, `board-loading`, `scene-signature`                                                                                 | all pass |
| `tsc -b` (whiteboard), `eslint` on changed files                                                                                                                                                           | clean    |

### Browser E2E (`tests/v2-wire/e2e.mjs`, puppeteer-core, up to 4 contexts)

| Scenario                                                                                                                                                               | Contract             | Result |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- | ------ |
| create: create board, draw, reload persists; open writes nothing; first head bound to owner/project                                                                    | B02, B04, B20        | pass   |
| flash: delete all + reload shows an empty canvas in every rendered frame; no close prompt                                                                              | B01, 1–3             | pass   |
| live: owner + signed-in editor + anonymous link guest edit both ways and converge; avatars list two peers, never self                                                  | 22, 30, 33           | pass   |
| guest20: after 20 owner edits (creates + moves) the guest's live set equals the owner's and the persisted head, without reload (the old-core guest bug)                | 29, 30               | pass   |
| undo-remote: owner undo removes only the owner's element; the deletion and the redo (resurrection) reach the guest                                                     | 22, 23, B41          | pass   |
| offline: CDP offline edit + concurrent online edit; reconnect merges, both persisted, both peers see both                                                              | 9, 11, 13, 39        | pass   |
| history: list, preview (writes nothing), restore while a collaborator's offline edit is in flight → restored version + that edit, persisted; undo cleared              | 18, 20, 25           | pass   |
| image: upload persists, hydrates after reload, appears in a named version's preview                                                                                    | 46, 50, B30          | pass   |
| thumb: workspace thumbnail renders the v2 head                                                                                                                         | —                    | pass   |
| export: bulk export reads v2 boards                                                                                                                                    | —                    | pass   |
| present: Present-role page renders slide 1 and re-renders after an owner edit (live via head)                                                                          | —                    | pass   |
| copy: Make a copy writes the first head of a new board, which opens with the same content                                                                              | 14                   | pass   |
| legacy: board created and synced by the v1 core migrates on first v2 open (`reason: migrate`, owner bound), round-trips edits; the v1 tab then shows the reload notice | ADR §3, rollout gate | pass   |
| rename: a signed-in link editor renames the shared board in the header; owner metadata doc and share policy updated; name kept after reload | v1 parity | pass |
| spectator: with a test cap of 2, the third session gets the spectator banner and view mode, has no avatar, still sees live edits; it can edit once a slot frees | v1 parity | pass |
| notes: on a migrated v1 board (legacy head kept), a speaker note saves to the cloud, survives reload, reaches a collaborator; a named version's preview shows its notes, the current entry the newer note; restoring the version restores its note for both | v1 parity | pass |
| v1draft: unsynced v1 local edits (owned board: v1 history outbox; shared board: v1 shared draft) are merged and saved on the first v2 open, and not re-imported after a later deletion | v1 parity | pass |
| projectboard: `createProjectBoard` leaves no `boardScenes` doc; a v1 client opens the board, bootstraps its legacy head lazily, saves, reloads | v1 compatibility | pass |
| exportlegacy (added in `4e903c4`): bulk export of a never-opened legacy board migrates it (`reason: migrate`) and exports its content; a board without content exports an empty scene; no failures | export | pass |

**Parity runs (19 scenarios):** 19/19 against a persistent stack, then through `run-e2e.mjs` (19/19, 0 page errors). `run-e2e.mjs` now waits for the E2E asynchronously: with `spawnSync` it stopped draining the emulators' stdout, and on Windows the Firebase CLI (and the auth emulator in it) froze once the pipe buffer filled, which made long runs fail with `fetch failed`.

**Final runs: 13/13** in three consecutive full runs, plus a fresh-stack run through `run-e2e.mjs`. Three earlier 12/12 runs (before the legacy scenario existed) also passed. 0 page errors in all of them. The expected legacy-write errors of the v1 tab after migration are filtered.

**The Phase 1 smoke also passes on v2** (`tests/editor/browser-smoke.mjs` pointed at Vite 5190): 10/10 steps. That covers the MCP bridge (publish, `add_elements`, throwing and unknown operations), share as link editor, guest edits, B41, the history dialog, and `.excalidraw` import plus reload (B05). **The same smoke passes on v1** against the merged rules and functions (Vite 5191): 10/10.

All waits are condition waits. Fixed sleeps remain only after an undo click, where the check is that nothing changes.

## 6. Metrics (v1 baseline vs v2)

Same harness, same emulator setup and machine. v1 = `baseline-2026-11-22.json`, measured on `aa5fa0b` (old core). v2 = `v2-2026-11-22.json`, measured on the working tree with `--core v2`. Runtime values are medians of 3.

| Metric                                               | v1 (baseline)          | v2                                                                               | Change                                         |
| ---------------------------------------------------- | ---------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------- |
| S1 create board → canvas ready                       | 1634 ms                | 1191 ms                                                                          | −27%                                           |
| S1 create → first save settled                       | 12.4 s                 | 1.8 s                                                                            | 7× faster                                      |
| S1 callables (whole flow)                            | 42                     | 4 (`listSharedProjects` ×3 is workspace UI; `migrateBoardToV2` ×1 per new board) | −90%                                           |
| S2 cold open, 300 elements                           | 1924 ms                | 840 ms                                                                           | −56%                                           |
| S2 cold open, bytes down                             | 223.7 KB               | 36.0 KB                                                                          | −84%                                           |
| S2 warm reload                                       | 1229 ms                | 609 ms                                                                           | −50%                                           |
| S3 single edit → settled ("Synced", network quiet)   | 3474 ms                | 491 ms                                                                           | 7× faster                                      |
| S3 callables per edit                                | 22                     | 0                                                                                | —                                              |
| S3 bytes up per edit                                 | 12.2 KB                | 2.0 KB                                                                           | −84%                                           |
| S3 Firestore docs created per edit                   | 26                     | 0 (one head update, one Storage object)                                          | —                                              |
| S4 burst of 50 edits: callables / bytes up / settled | 21 / 91.7 KB / 4062 ms | 0 / 6.8 KB / 363 ms                                                              | —                                              |
| S5 2k elements (+5 images): save settled / bytes up  | 15.7 s / 4.61 MB       | 1.0 s / 865 KB                                                                   | 15× faster, −81%                               |
| S5 5k elements (+5 images): save settled / bytes up  | 18.8 s / 9.90 MB       | 1.1 s / 931 KB                                                                   | 16× faster, −91%                               |
| S5 5k cold open / bytes down                         | 3635 ms / 4.33 MB      | 1978 ms / 978 KB                                                                 | −46% / −77%                                    |
| S6 history: open / preview newest / restore          | 170 / 589 / 1085 ms    | 95 / 101 / 137 ms                                                                | —                                              |
| S7 collab latency p50 / p95                          | 23 / 51 ms             | < 0 (the element reaches the peer during the stroke, before mouse-up)            | —                                              |
| S7 RTDB bytes sent per edit                          | 2.2 KB                 | 2.9 KB                                                                           | +32% (full element records during the gesture) |
| Correctness round trip (S1–S7, fresh context)        | pass                   | pass                                                                             | —                                              |

Notes:

- **"Edit → Synced" reads `n/a` for v2.** v2 shows "Saving" during the gesture, before the harness's `since` mark (see Requests). "Settled" is the harness's own end-of-save measure, and in v1 it equalled "Synced" in every scenario. That makes it the comparable number.
- **Static metrics.** v2 static metrics measured in Phase 2 (45.2k source lines, rules 20.5 / 61.6 / 8.3 KB) included both cores and the rollout gate. Phase 3 removed the v1 core (rules now about 12 / 18 / 7 KB for Firestore / RTDB / Storage); the re-measurement is recorded separately in `docs/rework/metrics/`.
- **Reproducing v1.** v1 runs stay as before: `--core` defaults to `v1`, and v1 builds get no extra environment.

## 7. Known gaps

### Closed (v1 parity work)

| Gap | What v2 does now | Where | Tests |
| --- | --- | --- | --- |
| Speaker notes on boards with a legacy `boardScenes` head | The `slideNotes` callable ignores the legacy head once `sceneHeads/{id}` exists: no generation/fence, no legacy snapshot or version publication; receipts under `slideNotes/{id}/receipts`. Notes written under v2 carry `v2: true`. `migrateBoardToV2` flattens the legacy note snapshot into `slideNotes/{id}/notes/*` (idempotent; the snapshot still backs reads if that fails). The client never touches the v1 local history store for notes in v2 (`slide-notes.tsx`, `copySlideNotes`). | `functions/src/slide-notes.ts`, `functions/src/v2/notes.ts`, `functions/src/v2/migrate.ts`, `slides/slide-notes.tsx`, `slides/notes-store.ts` | backend `notes-parity` 1–2; E2E `notes` |
| History previews show no notes | The checkpoint trigger stores the notes of every version it keeps (`slideNotes/{id}/versions/{revision}`, written before the version doc); migrated versions link their legacy snapshot. `slideNotes` gained `list` (current notes) and `version` operations. Local-only boards keep a per-slide note log (`agentic-whiteboard:slide-note-log`). Restore writes the version's notes back, like v1. | `functions/src/v2/checkpoint-trigger.ts`, `v2/history-source.ts`, `slides/notes-store.ts` | backend `notes-parity` 3; `boundary.test.ts`; E2E `notes` |
| Rename by a non-owner editor | `renameBoardV2` callable (owner or editor, as v1's `updateBoardContent`): owner's metadata doc + `boardShares.boardName`. Owners keep the workspace path; under v2 their renames no longer create legacy history outbox entries (`skipOutbox`). | `functions/src/v2/rename.ts`, `use-board-persistence-v2.ts`, `workspace-api.ts`, `packages/storage/src/board-history.ts` | backend `notes-parity` 4; E2E `rename` |
| Spectator cap | Live editor cap of 10 by server join time, banner, view mode, no writes or presence; promotion when a slot frees. | `board-core/live-room.ts`, `v2-board-session.ts`, `use-board-persistence-v2.ts` | `tests/v2-client/parity.test.ts`; E2E `spectator` |
| Unsynced v1 local drafts of cloud boards | On the first v2 open on a device (no v2 local record), owners/editors merge unsynced v1 edits LWW on top of the cloud scene and save them: shared-board drafts (`agentic-whiteboard:shared-drafts`) and owned boards whose v1 history outbox has an unacknowledged scene change. Synced v1 copies are never merged. v1 data is only read. | `v2/legacy-draft.ts`, `v2-board-session.ts` (`legacyLocalScene`) | `parity.test.ts`, `boundary.test.ts`; E2E `v1draft` |
| `createProjectBoard` creates `boardScenes` | It no longer does. v1 clients bootstrap lazily (`ensureBoardScene` from the shared-board loader and on the first commit); v2 creates the first head on first open. | `functions/src/project-access.ts` | E2E `projectboard` (v1 client round trip) |
| Viewers of unmigrated boards | `migrateBoardToV2` needs read access only; viewers migrate on open and use the legacy reader only as a last resort. | `functions/src/v2/migrate.ts`, `v2/board-access.ts` | backend `notes-parity` 1; `migration.test.mjs` |
| Measure harness "edit → Synced" n/a for v2 | A "Saving"/"Synced locally" status already in force at `since` counts as having left "Synced"; the measure is still since → last "Synced" for both cores. | `scripts/measure/runtime/observe.mjs` | — (not re-measured) |

### Still open

*Updated after Phase 3.*

- **Notes edited by others while open** reach an open notes editor through its 15 s poll (as in v1) or a reload; notes are not live-streamed.
- **Version notes of versions kept before the notes change** are empty (no snapshot was taken).
- **Spectator rank after a reconnect:** a rejoin writes a new server join time, so a reconnecting editor can lose its slot to a spectator (v1 kept the tab's original join time). Viewer sessions no longer count toward the cap (`4e903c4`).
- **v1 drafts on devices that already opened the board under v2** before the import existed are not imported (the v2 local record exists).
- **Test-environment effects** (not core bugs, worked around in the helpers):
  - Navigating while Firestore's multi-tab IndexedDB cache is still initialising leaves the next page's Firestore client without a connection.
  - Puppeteer `Ctrl+Z` does not reach Excalidraw headless on Windows, so the tests use the Undo/Redo buttons.
  - The `v1draft` scenario writes the v1 IndexedDB stores directly in the page.
- **One unexplained flake.** One full E2E run, before the reconnect-retry change, failed `offline` (the owner never reached "Synced" within 40 s after coming back online) and then `history` as a consequence. Watch for it.

Closed by Phase 3: the note store no longer calls the history editing gate; the regression runner and the legacy UI suites were ported or deleted (`d698374`); the v1 outbox popover text no longer applies (the sync dropdown's `cloudSync` follows `!history.isLocal`).

## 8. Requests

All done in Phase 3: the v2 unit suites are in `tests/run-unit-tests.mjs`; the `boardShares` client-update rule, the note store's gate calls and the v1 Vite are gone. Still open: an optional `functions/.env.demo-v2-wire` so the v2 stack can use its own `demo-*` project id, and removing `skipOutbox` with the v1 history store (Phase 3b).

## 9. Phase 3 client: v2 is the only client core

The v1 client core is deleted ([phase3-plan.md](phase3-plan.md) Steps 1–3). There is no `VITE_BOARD_CORE` and no `core-flag.ts`.

- **Boundary.** `features/editor/persistence/use-board-persistence.ts` is the former v2 hook with an explicit `BoardPersistence` interface; the vestigial v1 fields (`activeSessions`, `isLazyCollabActive`, `restorationError`, `retryRestore`, `noteIdentity`, `setBoardMeta`, the conflict-draft actions, `publishToShareIfPrivate`, `document.name/createdAt/updatedAt`) are gone. `actions.resolveConflict` re-reads the head (the "Keep Local Version" button).
- **No client legacy reader.** `prepareV2Scene` calls `ensureV2Head` for every role when a board has no head; a viewer whose migration fails gets the normal "Could not load board" screen. `installV2SceneService`, `legacySceneExists` and `legacyIdentity` are removed.
- **Share reader.** `sharingService.getSharedBoard(boardId, knownFiles?)` and `subscribeToSharedBoard(boardId, onUpdate, onError?)` read the policy views and the v2 head (`loadV2Scene`, `onSnapshot(sceneHeads/{id})`). The RTDB lobby, `syncBoardSceneToShare` and `updateSharedScene` are gone.
- **Workspace.** Metadata-only sync; no history hydration, deferred notes, cloud-scene or sync-status subscriptions, conflict requeue or shared-history retry loop. `board-sync:*` events are no longer dispatched.
- **Notes.** `notes-store.ts`/`slide-notes.tsx` no longer use the history editing gate or the v1 history store; note drafts carry no generation.
- **v1 drafts.** `legacy-draft.ts` reads v1's `agentic-whiteboard:shared-drafts` database itself (read-only; a missing database is not created).
- **Removed with v1:** the rollout-gate notice (`board-upgrade.ts`), `scene-service`, `import-scene`, `scene-signature`, `history-service`, `history-editing-gate`, `history-sync`, `board-loading`, `shared-scene-drafts`, `scene-assets`, `collaboration-service`, `use-collaboration`, `connection-epoch-service`, `reconcile`, `pending-scene`, the v1 persistence sub-hooks and `use-history-sync-status`.
- **E2E.** `run-e2e.mjs` starts one Vite (5190). The `legacy`, `notes` and `v1draft` scenarios seed legacy content with `tests/v2-wire/legacy-fixture.mjs` (embedded legacy scene on the private board metadata document, optional `boardScenes` stub head, admin REST writes); `legacy` also covers a viewer migrating a never-migrated board. `v1draft` writes v1's IndexedDB stores directly. `projectboard` checks that `createProjectBoard` writes no legacy head and that the board opens and round-trips. 19/19, 0 page errors.
- **Measure harness:** `--core`/`--mode` removed; measure v1 with `--ref aa5fa0b`.

### Fixes to the v2 client found while verifying Phase 3

| Commit | Bug | Fix |
| --- | --- | --- |
| `fe2e2b0` | The `sceneHeads` rules re-check the revision against the live head, so a CAS race could surface as permission-denied; the store went to `blocked` until reload | On a denied commit the store re-reads the head from the server; if it moved, it is an ordinary conflict (`cloud-scene-store.ts`, unit test) |
| `d70c5b5` | The head listener could deliver our own commit before the commit reply; the store replayed it to the editor as a remote head and the guard window swallowed the next edit | A head whose object is our own unconfirmed upload becomes the base without `onRemoteHead` |
| `ca0c937` | Hidden tabs run no animation frames, so a background tab that received one peer update swallowed every later edit while showing "Synced" | The remote-apply guard also ends after `GUARD_FALLBACK_MS` (100 ms) (`scene-adapter.ts`, unit test; `collab-chaos-live` 3/3) |

The tests and CI changes of Phase 3 (`d698374`) are described in [ci-and-test-baseline.md](ci-and-test-baseline.md#0-current-state-after-phase-3-2026-11-22); the server side in [v2-backend.md](v2-backend.md#phase-3-server-v1-backend-deleted). The client bugs the ported suites found are fixed in `4e903c4` (local-only boards without Firebase, live access changes B72/B73, owner fallback B70, export of unmigrated boards, B80, `canEdit`-ranked room sessions); the new E2E scenario `exportlegacy` brings the v2-wire E2E to 20 scenarios.
