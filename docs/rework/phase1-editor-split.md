# Phase 1: BoardEditor split behind a persistence boundary

Part of the [core rework](PROGRESS.md). `BoardEditor` was a single 3,770-line component. It is now a 158-line composition. Everything that talks to the persistence, sync, history or collaboration core goes through one hook, `useBoardPersistence`, which follows the spirit of the ADR 008 §2.4 `BoardSession`. Phase 2 can then put the v2 core behind the same shape.

The split is meant to preserve behaviour. Four known editor bugs (H1, H2, M1, M2 from the [risk register](../codebase/risk-register.md)) were then fixed as separate, tested changes.

> **Superseded in part by Phase 3 (2026-11-22, `69bfa2c`).** The boundary and the editor-level split survive. The v1 persistence sub-hooks behind the boundary were deleted when v2 became the only core: `use-board-loader`, `use-save-pipeline`, `use-remote-subscriptions`, `use-live-collaboration`, `use-history-gate`, `use-board-rename`, `use-conflict-recovery`, `scene-change-handler`, `remote-apply`, `scene-snapshot`, plus `pending-scene.ts`, `features/editor/scene-signature.ts` and `board-upgrade.ts`. `use-board-persistence.ts` is now the former v2 hook (about 710 lines) with an explicit `BoardPersistence` interface, built on `persistence/v2/*` and `features/board-core`; `editor-refs.ts`, `editor-types.ts`, `editor-status.ts` and `filename.ts` were pruned. The H1, H2 and M1 regression tests (`tests/editor/h1-*`, `h2-*`, `m1-*`) were deleted with the code they tested; the same guarantees are covered by the v2 suites (`tests/v2-wire/scene-adapter.test.ts`, `tests/v2-client/*`). M2 (`tests/editor/m2-mcp-dispatch.test.ts`) and the browser smoke still run. Rows and sections below that describe the deleted modules are marked *(deleted in Phase 3)*. Current structure: [board-editor-and-scenes.md](../codebase/board-editor-and-scenes.md).

## 1. Before and after

| | Before | After |
|---|---|---|
| `routes/board-editor.tsx` | 3,770 lines: 56 refs, 31 states, 29 effects, 27 callbacks | 158 lines: 2 refs, 1 state, 0 effects (composition only) |
| Largest new module | n/a | 523 lines (`use-history-gate.ts`) |
| MCP operations | inline 480-line `if/else` chain inside a WebSocket effect | one handler per op, a dispatcher map with uniform error replies, and a `useMcpBridge` hook |
| `tests/remote-scene-autosave.test.ts` | parsed `onChange` out of the editor source by variable name | imports `createSceneChangeHandlers`, with the same assertions |

```mermaid
flowchart TD
  BE["routes/board-editor.tsx<br/>(composition, 158)"]
  BE --> UI["features/editor/components<br/>header, banners, screens, dialogs, canvas, main menu"]
  BE --> EH["editor hooks<br/>interaction + auto-centre, import, leave guard,<br/>make copy, theme/fonts, name editing"]
  BE --> MCP["features/mcp-bridge<br/>useMcpBridgeSender / useMcpBridge<br/>operation-dispatch + operation-handlers"]
  BE --> P["useBoardPersistence<br/>(the boundary)"]
  MCP -->|"persistence.bridge"| P
  EH -->|"persistence.edits.imports / flush"| P
  P --> C["use-live-collaboration"]
  P --> H["use-history-gate"]
  P --> L["use-board-loader"]
  P --> S["use-remote-subscriptions"]
  P --> SP["use-save-pipeline"]
  P --> R["use-board-rename, use-conflict-recovery"]
  P --> X["scene-change-handler (onChange),<br/>remote-apply, scene-snapshot"]
  C & H & L & S & SP & R --> V1[("v1 core: scene-service, workspace-api,<br/>history-sync, use-collaboration, sharing-service")]
```

### Module table (`apps/whiteboard/src/`)

