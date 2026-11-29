# Board editor and client-side scene persistence

Scope: the `/boards/$boardId` editor route, its hooks and components, the persistence boundary (`features/editor/persistence`), the board core (`features/board-core`: scene stores, session), image handling, import, and the Excalidraw patch. History, collaboration, sharing, slides and the MCP server have their own area docs and appear here only as touchpoints.

Rewritten after the core rework (Phase 3, 2026-11-22). The v1 editor (a 3,762-line `board-editor.tsx` with chunked scenes, generations and fences) is gone; see [ADR 008](../decisions/008-simple-board-core.md) and [phase1-editor-split.md](../rework/phase1-editor-split.md). Updated for `95fbb76` (2026-11-28), which split the client core into smaller modules without changing behaviour: `use-board-persistence.ts` into five hooks and helpers, `v2-board-session.ts` into `session-*`, and the cloud store, local store and live room each into two or three files. Line numbers are omitted because they drift; file and function names were checked against the tree.

## 1. Purpose and summary

`BoardEditor` (`apps/whiteboard/src/routes/board-editor.tsx`, about 150 lines) only composes hooks and components. Loading, saving, history and collaboration all go through one hook, `useBoardPersistence` (`features/editor/persistence/use-board-persistence.ts`), which wraps a `BoardSession` from `features/board-core`. It composes smaller hooks: `useBoardOpen` (access and first open), `useAccessWatch` (live access changes), `useRoomState` (room UI state) and `useBoardRename`.

- **Loading.** `resolveV2BoardAccess` (`v2/board-access.ts`) decides role, metadata and whether the board is cloud or local-only. `openV2Board` (`v2/board-open.ts`) reads the head and its object in parallel with the access reads, and `prepareV2Scene` (same file) runs the lazy migration when the board has no `sceneHeads/{id}` yet. `useBoardSession` loads the head object plus any pending local edits, and the result becomes Excalidraw's `initialData`.
- **Saving.** Excalidraw `onChange` → `scene-adapter.ts` → `session.saveLocal`. The session writes the local IndexedDB record at once; `CloudSceneStore` uploads one gzip scene object and moves the head with a revision compare-and-swap (450 ms debounce, one save at a time).
- **Staying consistent.** The session listens to the head and, on shared boards, to the live room. Remote state is merged per element with last-writer-wins (LWW) and applied with `captureUpdate: NEVER`. There are no generations or fences: a conflicting save is merged and retried.
- **Host features.** Header with breadcrumb and rename, sync-status menu, share and history dialogs, slide frames, `.excalidraw` import, the local MCP bridge, and leave-page protection.

Cloud scenes are one immutable object per revision, Storage `boards/{boardId}/scenes/{revision}-{uuid}.json.gz`, pointed at by Firestore `sceneHeads/{boardId}`. Images are separate immutable objects at `boards/{boardId}/files/{fileId}`, read with the rule-checked Storage SDK (`getBytes`), never through a callable or a token URL.

## 2. File inventory