| Module | Lines | Responsibility |
|---|---|---|
| `routes/board-editor.tsx` | 158 | Composition, early-return screens |
| **features/editor (editor-level)** | | |
| `editor-refs.ts` | 137 | `useEditorRefs()`: the refs shared by more than one concern (scene mirror, save pipeline, fencing, access mirrors) |
| `editor-types.ts` | 52 | `BoardMeta`, `EditorInitialData`, `BoardSessionSetters` |
| `editor-status.ts` | 23 | `EditorStatus`, `statusLabel`, `BoardContextChangedError` |
| `scene-signature.ts` *(deleted in Phase 3)* | 55 | Production dirty-check signatures (with deletion ledger), `persistedAppState` |
| `pending-scene.ts` *(deleted in Phase 3)* | 73 | Pending save keyed by board and account (H2) |
| `capture-update.ts` | 8 | `CaptureUpdateAction.NEVER` without a runtime Excalidraw import (testable) |
| `canvas-viewport.ts` | 38 | `getCanvasOffsets`, `zoomToContentWithPadding` |
| `library.ts` | 37 | Library load/save (localStorage, starter libraries) |
| `filename.ts` | 37 | Copy-file-name helpers, recovered-draft file name |
| `initial-elements.ts` | 10 | `prepareInitialElements` (`restoreElements`, B04) |
| `use-canvas-interaction.ts` | 104 | Interaction tracker, undo-session scope, auto-centre |
| `use-scene-import.ts` | 61 | Ctrl/Cmd+O, menu and drop import (applies via the boundary) |
| `use-leave-guard.ts` | 58 | `beforeunload`, `visibilitychange`, `useBlocker` |
| `use-make-copy.ts` | 63 | "Make a copy" (workspace-level action) |
| `use-editor-environment.ts` | 26 | Theme push, font preload |
| `use-name-editing.ts` | 15 | Rename UI state (shared with restore and history dirty check) |
| **features/editor/components** | | |
| `board-header.tsx` | 244 | Breadcrumb, inline rename, copy file name, status group (portals) |
| `board-canvas.tsx` | 230 | Drop-capture, hidden input, `<Excalidraw>` props, Slides panel |
| `board-status-screens.tsx` | 79 | Access denied (with account actions), not found, load failed |
| `board-dialogs.tsx` | 61 | Share, history (eager import, B27), restoration progress |
| `editor-banners.tsx` | 59 | Spectator, collab transition, refreshing banners |
| `board-main-menu.tsx` | 18 | Customised main menu |
| **features/editor/persistence (the boundary)** | | |
| `use-board-persistence.ts` | 433 (≈710 after Phase 3, as the v2 hook) | Boundary hook: owns the state, composes the sub-hooks in the original effect order, returns `BoardPersistence` |
| `use-history-gate.ts` *(deleted in Phase 3)* | 523 | History source, restore gate, single-flight restore hydrate, `boardScenes` head listener, dialog callbacks |
| `use-save-pipeline.ts` *(deleted in Phase 3)* | 448 | Enqueue/flush/schedule, failure handling, guest draft replay, remote mirror, solo/collab transitions |
| `use-live-collaboration.ts` *(deleted in Phase 3)* | 440 | Session lobby, `useCollaboration`, reconnect barrier, `board-sync:` recovery |
| `use-board-loader.ts` *(deleted in Phase 3)* | 426 | Main load (cases 1–3), reauthorization |
| `use-remote-subscriptions.ts` *(deleted in Phase 3)* | 296 | Share policy/snapshot, owned cloud scene, sync status |
| `scene-change-handler.ts` *(deleted in Phase 3)* | 277 | `createSceneChangeHandlers`: `onChange` + `onRemoteSceneApply` (no React or Excalidraw imports) |
| `use-board-rename.ts` *(deleted in Phase 3)* | 151 | Rename across the three v1 storage paths; MCP rename |
| `use-conflict-recovery.ts` *(deleted in Phase 3)* | 106 | Keep local, save as new board, download draft |
| `remote-apply.ts` *(deleted in Phase 3)* | 82 | Snapshot applies with LWW (M1 fix lives here) |
| `scene-snapshot.ts` *(deleted in Phase 3)* | 28 | `sceneFromRefs`, `collabDowngradeScene` (H1) |
| **features/mcp-bridge** | | |
| `operation-handlers.ts` | 459 | One handler per operation, `editorOperationHandlers` map, `editorBridgeOperationTypes` |
| `use-mcp-bridge.ts` | 227 | `useMcpBridgeSender` (socket ref, scene/result messages) and `useMcpBridge` (socket lifecycle, context) |
| `operation-dispatch.ts` | 70 | `dispatchBridgeOperation`: canvas guard, uniform error replies, always ends the operation window (M2) |