| File | Responsibility | Key exports |
|---|---|---|
| `routes/board-editor.tsx` | Route composition and early returns (presentation, denied, not found, load failed, loading) | `BoardEditor` |
| `features/editor/persistence/use-board-persistence.ts` | The persistence boundary: composes the hooks below with the session, the canvas `initialData`, status, the history source and the Present-role subscription | `useBoardPersistence` (re-exports the types from `persistence-types.ts`) |
| `features/editor/persistence/persistence-types.ts` | The boundary's types | `BoardPersistence`, `BoardPersistenceOptions`, `SceneImports`, `ImportContext`, `PersistenceBridge` |
| `features/editor/persistence/use-board-open.ts` | Access and metadata on open, the first-open head and object prefetch, the lazy migration, retry and re-resolve | `useBoardOpen`, `FALLBACK_IDENTITY` |
| `features/editor/persistence/use-access-watch.ts` | Live access changes: share-view and member-record listeners, the workspace record, polling while denied (B48, B70, B72, B73) | `useAccessWatch` |
| `features/editor/persistence/use-room-state.ts` | Room mode, peers and cursors, spectator flag, collaboration banner (B55) | `useRoomState`, `RoomState` |
| `features/editor/persistence/board-rename.ts` | Renaming the open board from the header or the MCP bridge | `useBoardRename` |
| `features/editor/persistence/editor-bridge.ts` | File imports and the MCP bridge over the scene mirror | `createSceneImports`, `createPersistenceBridge`, `sceneSize` |
| `features/editor/persistence/v2/board-access.ts` | Role, metadata, cloud vs local-only, deleted project. Never reads scene content | `resolveV2BoardAccess`, `V2Access`, `AllowedV2Access` |
| `features/editor/persistence/v2/board-open.ts` | The cloud reads of a first open around the access decision, and the lazy migration | `openV2Board`, `openForEditor`, `prepareV2Scene`, `V2OpenPrefetch` |
| `features/editor/persistence/v2/first-open.ts`, `room-prefetch.ts`, `open-marks.ts` | Metadata for the first-open migration call of a board created on this device; the early room read; DEV-only open-path `performance.mark`s | `firstOpenCreate`, `prefetchRoomElements`, `releaseRoomPrefetch`, `openMark` |
| `features/editor/persistence/v2/policy-role.ts` | Effective role from board and project policies (no Firebase imports) | `effectiveShareRole`, `roleFromPolicy`, `strongest` |
| `features/editor/persistence/v2/scene-adapter.ts` | `onChange` → `saveLocal`; remote updates, restores and undo resets → Excalidraw API | `createV2SceneAdapter`, `GUARD_FALLBACK_MS` (re-exports `isGestureActive`, `orderByFractionalIndex`) |
| `features/editor/persistence/v2/scene-keys.ts` | The adapter's element bookkeeping: the scene this tab last saw (vanished-element tombstones, B01) and fractional keys re-assigned on this canvas only | `isGestureActive`, `orderByFractionalIndex`, `KnownScene`, `LocalKeys` |
| `features/editor/persistence/v2/history-source.ts` | `BoardHistory` → the `HistoryDialog` contract | `createV2HistorySource`, `CURRENT_VERSION_ID` |
| `features/editor/persistence/v2/status-map.ts` | `SyncStatus` → header label, close warning, error text; access and editing flags | `editorStatusFromSync`, `hasUnsavedV2Changes`, `syncErrorText`, `accessFlags`, `editingFlags` |
| `features/editor/persistence/v2/legacy-draft.ts` | One-time import of unsynced v1 local edits (reads v1 IndexedDB, never writes it) | `readV1CloudDraft` |
| `features/board-core/*` | The core: `BoardSession` seam, cloud and local scene stores, live room, history client, merge, format | see [§2.1](#21-board-core-modules), [§4](#4-data-model) and [realtime-collaboration.md](realtime-collaboration.md) |
| `features/scenes/scene-reader.ts`, `scene-reader-v2.ts` | Read-only scene access for thumbnails, export, the share reader and Make a copy; the migration call | `sceneReader`, `loadV2Scene`, `readV2Head`, `ensureV2Head`, `commitV2Scene` |
| `features/scene/scene-session.ts` | Observable scene snapshot for slides and the presentation page | `createSceneSession` |
| `features/editor/editor-refs.ts` | Refs shared by the hooks (scene mirror, interaction flags, epoch, API) | `useEditorRefs`, `EditorRefs` |
| `features/editor/use-canvas-interaction.ts` | Interaction tracking and auto-centre | `useCanvasInteraction` |
| `features/editor/use-scene-import.ts` | Ctrl/Cmd+O, hidden file input, drop import | `useSceneImport` |
| `features/editor/use-leave-guard.ts` | `beforeunload`, `visibilitychange`, in-app navigation blocker | `useLeaveGuard` |
| `features/editor/use-make-copy.ts` | "Make a copy" into the user's own workspace | `useMakeCopy` |
| `features/editor/use-name-editing.ts`, `use-editor-environment.ts`, `canvas-viewport.ts`, `initial-elements.ts`, `library.ts`, `filename.ts`, `capture-update.ts` | Name-edit state, theme push and font preload, zoom padding, `restoreElements` on load, starter libraries, file name, the `NEVER` constant | — |
| `features/editor/components/*` | `BoardHeader`, `EditorBanners`, `BoardDialogs`, `BoardCanvas`, `BoardMainMenu`, status screens | — |
| `features/mcp-bridge/*` | WebSocket bridge to the local MCP server and its operations | `useMcpBridge`, `useMcpBridgeSender` |
| `packages/storage/src/index.ts` | RxDB workspace store: projects and board metadata (no v2 scene content). Since `caa06c2` the types are in `workspace-types.ts`, the RxDB schemas and migrations in `workspace-database.ts`, and the save-acknowledgement rule in `board-acknowledgement.ts` | `RxDbWorkspaceStore`, `BoardDocument`, `Project` |
| `packages/storage/src/board-history.ts`, `history-*.ts`, `scene-merge.ts` | v1 local history store and merge. `board-history.ts` keeps the writes and builds on `history-content.ts` → `history-outbox.ts` → `history-database.ts`, with records in `history-records.ts` and types in `history-types.ts`. Still in the package; the app reads `boardHistoryStore` only in `legacy-draft.ts`. Trimming is Phase 3b | `boardHistoryStore`, `mergeBoardScenes` |
| `patches/@excalidraw__excalidraw@0.18.1.patch` | pnpm patch of Excalidraw 0.18.1 (unchanged by the rework) | see [Appendix](#appendix-what-each-excalidraw-patch-hunk-does) |

### 2.1 Board-core modules

`95fbb76` split the three large core classes. Each class keeps its public API and re-exports what moved, so callers did not change.

| Module | Responsibility | Key exports |
|---|---|---|
| `board-core/v2-board-session.ts` | The `BoardSession`: local store, cloud store, live room and history composed | `createV2BoardSession` (re-exports `BoardLoadError`, `MAX_SEED_ELEMENTS`) |
| `board-core/session-parts.ts` | Session options, load error, the room of a board without collaboration, pure load helpers | `V2BoardSessionOptions`, `BoardLoadError`, `OfflineRoom`, `readOnlyAfterFailedLoad`, `withDeviceEdits` |
| `board-core/session-view.ts` | The session's view of the editor's scene and how local edits, restores and remote updates merge into it (LWW, no I/O) | `SessionView` |
| `board-core/session-device-writes.ts` | Ordered IndexedDB writes: the view (through `LocalWriteScheduler`) and accepted cloud scenes, coalesced (B11) | `DeviceWrites` |
| `board-core/session-recovery.ts` | One reconnect or focus recovery at a time, retried with backoff (B18, B60) | `SessionRecovery` |
| `board-core/session-status.ts` | The `SyncStatus` the session reports | `notLoadedStatus`, `cloudSyncStatus` |
| `board-core/cloud-scene-store.ts` | Cloud load and save for one board: upload, CAS head, conflict merge and retry; a plain edit is one delta document instead (on by default; `VITE_DELTA_SAVES=false` turns delta writes off, kept for one release); a compaction head whose folded deltas this tab holds is built locally instead of downloaded, any doubt downloads (phase 4, `compactionStats` counts both) | `CloudSceneStore`, `deltaSavesEnabled` (re-exports `readCurrentObject`, the `SAVE_*` cadence constants) |
| `board-core/cloud-object.ts` | Pure scene-object helpers: compose, compare, revision from path, jitter, read the current object | `composeSceneObject`, `sameObjectContent`, `readCurrentObject` |
| `board-core/cloud-files.ts` | Image bytes: download for an adopted head (known bytes reused, B85), upload once before a commit (B83) | `CloudFiles`, `downloadSceneFiles` |
| `board-core/cloud-save-queue.ts` | The newest unsaved scene and its waiters (B07), and the save cadence (B06) | `PendingSaves`, `SaveCadence`, `SAVE_MAX_WAIT_MS` |
| `board-core/local-scene-store.ts` | Local-first records and local checkpoints | `LocalSceneStore`, `mergeScenes` (re-exports the backends) |
| `board-core/local-backend.ts` | The device key-value port: IndexedDB in the browser, memory in tests | `createIndexedDbBackend`, `MemoryKeyValueBackend`, `KeyValueBackend` |
| `board-core/object-cache.ts` | Device cache of scene base objects keyed `{uid}:{objectPath}`: a reopen whose head names a cached object (same SHA-256) skips the Storage download. Newest base per user and board, 200 MB LRU cap, every failure a miss; cleared on sign-out | `ObjectCache`, `withObjectCache`, `deviceObjectCache` |
| `board-core/scene-deltas.ts` | Delta saves, readers (phase 2): decodes pending deltas and folds them over a base exactly like the server's compaction (`foldDeltas`); `DeltaSet` keeps a deleted (compacted) delta until a base holds it. Phase 4: `DeltaSet.folded` names the deltas a compaction head may have folded (the store checks their ids against the head's `foldedDigest`), and `compactDeltas` rebuilds the compactor's object from them (element order included), so the store adopts the head without a download | `foldDeltas`, `compactDeltas`, `decodeDeltas`, `DeltaSet` |
| `board-core/local-write-scheduler.ts` | Coalesced local writes: 200 ms after the last edit, at most once per 1–5 s while edits continue | `LocalWriteScheduler` |
| `board-core/live-room.ts`, `room-elements.ts`, `room-presence.ts` | The live room; see [realtime-collaboration.md](realtime-collaboration.md) | `LiveRoomController`, `RoomElements`, `RoomPresence` |

## 3. Structure of the editor

```mermaid
flowchart TD
  BE["routes/board-editor.tsx"] --> P["useBoardPersistence"]
  BE --> CI["useCanvasInteraction"] & IMP["useSceneImport"] & LG["useLeaveGuard"] & MC["useMakeCopy"] & MB["useMcpBridge"]
  BE --> UI["BoardHeader · EditorBanners · BoardCanvas · BoardDialogs"]
  P --> OPEN["use-board-open.ts"] --> ACC["v2/board-access.ts<br/>resolveV2BoardAccess"]
  OPEN --> BO["v2/board-open.ts<br/>openV2Board, prepareV2Scene"]
  P --> AW["use-access-watch.ts"] & RS["use-room-state.ts"] & RN["board-rename.ts"] & EB["editor-bridge.ts"]
  P --> US["board-core/use-board-session.ts"] --> S["v2-board-session.ts (BoardSession)<br/>+ session-view, session-device-writes,<br/>session-recovery, session-status, session-parts"]
  S --> LSS["local-scene-store.ts (IndexedDB)<br/>+ local-backend, local-write-scheduler"]
  S --> CSS["cloud-scene-store.ts → firebase-cloud-backend.ts<br/>+ cloud-object, cloud-files, cloud-save-queue"]
  S --> LR["live-room.ts → firebase-room-transport.ts<br/>+ room-elements, room-presence"]
  S --> HC["history-client.ts"]
  P --> AD["v2/scene-adapter.ts + v2/scene-keys.ts"] --> EX["Excalidraw API"]
  P --> HSRC["v2/history-source.ts → HistoryDialog"]
```

### 3.1 What `useBoardPersistence` returns

| Group | Members |
|---|---|
| `load` | `initialData`, `canvasEpoch` (part of the Excalidraw key), `boardMeta`, `accessDenied`, `boardNotFound`, `boardLoadFailed`, `presentationConfig`, `retry()` |
| `status` | `state` (header label), `isReadOnly`, `isSharedBoard`, `markShared()`, `hasUnsavedChanges(+Ref)`, `hasPendingSave()`, `isRestoreGated()`, `document.{lastSyncError, revision}`, `getSceneSize()` |
| `edits` | `onChange`, `flush()`, `imports`, `getScene()` |
| `room` | `activeCollaborators`, `onPointerUpdate`, `isSpectator`, `isTransitioningCollab`, `isRefreshingAfterReconnect` |
| `history` | `source`, `open`/`setOpen`, `restorationBlocked`, `isLocal`, restore callbacks |
| `actions` | `renameBoard`, `resolveConflict` (re-reads the head) |
| `bridge` | Scene-mirror getters and setters and board actions for the MCP bridge |

### 3.2 Effects behind the hook

Since `95fbb76` the effects live in the hooks that `useBoardPersistence` composes.

| Effect | Where | Purpose |
|---|---|---|
| Open | `useBoardOpen` → `openForEditor` | Resets per-board state (unless it is an access refresh), then `openV2Board` (access plus the head and object prefetch) and `prepareV2Scene` |
| Session | `useBoardPersistence` | `useBoardSession(boardId, {...})` with role, identity, owner/project binding, `collaboration` (shared cloud boards only), `onRemote`, `onUndoReset`, `legacyLocalScene`, `initialHead`, `maxLiveEditors`, `epoch` |
| Loaded → `initialData` | `useCanvasScene` (in `use-board-persistence.ts`) | The first load sets `initialData` and bumps `canvasEpoch`; a re-created session on the same board merges into the mounted canvas instead |
| Room | `useRoomState` | Room mode, peers, spectator flag, collaboration banner, Excalidraw `collaborators` (cursors) |
| Live access | `useAccessWatch` | Re-resolves access, debounced 250 ms, whenever `boardShareViews/{id}`, the caller's `members/{email}` record, the inherited `projectShareViews/{pid}` and its member record change, when a listener is denied, or on a `workspace-changed` event that flips the project-deleted state (B72, B73). An unchanged result is a no-op; lost access unmounts the canvas; a restored project re-creates the session (`epoch` option of `useBoardSession`). Polls every 4 s while denied and every 15 s while the share policy is unavailable (B70) |
| Present role | `useBoardPersistence` | `sharingService.subscribeToSharedBoard` feeds `PresentationView` |
| DEV diagnostics | `useDevDiagnostics` (in `use-board-persistence.ts`) | `window.__boardCoreV2` and `window.__lazyCollab` (DEV and emulator builds only; tests read them) |

## 4. Data model

### 4.1 Cloud scene

| Location | Shape | Notes |
|---|---|---|
| Firestore `sceneHeads/{boardId}` | `{ formatVersion: 3, ownerId, projectId, revision, objectPath, sha256, sizeBytes, elementCount, updatedAt, updatedBy, reason, label?, lastCheckpointAt: null, foldedCount: 0, foldedThrough: null, foldedDigest: null }` | Clients move it in a transaction; rules require `revision == resource.revision + 1`. Compaction (server) writes reason `compact` with real `foldedCount`/`foldedThrough`/`foldedDigest` (SHA-256 of the folded delta ids); every client write resets them. Every head write (client full writes, migration) is `formatVersion: 3`, the only format the rules accept, so an old bundle that ignores deltas cannot write a base (delta saves §4.11). A head written before delta saves reads as 2 with its pending deltas; compaction keeps the stored format |
| Firestore `sceneHeads/{boardId}/deltas/{deltaId}` | `{ formatVersion: 1, baseRevision, body (gzip JSON of { elements, appState?, files, fileIds }), sizeBytes, elementCount, createdAt, createdBy }` | Delta saves ([design](../rework/delta-saves-design.md)). The scene is the head's object merged LWW with every pending delta: the session's load and recovery read them with the head (`CloudSceneStore`), a listener applies new ones, and `readHeadScene` folds them for thumbnails, export, the share reader and the presentation (`watchHeadScene`). Writers (on by default; `VITE_DELTA_SAVES=false` turns them off for one release, the tab still reads deltas): a plain edit on a board with a head is one delta with this tab's changed elements (not peers' live copies), appState keys that changed and file metadata, id `{sessionId}-{seq}` kept across retries (B17 by id). Restore, import, named versions, Make a copy, a new board's first save and a gzip body over 256 KiB stay full writes; every head write carries `formatVersion: 3`, flag or not |
| Storage `boards/{boardId}/scenes/{revision}-{uuid}.json.gz` | gzip of `{ formatVersion: 2, elements, appState (persisted subset), files: {id → metadata}, fileIds }` | Immutable; created once by an editor |
| Storage `boards/{boardId}/files/{fileId}` | Image bytes | Immutable; uploaded once (`CloudFiles.upload` in `cloud-files.ts`) |