Refs are owned by the hook that needs them. For example, `hydrationInFlightRef` lives in the history gate, the solo/collab transition refs in the save pipeline, the socket ref in the bridge sender, and `canImportRef` in the import hook. Only refs read or written by more than one concern are in `useEditorRefs`.

## 2. The persistence boundary

`useBoardPersistence(options)` returns `BoardPersistence` (the type is `ReturnType<typeof useBoardPersistence>`):

```ts
interface BoardPersistenceOptions {
  boardId, refs, authUser, isAuthLoading, resolvedTheme,
  sceneSession,              // slides/presentation snapshot publisher
  triggerAutoCenter,         // editor hook
  sendScene,                 // MCP bridge publisher (called after local edits)
  isEditingName, setIsEditingName,
}

interface BoardPersistence {
  load:    { initialData, canvasEpoch, boardMeta, setBoardMeta, accessDenied, boardNotFound,
             boardLoadFailed, presentationConfig, retry() }
  status:  { state /* EditorStatus */, isReadOnly, isSharedBoard, markShared(), hasUnsavedChanges,
             hasUnsavedChangesRef, hasPendingSave(), isRestoreGated(), document /* lastSyncError, revision… */,
             getSceneSize() }
  edits:   { onChange /* Excalidraw onChange = saveLocal */, flush(),
             imports: { isBlocked, begin, isApplicable, isCurrent, apply }, getScene() }
  room:    { activeSessions, isLazyCollabActive, activeCollaborators, onPointerUpdate, isSpectator,
             isTransitioningCollab, isRefreshingAfterReconnect }
  history: { source, open, setOpen, restorationBlocked, restorationError, isLocal, noteIdentity,
             isDirty, onRestoreStart, onRestoreComplete, onRestoreFailed, retryRestore }
  actions: { renameBoard, keepLocalConflict, saveConflictAsNewBoard, downloadConflictDraft }
  bridge:  { getElements, setElements, getAppState, setAppState, getFiles, isShared, canMutateCanvas,
             beginProgrammaticEdit, endProgrammaticEdit, publishToShareIfPrivate, markShared, renameBoard }
}
```

| ADR 008 `BoardSession` | `BoardPersistence` (v1) |
|---|---|
| `load()` → `LoadedBoard` | `load.*` (state-driven: `initialData` non-null means loaded; `retry()` reloads) |
| `saveLocal(scene)` | `edits.onChange` (Excalidraw `onChange`; absorbs load normalization itself) |
| `flush()` | `edits.flush` |
| `status$` | `status.state`, `status.hasUnsavedChanges` |
| `remote$` | v1 applies remote state to `refs.apiRef` internally, always with `captureUpdate: NEVER` |
| `undoReset$` | v1 clears undo internally (disconnect); editor-level offline/board-change scope in `useCanvasInteraction` |
| `room` | `room.*` |
| `history` | `history.*` (v1 restore is gate + hydrate; dialog callbacks keep the existing `HistoryDialog` contract) |
| `setRole` | live share-policy subscription inside the boundary |
| `dispose()` | hook unmount / `boardId` change |

### How v2 plugs in (Phase 2; since Phase 3 v2 is the only implementation)

1. Add `persistence/use-board-persistence-v2.ts` returning the same `BoardPersistence` shape, built on `features/board-core/use-board-session.ts`:
   - `load.*` comes from `LoadedBoard`;
   - `edits.onChange` runs the same absorption rules (the scene-change handler can be reused with a `scheduleSave` that calls `session.saveLocal`);
   - `status` maps `SyncStatus` to `EditorStatus`;
   - `room` comes from `LiveRoom`;
   - `history` wraps `BoardHistory`. The dialog's restore callbacks become one `restore(versionId)` that applies `RestoreResult.scene` with `NEVER` and clears undo.
2. Subscribe to `remote$` and `undoReset$` inside the v2 hook and apply them to `refs.apiRef` with `CAPTURE_UPDATE_NEVER`, so the editor still never sees remote updates.
3. Select the implementation with `VITE_BOARD_CORE=v1|v2` in one place (`useBoardPersistence` → `v1 | v2`), without a conditional hook call. For example, pick the hook at module load from `import.meta.env`.
4. Members that only exist for the v1 protocol can return constant values in v2:
   - `history.restorationBlocked` and `isRestoreGated` are always `false`;
   - `bridge.publishToShareIfPrivate` is a no-op, because ADR 008 stores one scene location.