`features/board-core/format.ts` mirrors `functions/src/v2/format.ts` (constants, path builders, types, gzip codec). The persisted appState subset is `PERSISTED_APP_STATE_KEYS`; scroll, zoom and selection are not saved.

### 4.2 Local records

| Store | Content | Code |
|---|---|---|
| IndexedDB `open-excalidraw-board-core-v2`, store `scenes` | One record per (uid or `local`, board): scene with image bytes, content-based `pending`, `downloaded`, base revision and time | `local-scene-store.ts` (`LocalSceneStore`), `local-backend.ts` (`createIndexedDbBackend`); writes coalesced by `local-write-scheduler.ts` |
| Same database, store `checkpoints` | Capped local versions (`LOCAL_CHECKPOINT_CAP` = 50) | `addCheckpoint`, `maybeCheckpoint` |
| IndexedDB `open-excalidraw-object-cache-v1`, stores `entries` and `bytes` | Scene base objects this device downloaded or committed, per user (a separate database so adding it needed no upgrade of the scene database, which an older open tab would block) | `object-cache.ts`, wired in `services.ts` (`withObjectCache`) |
| RxDB `agentic-whiteboard-v2` (`projects`, `boards`) | Workspace metadata: names, projects, owner. No v2 scene content | `packages/storage/src/index.ts`, `workspace-database.ts`, `workspace-api.ts` |
| v1 stores (`agentic-whiteboard:shared-drafts`, board history) | Read once by `legacy-draft.ts` on the first v2 open of a cloud board; never written | `readV1CloudDraft` |
| localStorage | `agentic-whiteboard:library:v1`, theme, sidebar pin; DEV-only `board-core:max-live-editors` | `library.ts`, `use-board-persistence.ts` (`liveEditorCapOverride`) |

### 4.3 Versions, revisions and dirtiness

| Concept | Where | Meaning |
|---|---|---|
| Head `revision` | `sceneHeads/{id}` | Integer, +1 per save; the CAS base |
| Element `version` / `versionNonce` | Excalidraw elements | LWW order: higher version wins, ties go to the lower nonce (`merge.ts` `winsOver`) |
| `VersionGuard` | `merge.ts` | Bumps deletions and resurrections so peers and the cloud accept them (B36) |
| Content dirtiness | `dirty.ts` `SceneContentTracker` | A scene is pending only if its content differs from the persisted head (transport fields ignored), so an undo back to the head cancels the save (B66) |
| `boardEpochRef` | `editor-refs.ts` | Client epoch bumped on board change; stale imports and renames check it |

### 4.4 Images

1. **Insert.** The image tool, paste or drop adds `files[fileId]` with a `data:` URL. The patch adds the ICO MIME type and a `move` placement cursor.
2. **Save locally.** The local record keeps the bytes.
3. **Upload.** `CloudSceneStore` uploads each referenced file once to `boards/{id}/files/{fileId}` (≤ 10 MiB, `image/*`), then the scene object, which carries file metadata and `fileIds` only.
4. **Hydrate.** On load and on each adopted head, `downloadSceneFiles` (`cloud-files.ts`, used by `readHeadScene` in `scene-reader-core.ts`) downloads missing bytes; known bytes are reused.
5. **Sweep.** The daily `cleanupV2Scenes` deletes a file only if it is older than 1 day and referenced by neither the head nor a retained version (B30). A client that saves after a long offline stretch re-checks and re-uploads files the head does not reference.