The editor, components, import, leave guard and MCP bridge need no change.

## 3. Bug fixes (each with a regression test)

*After Phase 3 the H1, H2 and M1 code paths and their tests no longer exist; the v2 adapter tracks the full appState from `api.getAppState()`, binds saves to one board session, and always applies remote state with `NEVER`. The M2 dispatcher and its test remain.*

Every test below fails when its fix is reverted and passes with it (checked by temporarily reverting each fix).

| Risk | Problem | Fix | Test |
|---|---|---|---|
| **H1** | `appStateRef` tracked only the selection, so the collab→solo flush, Make a copy, Share and MCP used the load-time background and grid. The flush also dropped the deletion ledger and had no `catch`. | `onChange` now merges `persistedAppState(appState)` into `appStateRef` (`scene-change-handler.ts`). The downgrade flush uses `collabDowngradeScene(refs)` (elements, files, current persisted appState, deletion ledger) and routes failures to `handleSaveFailure` (`use-save-pipeline.ts`). | `tests/editor/h1-appstate-tracking.test.ts` |
| **H2** | `pendingSceneRef` survived board and account changes (the component is not remounted), so board A's scene could be rescheduled through board B's pipeline. | The pending scene now records its owner `{boardId, uid}` (`pending-scene.ts`, `pendingSceneOwnerRef`). Every (re)load calls `resetPendingSaveForLoad`, which drops a foreign pending scene and cancels both debounce timers. `flushSave` and the resume-pending effect drop foreign scenes too. A same-board, same-account reload (access recovery) keeps the edit. A scene captured before auth resolved (uid unknown) stays with the account that signs in on the same board. | `tests/editor/h2-pending-scene.test.ts` |
| **M1** | The share-snapshot and owned-cloud-scene applies (old `board-editor.tsx:1861`, `:1969`) called `updateScene` without `captureUpdate`, so remote changes could fold into local undo. | Both now pass `captureUpdate: CAPTURE_UPDATE_NEVER` (`remote-apply.ts`). | `tests/editor/m1-remote-apply-capture.test.ts` |
| **M2** | A throwing operation, or an unsupported slide command, left `operationRef` set. That stopped scene publishing for the rest of the session, and the caller got no reply. | `dispatchBridgeOperation` wraps every canvas handler in `try/catch/finally`: it replies `{ok:false, error}` on throw and always calls `endCanvasOperation`. Unknown types get an explicit error reply (defence in depth; `parseBridgeMessage` already rejects them). | `tests/editor/m2-mcp-dispatch.test.ts`; live check in `tests/editor/browser-smoke.mjs` (a frame skeleton without `children` throws inside `convertToExcalidrawElements`, gets an error reply, and later local edits are still published) |

M2 note: the fix comes from the dispatcher structure introduced in step 2. It is reported separately here, and its test covers exactly the M2 behaviour.

## 4. Verification

| Check | Result |
|---|---|
| `pnpm check` | pass (all 4 packages) |
| `pnpm lint` | 0 errors, 16 warnings repo-wide; none in the new or changed files. The 3 old `board-editor.tsx` warnings and the unused import in `mcp-operations.ts` are gone. |
| `tsc -p tsconfig.tests.json` | no errors in `tests/editor/**` or `tests/remote-scene-autosave.test.ts` |
| Unit tests (tsx) | pass: `tests/editor/*` (4), `remote-scene-autosave`, `mcp-tools-suite`, `import-scene`, `board-loading`, `collab-edge-cases`, `slides-model`, `scene-signature`, `storage-scene-merge`, `scene-deletion-ledger`, `board-history-model`, `scene-codec`. `collab-load-simulation` fails a throughput assertion ("Handled high-volume presence traffic successfully"); it imports only `collaboration/anonymous-user` (unchanged), so it is timing-sensitive and unrelated. |
| `pnpm --filter @agentic-whiteboard/whiteboard build` | pass |
| `remote-scene-autosave` mutation check | Breaking the remote-apply guard makes the rewritten test fail |
| Browser smoke (`tests/editor/browser-smoke.mjs`) | **10/10, three consecutive runs, 0 page errors**: sign in; create a board; draw and autosave; reload keeps the scene with no save on open (B02); MCP bridge publishes the scene, applies `add_elements`, replies with an error to a throwing op and to an unknown op, and keeps publishing; share as link editor; the guest opens as an editor; live edits propagate owner→guest and guest→owner; an owner Ctrl+Z does not undo the collaborator's element (B41); the history dialog opens; a `.excalidraw` import replaces the scene (old elements tombstoned) and survives reload. The very first run had one guest-step timeout that did not recur, most likely Vite's first-load dependency optimization. |
| `tests/run-regression-tests.mjs` | **not run**. The runner begins with `pnpm --filter @agentic-whiteboard/functions build`, which rewrites `functions/lib`, and this brief forbids that. Run it once the runner builds functions into a temp directory. |