`readHeadScene` reports `missingFileIds` (listed files whose bytes could not be downloaded). Bulk export uses `unavailableImageIds()` and fails that board, retryably, when a visible element needs an image that neither the cloud nor local bytes supply (B80). Thumbnails and the presentation page render without the missing image.

### 4.5 Deletions

- Excalidraw tombstones (`isDeleted: true`, bumped version) stay in `elements`.
- `tombstoneVanished` in `scene-adapter.ts` turns an element that disappeared after a real interaction into a versioned tombstone (B01).
- At save time `pruneTombstones` drops tombstones older than 30 days (`TOMBSTONE_HORIZON_DAYS`); `rebaseStaleLocal` re-bases a local copy older than that horizon. There is no deletion ledger.
- A deleted project gives a read-only "Project deleted" view (`V2Access.projectDeleted`).

## 5. User-visible editor features

### 5.1 Canvas and tools (`components/board-canvas.tsx`)

| Feature | Notes |
|---|---|
| Stock tools, image tool on, object snapping on | `UIOptions`, `aiEnabled={false}`, embeds limited to `https:` |
| Slide frame tool, slide labels, frame → slide conversion | Patched `frameTool` / `getFrameLabel`; slide frames cannot be title-edited (`scene-adapter.ts` `onChange`) |
| Duplicating slides copies speaker notes | `copySlideNotes` |
| Slides panel with History button | `SlidesPanel` in the docked sidebar |
| Library with starter libraries | `library.ts` |
| Auto zoom-to-content on open | `triggerAutoCenter` (`use-canvas-interaction.ts`) |
| Theme follows the app (toggle hidden) | `use-editor-environment.ts` |