Smoke environment:
- Vite runs as `vite --mode phase1 --port 9780` using `apps/whiteboard/.env.phase1`.
- Emulators run from `phase1.firebase.json` (ports 9700–9799, project `demo-phase1`).
- Functions were compiled from `functions/src` into `.system_generated/phase1/runtime/functions/lib`, with `node_modules` linked as a junction. `functions/lib` was not touched.
- Java came from `C:/Program Files/Android/Android Studio/jbr`. `JAVA_TOOL_OPTIONS` was unset, and TMP/TEMP pointed to a private directory (`.system_generated/phase1/tmp`); use `.system_generated/tmp-phase1` per the orchestrator's later convention.
- `.env.measure` exists, but the measurement agent's emulators were running on 9300–9399, so the smoke used its own block instead of sharing theirs.

Re-run:

```sh
# terminal 1: emulators (after building functions/src into the runtime folder as above)
# terminal 2:
pnpm --filter @agentic-whiteboard/whiteboard exec vite --mode phase1 --host 127.0.0.1 --port 9780 --strictPort
# terminal 3:
node tests/editor/browser-smoke.mjs
```

## 5. Deliberately left in place

- **MCP socket reconnects** on the same inputs as before (`isReadOnly`, `authUser`, theme, project id, and so on; risk register §9). Handlers now read the latest values through a ref, so the reconnects could be removed safely, but that is a behaviour change.
- **MCP `rename_board` stays unfenced** (risk R8). It is isolated as `persistence.bridge.renameBoard`.
- **Effect dependency quirks** stay as they were: the head listener reads `isReadOnly`/`boardMeta` from its subscription-time closure, the share subscription uses `resolvedTheme` without depending on it, and `enqueueSceneSave` reads `boardMeta`. The original dependency arrays were kept verbatim. The sub-hooks are called in the original effect order, because the load effect resets refs that the share subscription reads on the same commit.
- **Workspace-level calls** stay direct `workspaceApi` calls: MCP `list_projects`/`list_boards`/`create_board` and Make a copy. They create or list *other* boards and are not part of a board session.
- **v1 remote applies happen inside the boundary** instead of through a `remote$` stream. The v2 hook will own that.
- **Performance risk M4** (three full signatures per `onChange`) is unchanged.
- **Minor tightenings** found during extraction:
  - MCP rAF zoom-to-content now null-checks the API (it used `apiRef.current!`);
  - slide notes context is read at operation time instead of effect time;
  - `isSlideStageOpen` resets when the canvas unmounts (board switch).

## 6. Changes outside the core ownership, and requests

- `features/mcp-bridge/mcp-operations.ts`: removed an unused `BoardShareConfig` import (allowed minimal edit). `bridge-protocol.ts` was not changed; its validation is used unchanged by `useMcpBridge`.
- No signature changes in `features/collaboration`, `history`, `scenes` or `workspace`. `features/scenes/scene-signature.ts` is still unused by app code; the editor's production signature is `features/editor/scene-signature.ts`.
- **Request (runner owner):** add `tests/editor/h1-appstate-tracking.test.ts`, `h2-pending-scene.test.ts`, `m1-remote-apply-capture.test.ts` and `m2-mcp-dispatch.test.ts` to `tests/run-unit-tests.mjs`. Make `run-regression-tests.mjs` build functions into its temp runtime instead of `functions/lib`.
- **Request (CI owner):** consider a root script for the smoke, `test:editor:smoke`.