### 5.2 Main menu (`components/board-main-menu.tsx`)

Open file (editors), Save to active file, Export, Save as image, Search, Help, Clear canvas (editors), Change canvas background (editors). The stock LoadScene, ToggleTheme, Socials, live-collaboration trigger and Excalidraw+ links are hidden.

### 5.3 Import and export

| Feature | Location |
|---|---|
| Open file (menu, Ctrl/Cmd+O, hidden input `.excalidraw,.json,.png,.svg`), drag-and-drop | `use-scene-import.ts` |
| Import replaces the scene as one undoable edit that wins LWW, saved with reason `import` (B05) | `imports.apply` → `replaceSceneTransform` (`merge.ts`) |
| Export, Save as image | Stock Excalidraw |
| "Make a copy" | `use-make-copy.ts`: create board → `ensureBoardInCloud` → `sceneReader.seedNewBoard` |

### 5.4 Autosave and status

- **Debounce.** 450 ms (`SAVE_DEBOUNCE_MS`). The local IndexedDB record is written immediately.
- **Labels** (`status-map.ts`): Loading board, Saving, Synced locally, Synced, Sync failed, Conflict, Project deleted. Editors see `SyncStatusDropdown`, viewers `BoardInfoDropdown`.
- **Conflict** appears only when the head's object fails validation (`invalid-scene`). The dropdown offers "Keep Local Version", which calls `actions.resolveConflict` (re-read and merge). The v1 recovered-draft actions are gone.

### 5.5 Undo and redo

- Stock Excalidraw history.
- Cleared on `undoReset$` (disconnect, `offline`), on restore, on board change and on unmount (B62). A solo → collab upgrade keeps it.
- Remote applies use `captureUpdate: NEVER` (`applyRemote` in `scene-adapter.ts`); import uses `IMMEDIATELY`.

### 5.6 Read-only and gated modes

`viewModeEnabled` = `isReadOnly || isSpectator || isRefreshingAfterReconnect || restorationBlocked`. The collaboration banner is informational and does not freeze the canvas.

`isReadOnly` is true for viewers, for a deleted project, and for a loaded session whose `status.readOnly` is `not-downloaded`, `blocked` or `invalid-scene` (`reconnecting` has its own banner).

| State | Where |
|---|---|
| "View only" header, Make a copy | `board-header.tsx` |
| Spectator banner (room at 10 live editors) | `editor-banners.tsx` |
| Collaboration and refreshing banners | `editor-banners.tsx` |
| Present role → `PresentationView` | `board-editor.tsx` |
| Access denied, not found, load failed with Retry | `board-status-screens.tsx` |

### 5.7 MCP-driven operations

The bridge lives in `features/mcp-bridge` (`use-mcp-bridge.ts`, `operation-dispatch.ts`, `operation-handlers.ts`, `workspace-operation-handlers.ts`, `editor-operation-context.ts`, `slide-data-operations.ts`). Mutations are refused when `bridge.canMutateCanvas()` is false. See [slides-presentation-mcp.md](slides-presentation-mcp.md).

### 5.8 Offline

| Behaviour | Where |
|---|---|
| Edits save to IndexedDB; the cloud save waits for connectivity | `v2-board-session.ts`, `cloud-scene-store.ts` |
| Reopening offline shows the last downloaded scene plus pending edits | `LocalSceneStore.read` in `load()` |
| A board never downloaded on this device is read-only (`not-downloaded`, B10) | `v2-board-session.ts`, `session-parts.ts` (`readOnlyAfterFailedLoad`) |
| After reconnect the head is re-read from the server before edits resume (`reconnecting`, B60) | `recover()` (`session-recovery.ts`) / `refreshFromServer()` |
| Offline ends the undo session | `undoReset$` |

Local-only (guest) boards open even when the build has no Firebase configuration: `useBoardSession` falls back to `localKeyValueBackend()` when `defaultBoardCoreServices()` returns null. Their status is "Synced locally"; it is `pending` (and the leave guard warns) only while a device write is in flight.

### 5.9 Header (`components/board-header.tsx`)

Breadcrumb (Workspace / project / board name), inline rename (max 60 characters), Share button, collaborator avatars, sync-status or board-info dropdown. Owners rename through `workspaceApi.renameBoard` (plus `saveShareConfig` for shared boards); editors through the `renameBoardV2` callable.

## 6. Key flows

### 6.1 Open a board

```mermaid
flowchart TD
  A["boardId / auth / accessRevision changes"] --> B["reset per-board state, boardEpoch++"]
  B --> C["resolveV2BoardAccess: workspace store + share policies"]
  C -- denied / not-found --> X["status screen"]
  C -- allowed --> D{"cloud board with sceneHeads/{id}?"}
  D -- "no head, owner/editor" --> M["ensureBoardInCloud (new private board)<br/>ensureV2Head → migrateBoardToV2"]
  D -- "no head, viewer" --> MV["ensureV2Head; failure → 'Could not load board'"]
  D -- "yes, or local-only" --> S
  M & MV --> S["useBoardSession → session.load()"]
  S --> L["local record + head object + files<br/>merge pending edits LWW; recover abandoned room records"]
  L --> I["initialData via prepareInitialElements (restoreElements, B04)"]
  I --> K["mount Excalidraw key=boardId:canvasEpoch; auto-centre"]
```

Opening writes nothing (B02). The exceptions are the lazy migration (server side), the one-time v1 draft import, and recovered room records; the last two only for editors.

### 6.2 Edit and save

```mermaid
flowchart TD
  U["user gesture → userHasInteractedRef"] --> O["Excalidraw onChange"]
  O --> Q["flush queued remote updates; sceneSession.publish"]
  Q --> G{"applying remote, before interaction, or !canEdit?"} -- yes --> Z["absorb"]
  G -- no --> T["tombstoneVanished"] --> SL["session.saveLocal(scene)"]
  SL --> E{"same content as the session's view?"} -- yes --> Z
  E -- no --> LW["LocalSceneStore.writeLocalEdit (pending)"]
  LW --> RB["room.broadcast (collab mode)"]
  LW --> DB["CloudSceneStore.enqueue (450 ms)"]
  DB --> UP["upload new files once; upload scene object"]
  UP --> TX["transaction: head.revision == base? → revision + 1"]
  TX -- conflict --> MG["delete own upload; adopt newer head; merge LWW; retry (≤ 6, jitter)"] --> UP
  TX -- ok --> ACK["markPersisted (only if nothing newer); status Synced"]
```

A permission-denied commit is re-checked against a fresh server head: if the head moved, it is treated as a conflict (`fe2e2b0`); otherwise the store goes to `blocked`. A head snapshot that carries our own unconfirmed upload becomes the base without being replayed to the editor (`d70c5b5`).

### 6.3 Remote update

`remote$` → `adapter.applyRemote`: merge LWW with the rendered scene, keep fractional-index order, `updateScene` with `NEVER`, add files. Updates are queued while Excalidraw is not mounted or the user is mid-gesture (`isGestureActive`). The remote-apply guard ends on the next animation frame, or after `GUARD_FALLBACK_MS` (100 ms) in a hidden tab (`ca0c937`). The adapter then re-offers the canvas to `saveLocal`, so an edit made inside the window is kept.

### 6.4 Import a `.excalidraw` file

```mermaid
flowchart LR
  A["Ctrl/Cmd+O, menu, or drop"] --> B{"canImport and not restore-gated"}
  B -- no --> X["ignore"]
  B -- yes --> C["imports.begin(): epoch, request, uid"]
  C --> D["loadFromBlob"] --> E{"imports.isApplicable(context)?"}
  E -- no --> X
  E -- yes --> F["replaceSceneTransform: imported elements win LWW,<br/>others tombstoned"]
  F --> G["updateScene(IMMEDIATELY); adapter.save('import')"]
```

### 6.5 Conflicts

There is no conflict view for valid scenes. Concurrent saves, offline edits and restores all merge per element by LWW (`mergeElements`). The `conflict` status remains only for a head object that fails validation.

### 6.6 Leaving the page

`use-leave-guard.ts`: `visibilitychange` and `beforeunload` call `edits.flush()` (`session.flush()`). `beforeunload` prompts while `hasUnsavedChanges` holds (pending cloud changes, error or conflict; for local-only boards only while a device write is still in flight, contract 44). In-app navigation awaits the flush, then asks for confirmation if still unsaved.

## 7. Invariants the code relies on

1. **No save without interaction** (B02, B65): `onChange` absorbs load normalization until `userHasInteractedRef`; import, MCP and slide commands set it explicitly.
2. **Remote applies are not edits** (B34, B41): `NEVER`, a guard window, and the session's echo check (`saveLocal` ignores content it already knows).
3. **One save at a time, bound to one board and user**: `CloudSceneStore` is single-flight and checks its context; `dispose` stops writes.
4. **Older acknowledgements never clear newer edits** (B07): `markPersisted` clears `pending` only for the acknowledged snapshot.
5. **Never save a board whose cloud scene was never downloaded** (B10).
6. **Immutable objects, CAS head**: objects are never overwritten; the head moves by exactly one revision per commit; the checkpoint trigger never deletes the object the head points at.
7. **Imports and restores win LWW**: `replaceSceneTransform` gives every target element a version above the current one and tombstones the rest.
8. **Viewers never persist**: `canWrite()` gates save, peer fallback and broadcast.

## 8. Cross-area touchpoints

| Area | Touchpoints |
|---|---|
| Collaboration | `LiveRoomController` via `session.room` (`mode$`, `peers$`, `spectator$`, `setCursor`); see [realtime-collaboration.md](realtime-collaboration.md) |
| History | `session.history` → `createV2HistorySource` → `HistoryDialog`; see [version-history.md](version-history.md) |
| Slides and notes | `sceneSession` feeds `SlidesPanel` and the presentation; notes via `notes-store.ts` (`readCurrentBoardNotes`, `readVersionBoardNotes`, `restoreBoardNotes`, `copySlideNotes`) |
| MCP bridge | `useMcpBridge` with `persistence.bridge`; `sendScene` after local edits |
| Sharing | `readSharePolicy`, `sharingService.subscribeToSharedBoard`, `getShareConfig`/`saveShareConfig` (owner rename), `ShareModal` |
| Workspace | `workspaceApi.loadBoard`, `renameBoard`, `ensureBoardInCloud`; `workspaceStore.bootstrap`/`listProjects` |
| Functions | `migrateBoardToV2` (via `ensureV2Head`), `renameBoardV2` (editor rename), `slideNotes`; triggers `checkpointSceneHead`, `cleanupV2Scenes` |
| Fonts | `scheduleWhiteboardFontPreload` (`use-editor-environment.ts`); the patch exports `registerCustomFonts`/`loadCustomFonts` |

## 9. Observed risks

The earlier risks R1–R12 described v1 code (`enqueueSceneSave`, `pendingSceneRef`, `scene-assets.ts`, `scene-service.ts`, the MCP switch inside `board-editor.tsx`, `normalizedBoard` sync states). That code was deleted or rewritten in Phase 1 (`fc3513b`, which also fixed H1, H2, M1 and M2 with regression tests) and Phase 3 (`69bfa2c`). What still applies:

| # | Location | Risk |
|---|---|---|
| R1 | `scene-adapter.ts` `applyRemote` | Remote updates wait while a gesture is active, so a very long gesture delays convergence for that tab. This is deliberate: an `updateScene` mid-gesture drops Excalidraw's in-progress element. |
| R2 | `cloud-scene-store.ts` | Each save uploads the whole compressed scene (ADR 008 trade-off); fine for boards up to tens of MB. |
| R3 | `features/mcp-bridge` | The bridge connects to `ws://127.0.0.1:8787` unless `VITE_MCP_BRIDGE_URL` is set; see the MCP area doc for bridge authentication. |
| R4 | `use-access-watch.ts` | Opening a shared board attaches up to four small Firestore listeners (board and project views and member records), about 2–5 extra reads per open. Each change re-reads the policies once (debounced). |
| R5 | `library.ts` | Starter libraries are fetched from `libraries.excalidraw.com` on every open until the user changes the library. |

### Doc and code disagreements

| Doc | Claim | Code |
|---|---|---|
| `docs/decisions/002-storage-seam-and-local-indexeddb.md` | `IndexedDbWorkspaceStore` holds board content | `RxDbWorkspaceStore` holds metadata only; v2 scenes live in `local-scene-store.ts` |
| ADR 006, both ADR 007s, `docs/features/image-upload-persistence.md` | Chunked scenes, the `boardAsset` callable, upload receipts | Superseded by ADR 008; images are read with `getBytes` from `boards/{id}/files/*` |
| `patches/README.md` | Lists the ICO, cursor, slide frame, sidebar and resize changes | Does not mention the font hunks (see Appendix) |

## Appendix: what each Excalidraw patch hunk does

| Hunk (patch lines) | Change | Why |
|---|---|---|
| 5-12, 14-24, 26-36 | Font string includes the registered `genericFamily`; re-measure text when a custom face loads; skip loading app fonts unless the scene or picker needs them | Custom whiteboard fonts (`features/fonts`) render with a correct fallback and do not download eagerly |
| 38-45 | `ElementsChange` forces applying an explicit `customData: undefined` | Undo can restore a frame that had no custom data (slide conversion) |
| 47-54 (+prod) | Accept `image/vnd.microsoft.icon` | Chrome reports `.ico` files with this MIME type |
| 60-93 | Font picker label quote strip; load all faces on picker open; tolerate `fonts.load` failure and trigger a redraw | Picker previews and offline font failures |
| 95-122 | Slide variant in ShapesSwitcher ("Components" → host `frameTool` item, `data-testid="toolbar-slide"`) | Slide frames as a first-class tool |
| 123-140 | `withInternalFallback` uses the subscribed `renderCount` | Prevents duplicate host and fallback sidebars after desktop/mobile remounts |
| 141-157 | `DefaultSidebar` `header` prop | Host-supplied sidebar header (Slides panel) |
| 158-165, 175-182 | `frameToolVariant` reset by the Frame action; set by `setActiveTool({frameVariant})` | Keep Frame and Slide intent separate |
| 166-174 | Frame title uses `getFrameLabel` | Derived slide numbers without renaming frames |
| 183-191 | Stamp `customData` on frame creation for the slide variant | Metadata and creation in one undo step |
| 193-254 | Replace the image-preview cursor with `move` after decode | Avoids a thumbnail encode; reliable cursor for all formats |
| 255-265 | ResizeObserver re-renders on breakpoint change | Device context and pin controls stay current on resize |
| 266-274 | Forward `frameTool`/`getFrameLabel` through `ExcalidrawBase` | Props reach `App` |
| 275-317 (+ prod 376-425) | Export `registerCustomFonts`, `loadCustomFonts` | App font registration and retry |
| 319-425 | Same changes in minified `dist/prod` | Production bundle parity |
| 426-472 | d.ts additions for the above | Typing |
