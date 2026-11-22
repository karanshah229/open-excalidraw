# Board editor and client-side scene persistence

Scope: the `/boards/$boardId` editor route, the client scene codec/transport, image asset hydration, the local RxDB workspace store, the local scene merge, and the Excalidraw patch. Board history (`packages/storage/src/board-history.ts`), collaboration, sharing, slides and the MCP server are documented by other areas; they appear here only as touchpoints.

All line references are relative to the repository root and were taken from the tree at commit `fcddd8b`.

## 1. Purpose and summary

`BoardEditor` (`apps/whiteboard/src/routes/board-editor.tsx:238`) is a single React component that mounts Excalidraw and owns every client-side concern around one board:

- **Loading.** It reads the local board (RxDB/IndexedDB, through `workspaceApi`) and the authorized cloud share/scene in parallel, merges them per element, hydrates image bytes, then mounts Excalidraw with `initialData` (`board-editor.tsx:1432-1747`).
- **Saving.** Each user `onChange` is reconciled, compared by signature and debounced 450 ms. It is then saved through one serialized promise chain, either to the owner's local workspace (which queues cloud sync) or to a shared-recipient draft plus a shared-scene commit (`board-editor.tsx:2557-2846, 2912-3054`).
- **Staying consistent.** It subscribes to the cloud scene head, the share policy and the owner's cloud scene. It reacts to restore fences, generation changes, reconnects and collaboration transitions. When it cannot reconcile safely, it goes read-only ("Conflict" or "Project deleted").
- **Host features.** These include the header breadcrumb and rename, sync-status menu, conflict recovery, share and history dialogs, slide frames, `.excalidraw` import, the local MCP WebSocket bridge, and leave-page protection.

Cloud scenes are stored as immutable, content-addressed chunks under `boardScenes/{boardId}`. `sceneService` (`apps/whiteboard/src/features/scenes/scene-service.ts:492`) reads them under a server read pin and publishes new revisions through a staged-upload plus `commitBoardScene` compare-and-swap. Image bytes never travel inside scenes. `storeSceneAssets` and `restoreSceneAssets` (`apps/whiteboard/src/features/assets/scene-assets.ts:25,101`) move them through the `boardAsset` callable.

## 2. File inventory

Line counts are physical lines (`wc -l`).

| File | Lines | Responsibility | Key exports |
|---|---|---|---|
| `apps/whiteboard/src/routes/board-editor.tsx` | 3762 | Board route: load/merge/hydrate, autosave, conflict/restore gating, subscriptions, MCP bridge, import, header UI, Excalidraw mount | `BoardEditor` |
| `apps/whiteboard/src/features/scenes/scene-service.ts` | 1103 | Chunked scene transport: pinned reads, manifest/chunk verification, in-memory caches, idempotent commit with CAS/backoff, named versions and generation-reset restore calls, head subscription | `sceneService`, `SceneGenerationError`, `SceneHead`, `LoadedScene`, `NamedSceneVersion`, `PreparedSceneRestore` |
| `apps/whiteboard/src/features/scenes/import-scene.ts` | 35 | Turn an imported file into LWW-winning edits plus tombstones for replaced elements | `replaceSceneElements`, `replaceSceneElementsAndDeletionLedger` |
| `apps/whiteboard/src/features/scenes/scene-signature.ts` | 26 | Dirty-check signature (**not imported by app code**; only `tests/remote-scene-autosave.test.ts:4`) | `getSceneSignature` |
| `apps/whiteboard/src/features/scene/scene-session.ts` | 45 | Observable scene snapshot for slides/presentation consumers, fingerprinted to avoid redundant notifications | `createSceneSession`, `SceneSnapshot` |
| `apps/whiteboard/src/features/assets/scene-assets.ts` | 122 | Image upload (stat then upload, de-duplicated) and authorized byte hydration through `boardAsset` | `requestBoardAsset`, `storeSceneAssets`, `restoreSceneAssets` |
| `apps/whiteboard/src/features/workspace/board-loading.ts` | 21 | Decide whether a failed share lookup blocks opening a board | `resolveBoardSharing` |
| `packages/storage/src/index.ts` | 748 | `WorkspaceStore` seam and its RxDB (Dexie/IndexedDB) adapter. Projects board documents committed by `boardHistoryStore`. Handles sync status, acknowledgement and cloud-apply merges | `WorkspaceStore`, `RxDbWorkspaceStore`, `BoardScene`, `BoardDocument`, `BoardFile`, `BoardSyncStatus`, `Project`, `Board`, `setWorkspaceIdentity`, re-exports `mergeBoardScenes` and `board-history` |
| `packages/storage/src/scene-merge.ts` | 65 | Per-element version/nonce merge of two scenes, including deletion-ledger rules | `mergeBoardScenes` |
| `patches/@excalidraw__excalidraw@0.18.1.patch` | 472 | pnpm patch of Excalidraw 0.18.1 dist (dev + prod + d.ts) | adds props `frameTool`, `getFrameLabel`, `DefaultSidebar.header`; exports `registerCustomFonts`, `loadCustomFonts` |
| `patches/README.md` | 23 | Rationale for the patch (ICO MIME, cursor, slide frames, sidebar) | n/a |

The patch is wired in `pnpm-workspace.yaml:6-7` (`patchedDependencies`).

## 3. Structural map of `board-editor.tsx`

### 3.1 Module-level helpers (outside the component)

| Lines | Item | Notes |
|---|---|---|
| 1-89 | Imports | Pulls in collaboration, sharing, history, slides, MCP-bridge, fonts and storage seams. `HistoryDialog` is deliberately eager so history works offline (84-87). |
| 91 | `slideFrameTool` | `{ label: 'Slide', createCustomData: newSlideData }`, passed to the patched `frameTool` prop |
| 93-138 | Library | `LIBRARY_STORAGE_KEY = 'agentic-whiteboard:library:v1'`; `loadLibraryItems` reads localStorage, else fetches 3 starter libraries from `libraries.excalidraw.com` |
| 100-117 | `EditorStatus`, `statusLabel` | Maps `BoardSyncStatus` to header text (`local-only` becomes "Synced locally", `sync-blocked` becomes "Project deleted") |
| 110 | `BoardContextChangedError` | Thrown or swallowed when board, account or epoch changed under an async task |
| 140-151 | `getCanvasOffsets` | Padding for zoom-to-content |
| 153-183 | `getFilenameWithExtension`, `copyToClipboard` | "Copy file name" breadcrumb button |
| 185-215 | `getSceneSignature` | Local copy that **includes `deletionLedger`**. Files are reduced to `[id, mimeType, hasDataURL]`; `updated` is stripped |
| 217-224 | `getSceneContentSignature` | Same, minus `version`, `versionNonce`, `updated` and `lastModifiedBy`. Detects remote "transport-only" changes |
| 226-230 | `prepareInitialElements` | `restoreElements(elements, null)`, never the skeleton converter (frame reload fix) |
| 232-236 | `createConnectionSessionId` | Fresh per page for RTDB sessions and presence |

### 3.2 Component sections, in source order

| Lines | Section | What it does |
|---|---|---|
| 239-251 | Route and context | `boardId`, router, query client, theme, auth, `sceneSession = useMemo(createSceneSession, [boardId])` |
| 252-334 | Core refs and state | See §3.3. `setRestorationGate` (304-330) records the gate base, publishes `setHistoryEditingState`, cancels the save timers, and invalidates in-flight imports |
| 335-432 | `handleCollabConnectionChange` | On disconnect it clears undo. On reconnect it raises the reconnect barrier, then `sceneService.loadFresh`. Generation mismatch leads to Conflict. Dirty local edits lead to Conflict, unless the history protocol and same generation allow reconciliation. Otherwise it re-hydrates the canvas with `CaptureUpdateAction.NEVER` |
| 434-450 | Undo-session effects | Clear Excalidraw history on `offline`, on board change and on unmount |
| 452-472 | Interaction tracker | Capture-phase `pointerdown`, `keydown`, `drop` and `paste` inside `.excalidraw` (excluding history UI) set `userHasInteractedRef` |
| 474-536 | Auto-centre | `zoomToContentWithPadding`; `triggerAutoCenter` polls up to 100×40 ms until the canvas has a size and a non-zero scroll |
| 537-538 | `slideDataHandler` | MCP slide operations; cleared when the board or user changes |
| 539-553 | Access state | `isReadOnly`, `presentationConfig`, `isSharedBoard`, `accessDenied`, `boardNotFound`, `boardLoadFailed`, `accessRevision`, `activeSessions` |
| 556-599 | Active-session lobby | Registers this tab in RTDB `activeSessions` and subscribes to the list (shared boards only) |
| 601-659 | Lazy collaboration and `onRemoteSceneApply` | Collaboration turns on when there are ≥2 sessions. `onRemoteSceneApply` brackets remote `updateScene`. It keeps `applyingRemoteSceneRef` true until the next animation frame and adopts the post-normalization signature. Through `persistRemoteSceneRef` it optionally mirrors converged state to cloud (non-history-protocol boards only) |
| 660-687 | `useCollaboration(...)` | Returns `activeCollaborators`, `onPointerUpdate`, `broadcastChanges`, `broadcastCanonicalScene`, `isSpectator` |
| 689-807 | `board-sync:{boardId}` listener | After the outbox acknowledges (`synced`/`sync-failed`), it waits up to 5 min for pending outbox entries. It then loads the canonical head, merges live RTDB elements with LWW, seeds RTDB through `broadcastCanonicalScene` and applies the result. A second branch handles leaving generation-conflict mode |
| 809-820 | DEV-only `window.__lazyCollab` | Test hook, assigned during render |
| 822-849 | Account switch and sign-in | Used by `AccessDenied` |
| 851-995 | Board metadata and rename | `finishEditingName` (892-990) has three paths. An owned document uses `workspaceApi.renameBoard` with `nameRevision`/`expectedFence`, then syncs to the share. A history-protocol shared board seeds `boardHistoryStore` from the cloud if needed, then `boardHistoryStore.save` plus the `updateBoardContent` callable. A legacy shared board uses a direct `boardShares` update |
| 997-1070 | Conflict recovery actions | `keepLocalConflict`, `getRecoverableConflictScene` (local conflict doc or shared draft), `saveConflictAsNewBoard` (new "Recovered boards" project/board), `downloadConflictDraft` (`serializeAsJSON` to `.excalidraw`) |
| 1072-1079 | Header portal slots | `#header-nav-slot` and `#header-status-slot` are looked up during render; a re-render is forced on auth change |
| 1081-1089 | Theme sync | Pushes `resolvedTheme` into Excalidraw |
| 1091-1097 | `initialData` state | The canvas mounts only once this is non-null |
| 1099-1135 | History source effect | Chooses `localHistorySource` or `cloudHistorySource` (cloud only after `historyGeneration` is known) |
| 1137-1299 | `restoreHydrateRef.current` | Single-flight replacement hydrate after a restore. Steps: (1) verify the server head; (2) decide whether a replacement was published; (3) read the snapshot; (4) `applyCloudRestore`; (5) replace note drafts; (6) reset all refs and remount Excalidraw (`canvasEpoch++`); (7) wait up to 15 s for a new API; (8) lift the gate |
| 1301-1412 | `boardScenes/{id}` head listener | Only server snapshots with `historyProtocolVersion === 1` are used. Sets `historyProtocolRef` and `historyHeadRef`. Seeds the history baseline once (`loadDeferredCloudNotes`). Publishes generation/fence. Drives the restore gate and hydrate. A permission error leads to Project deleted or access denied |
| 1414-1422 | Deferred cloud notes | Loads after first paint and on `online` |
| 1424-1430 | Restore retry | Retries a failed hydrate on `online` |
| 1432-1747 | **Main load effect** | See §6.1. Resets ~30 refs/states, reads local plus share in parallel, then takes Case 1 (cloud share authoritative, 1520-1663), Case 2 (local-only, 1666-1734) or Case 3 (not found, 1737). Cleanup clears `saveTimer` only |
| 1749-1754 | Denied-access reauthorization | Subscribes to share changes while denied, bumping `accessRevision` |
| 1756-1911 | Shared-board subscription | Policy changes recompute `canEdit`. Revocation leads to denied or Project deleted. A generation change with local edits leads to Conflict. Image file maps are merged. Scene snapshots are reconciled per element when idle. `initialData` is rebuilt when access is recovered |
| 1913-1995 | Owned cloud-scene subscription | `workspaceApi.subscribeToCloudScene`: conflict status or a generation change with pending edits leads to Conflict. Otherwise it reconciles and applies, and marks Synced when nothing is pending |
| 1997-2044 | Sync-status subscription | `subscribeToBoardSyncStatus` plus a reconcile on mount and `focus`. `sync-blocked` makes the board read-only |
| 2046-2076 | `sendScene`, `sendOperationResult` | MCP bridge senders |
| 2078-2555 | **MCP bridge WebSocket effect** | Connects to `VITE_MCP_BRIDGE_URL ?? ws://127.0.0.1:8787` with backoff (5 s × 1.5ⁿ, max 60 s) and reconnects on focus. Executes ~20 operation types (§5.9) |
| 2557-2682 | `enqueueSceneSave` | Serialized save task; see §6.2 |
| 2684-2707 | `handleSaveFailure` | Keeps the scene in `pendingSceneRef`. A generation conflict leads to Conflict, plus the restore gate on the history protocol or read-only otherwise. Other failures show "Local save failed" or "Sync failed" |
| 2709-2719 | Recovered-draft replay | Re-saves a shared-recipient draft merged at load |
| 2721-2736 | `flushSave` | Cancels the debounce and saves `pendingSceneRef` immediately |
| 2738-2741 | Font preload | `scheduleWhiteboardFontPreload` once the canvas has data |
| 2743-2817 | Solo/collab transitions | Moving from solo to collab gives 700 ms of view-only (only if solo was "established" for 1 s) and flushes pending edits. Moving from collab to solo enqueues a full save from refs |
| 2819-2846 | `scheduleSave` | Sets `pendingSceneRef`. Shared recipients without a document get an immediate draft journal. Sets 'Saving' and a 450 ms debounce, then `enqueueSceneSave` |
| 2847-2890 | `persistRemoteSceneRef` | Leader-elected mirror of remote LWW convergence. The earliest non-owner session in the same generation, otherwise the owner, writes after 2 s |
| 2892-2894 | Resume pending save | Reschedules `pendingSceneRef` when the restore gate or read-only state lifts |
| 2896-2910 | `getSceneSize` | Bytes of the JSON payload for the info/status dropdowns |
| 2912-3054 | **`onChange`** | See §6.2 |
| 3056-3118 | Import | `canImportRef` and `importSceneFile` (§6.4) |
| 3120-3130 | Ctrl/Cmd+O | Capture-phase override that opens the hidden file input |
| 3132-3144 | `hasUnsavedChanges` | Computed each render, mirrored to a ref |
| 3146-3150 | Auto-centre on new `initialData` | |
| 3152-3175 | `beforeunload` / `visibilitychange` | Flushes; warns if unsaved |
| 3177-3207 | `handleMakeCopy` | "Make a copy" for viewers |
| 3209-3219 | `useBlocker` | In-app navigation: flush, then `confirm()` if still unsaved |
| 3221-3288 | `withShareDialog` | Wraps every render in `ShareModal`, the lazy `HistoryDialog` (restore callbacks) and `RestorationProgress` |
| 3290-3334 | Early returns | `PresentationView`, `AccessDenied`, "Board not found", "Could not load board" with Retry, `BoardLoading` |
| 3336-3761 | Render | Header portals, spectator, collab-transition and refreshing banners, drop-capture import, hidden file input, `<Excalidraw>` with props and `MainMenu`, `SlidesPanel` |

### 3.3 State owned by the component

**React state (31 `useState`).**

| Group | State |
|---|---|
| Lifecycle | `state` (EditorStatus), `initialData`, `canvasEpoch`, `boardLoadFailed`, `boardNotFound` |
| Access | `isReadOnly`, `accessDenied`, `accessRevision`, `isSharedBoard`, `presentationConfig` |
| Collaboration | `activeSessions`, `isTransitioningCollab`, `isRefreshingAfterReconnect` |
| History | `historyOpen`, `historySource`, `restorationBlocked`, `restorationError`, `historyGeneration`, `historyFence` |
| Header and UI | `boardMeta`, `isEditingName`, `tempName`, `copiedFilename`, `isShareModalOpen`, `isCopyingBoard`, `isSwitchingAccount`, `isSigningIn`, `isSlideStageOpen`, `importError`, `recoveredSharedScene`, slot tick |

**Refs (56 `useRef`).**

| Group | Refs |
|---|---|
| Scene mirror (source of truth for saves) | `elementsRef`, `deletionLedgerRef`, `filesRef`, `appStateRef`, `documentRef` |
| Save pipeline | `saveTimer`, `remoteSceneSaveTimer`, `saveChainRef`, `draftChainRef`, `pendingSceneRef`, `savedSignature`, `committedSignatureRef` |
| Remote apply | `applyingRemoteSceneRef`, `remoteSceneBaseSignatureRef`, `remoteSceneContentSignatureRef`, `remoteSceneApplyRafRef`, `persistRemoteSceneRef` |
| Fencing | `boardEpochRef`, `sceneGenerationRef`, `generationConflictRef` (+reason), `historyProtocolRef`, `historyHeadRef`, `restoreGateRef`, `restoreGateBaseRef`, `restoreHydrateRef`, `hydrationInFlightRef`, `baselineInFlightRef`, `historyBaselineSceneRef`, `historyReadContextRef`, `reconnectBarrierRef`, `syncRefreshRequestRef`, `importRequestRef` |
| Interaction | `userHasInteractedRef`, `awaitingInitialSceneRef`, `hasAutoZoomedRef` |
| Access mirrors | `ownedSyncBlockedRef`, `canEditBoardRef`, `isSharedBoardRef`, `accessDeniedRef`, `sharedConfigRef`, `isLazyCollabActiveRef`, `canImportRef`, `hasUnsavedChangesRef` |
| Collab transition | `prevLazyActiveRef`, `hasEstablishedSoloRef`, `transitionTimerRef` |
| MCP | `socketRef`, `operationRef` |
| DOM and API | `apiRef`, `importInputRef`, `editorShellRef`, `nameInputRef`, `sessionIdRef`, `resolvedThemeRef`, `lastUserEmailRef` |

### 3.4 Effect dependency table

| Effect (line) | Deps | Purpose |
|---|---|---|
| 434 | `[apiRef]` | Offline ends undo session |
| 440, 445 | `[boardId]` | Reset interaction flags; clear undo on board change/unmount |
| 452 | `[boardId]` | Interaction listeners |
| 538 | `[slideDataHandler]` | Clear slide handler |
| 559 | `boardId, isSharedBoard, authUser?.uid, accessDenied, boardNotFound, !!presentationConfig, getSceneGeneration` | RTDB session registration |
| 591 | `boardId, isSharedBoard, accessDenied, boardNotFound, !!presentationConfig` | Session subscription |
| 692 | `boardId, broadcastCanonicalScene, apiRef, onRemoteSceneApply` | `board-sync:` recovery |
| 1073 | `[authUser]` | Portal slot re-render |
| 1081 | `[resolvedTheme]` | Theme push |
| 1104 | `boardId, !!boardMeta, historyIsLocal, historyGeneration!==undefined, authUser?.uid, accessDenied, !!presentationConfig, isReadOnly` | History source |
| 1301 | `boardId, !!initialData, historyIsLocal, accessDenied, !!presentationConfig, setRestorationGate` | Head listener (reads `isReadOnly` and `boardMeta` from a stale closure, see §9) |
| 1414 | same as 1301 minus `setRestorationGate` | Deferred notes |
| 1424 | `[restorationError]` | Online restore retry |
| 1432 | `boardId, authUser?.email, authUser?.uid, accessRevision` | Main load |
| 1751 | `boardId, accessDenied, isSharedBoard, authUser?.uid` | Reauthorization |
| 1756 | `boardId, isSharedBoard, authUser?.email, authUser?.uid` | Share subscription (uses `resolvedTheme` at 1874, not a dep) |
| 1913 | `boardId, !!initialData, isSharedBoard, authUser?.uid, accessDenied, boardNotFound, state==='Project deleted'` | Owned cloud scene |
| 1997 | `boardId, isSharedBoard, !!initialData` | Sync status |
| 2078 | `isReadOnly, sendScene, authUser, boardId, boardMeta?.projectId, !!presentationConfig, accessDenied, boardNotFound, !!initialData, slideDataHandler, resolvedTheme` | MCP socket (re-connects whenever any of these change) |
| 2709 | `recoveredSharedScene, initialData, isReadOnly, accessDenied, enqueueSceneSave, handleSaveFailure` | Draft replay |
| 2738 | `[initialData]` | Font preload |
| 2751, 2764, 2772 | `initialData, isLazyCollabActive` / `[]` / `isLazyCollabActive, flushSave, enqueueSceneSave` | Collab transitions |
| 2892 | `restorationBlocked, isReadOnly, scheduleSave` | Resume pending save |
| 3120 | `[]` | Ctrl+O |
| 3146 | `initialData, triggerAutoCenter` | Auto-centre |
| 3152 | `flushSave, isReadOnly, !!presentationConfig, accessDenied` | Unload/visibility |

## 4. Data model

### 4.1 Scene shape

`BoardScene` (`packages/storage/src/index.ts:58-71`):

```ts
{ elements: Record<string, unknown>[]      // native Excalidraw elements incl. isDeleted tombstones
  appState: Record<string, unknown>         // persisted subset: theme, viewBackgroundColor, gridModeEnabled, objectsSnapModeEnabled
  files?: Record<string, BoardFile>         // includes deleted elements' files (undo)
  deletionLedger?: { id, version, versionNonce, firstObservedDeletedAt, compacted }[] }  // server-authored
```

- `BoardFile` (`index.ts:50-57`) is `{ id, dataURL, mimeType, created, lastRetrieved?, storagePath? }`. Cloud copies have `dataURL: ''` and a `storagePath` locator.
- The editor persists only four `appState` keys (`board-editor.tsx:2959-2964`). Scroll, zoom and selection are not saved.
- `BoardDocument = Board & { scene, formatVersion: 1 }` (`index.ts:72`).
- Local sync fields: `revision` (monotonic local token), `baseRevision`, `cloudRevisionId`, `cloudGeneration`, `cloudVersionId`, `cloudRestoreFence`, `cloudNameRevision`, `cloudScenePending`, `syncStatus ∈ {local-only, synced, sync-failed, sync-blocked, conflict}`, `syncAttempts`, `nextSyncAt`, `lastSyncError` (`index.ts:25-49`).

### 4.2 Local IndexedDB records

- **Database.** RxDB `agentic-whiteboard-v2` on Dexie (IndexedDB), `multiInstance: true`, `closeDuplicates: true` (`index.ts:121,194-227`).
  - `projects` collection: schema v1 (`index.ts:129-145`).
  - `boards` collection: schema v3 (`index.ts:147-190`). Migrations 2 and 3 are identity functions.
- **Legacy import.** A one-time, non-destructive import from RxDB-localStorage `agentic-whiteboard-v1`, run only when no board exists yet (`index.ts:250-290`).
- **Committed content.** Authoritative committed content lives in `boardHistoryStore` (`board-history.ts`, other area). The RxDB `boards` row is a **projection**:
  - `loadBoard` prefers `getCommittedContent` and re-projects on every read (`index.ts:404-415`).
  - `saveBoard` writes through `boardHistoryStore.save`, then projects (`index.ts:417-437`).
  - Projection keeps the higher `revision` (`index.ts:434-435`).
- **Shared-recipient drafts.** These are a separate IndexedDB journal keyed by Firebase uid and board (`features/sharing/shared-scene-drafts.ts`, sharing area). The editor writes them in `scheduleSave` (`board-editor.tsx:2826-2831`) and `enqueueSceneSave` (`board-editor.tsx:2610`).
- **Library.** Stored in localStorage `agentic-whiteboard:library:v1` (`board-editor.tsx:93,3690-3696`).
- **Pending commit candidate.** Stored in sessionStorage `scene-upload:v1:{uid}:{boardId}` as `{ commitId, sourceDigest, generation }` (`scene-service.ts:472-490,1061-1067`).

### 4.3 Cloud chunking (client view)

- **Codec.** Imported from `functions/src/scene-codec.ts` by relative path (`scene-service.ts:8-20`).
  - The scene is split into records: `$header`, `$appState`, one per element, one per file, and extras.
  - Records are canonical-JSON-stringified and packed into chunks of ≤512 KiB including a 4 KiB envelope reserve (`scene-codec.ts:7-8,119-172`).
  - Packing first refills each previous chunk with its surviving records, so unchanged chunks keep identical payloads and IDs. Leftover records go into new chunks.
  - A single record over budget throws (local edit retained).
- **Chunk IDs.** A reused chunk keeps its old ID. New chunks are renamed `${commitId}_${000000…}` (`scene-service.ts:977-981`). Digests are SHA hashes of payloads.
- **Manifest.** References `{chunkId, digest}` are paginated 100 per page. Limits are ≤6 pages, ≤512 chunks and ≤64 MiB encoded (`scene-service.ts:983-989`). `candidateDigest = manifestDigest(references, generation)`.
- **Head.** `boardScenes/{boardId}` holds `headRevisionId`, `generation`, `sceneFormatVersion`, `historyProtocolVersion?`, `restoreFence?`, `restoreOperationId?`, `currentVersionId?`, `boardName?`, `nameRevision?`, … (`scene-service.ts:22-37`). Clients read the head directly. They read chunks only through callables under a pin.

### 4.4 Signatures, revisions, generations and fences

| Concept | Where | Meaning |
|---|---|---|
| `savedSignature` | `board-editor.tsx:269` | Last scene state the editor has "seen" (absorbed or saved); edits are detected against it |
| `committedSignatureRef` | `board-editor.tsx:270` | Last durable state; returning to it (e.g. via undo) cancels a pending save (`3031-3038`) |
| `remoteSceneContentSignatureRef` | `board-editor.tsx:607` | Content signature after a remote apply; suppresses saving transport-only version bumps (`2967-2974`) |
| Local `revision`/`baseRevision` | `index.ts:33-36` | Optimistic local tokens; an acknowledgement for revision *r* merges instead of overwriting when `current.revision > r` (`index.ts:590,598`) |
| `cloudRevisionId` | head `headRevisionId` | Immutable published revision; commit CAS uses `expectedHeadRevisionId` (`scene-service.ts:997`) |
| `generation` | head, `sceneGenerationRef` | Incremented by restore or replace. A save against another generation throws `SceneGenerationError` (`scene-service.ts:956,1014`), which the editor turns into Conflict or a restore hydrate |
| `restoreFence` | head, `historyHeadRef` | History-protocol fence; a commit passes `expectedFence` (`scene-service.ts:999-1001`); a mismatch is rejected before upload (`957-962`) |
| `boardEpochRef` | `board-editor.tsx:278` | Client-only epoch, incremented on board load (`1433`) and restore hydrate (`1139`); every async save checks it |

### 4.5 Image and file asset lifecycle

1. **Insert.** The Excalidraw image tool or a paste/drop adds `files[fileId] = { dataURL: 'data:…', mimeType }`. The patch accepts the `image/vnd.microsoft.icon` MIME type and uses a `move` placement cursor.
2. **Track.** `onChange` stores `filesRef = files`; the signature records `[id, mimeType, hasBytes]` (`board-editor.tsx:205-211`).
3. **Save locally.** The owner path writes `workspaceApi.saveBoard`, so full `dataURL` bytes go into IndexedDB. Shared recipients journal a draft that includes bytes.
4. **Upload.** The cloud sync path (history-sync or sharing-service) calls `storeSceneAssets(scene, assetRoot, projectId, {expectedGeneration, expectedFence})` (`scene-assets.ts:25-98`):
   - Parse `boardId` from the asset root (`users/{uid}/boards/{id}/assets` or `boards/{id}/assets`).
   - Check the history gate, read the head with `getDocFromServer`, and check generation.
   - Each file follows one of three paths:
     - **Receipt.** A file whose `storagePath` already equals the destination, or is the same board's private-root locator, is kept with bytes stripped (`57-62`).
     - **De-duplicated upload.** Otherwise, run `stat`; if the object is missing, run `upload` (bytes from `dataURL`, or hydrated from the old locator). Uploads are de-duplicated by `storagePath` in a module-level `Map` capped at 256 (`64-92`).
     - **Size limit.** Files ≥10 MiB throw (`77`).
   - Result: `{ ...file, dataURL: '', storagePath }`.
5. **Hydrate.** `restoreSceneAssets(scene, knownFiles, contextId?)` (`scene-assets.ts:101-122`):
   - Files that already have bytes, or have no locator, pass through.
   - Known bytes with the same MIME type are reused.
   - Otherwise it calls `boardAsset` `read`; missing bytes throw.
6. **Delete.** Deleting an image element only tombstones the element; files stay in `scene.files` for undo, and there is no client garbage collection (consistent with ADR 003).

### 4.6 Deletion and tombstones as the client sees them

- **Excalidraw tombstones.** An element with `isDeleted: true` and a bumped `version` stays in `elements`.
- **Synthesized tombstones.** `onChange` treats any element in the stable base (`documentRef.scene.elements` or `elementsRef`) that is missing from Excalidraw's list as deleted. It re-adds it with `isDeleted: true, version+1, new nonce` (`board-editor.tsx:2930-2943`). This happens only after real user interaction and not during a remote apply.
- **Deletion ledger.** The ledger is server-owned:
  - Uncompacted entries mirror an existing full tombstone with the same version and nonce.
  - Compacted entries replace the element entirely.
  - The client merges ledgers through `reconcileElementsAndDeletionLedger` (collaboration area) in `onChange` (`2944-2949`, `3018-3023`), load (`1544-1549`, `1567-1572`) and subscriptions (`1841-1846`, `1958-1963`).
  - `sceneService.commit` always takes the **base** ledger from the cloud and never the local one (`scene-service.ts:968-971`).
- **Local merge rules.** `mergeBoardScenes` (`scene-merge.ts`) validates both ledgers:
  - Valid IDs and integers, no duplicates.
  - A compacted entry must not coexist with its element (`51`).
  - An uncompacted entry must match a deleted element exactly (`52-54`).
  - The merge is per ID: a higher version wins; on equal versions the lower `versionNonce` wins. Ties between ledger forms prefer the compacted record and the earliest `firstObservedDeletedAt` (`8-35`).
  - Local `appState` and files override remote (`61-64`).
- **Board and project tombstones.** These surface as `syncStatus: 'sync-blocked'`, which the editor shows as "Project deleted" and read-only (`board-editor.tsx:1488-1494,1594,2003`). `upsertBoardMetadata` turns a remotely deleted board with pending local changes into `sync-blocked` (`index.ts:479-486`).

## 5. User-visible editor features

### 5.1 Canvas and tools

| Feature | Location |
|---|---|
| Stock Excalidraw tools, image tool enabled | `board-editor.tsx:3601-3667` (`UIOptions.tools.image: true`) |
| Object snapping on by default | `3646` |
| AI/TTD disabled | `3647` (`aiEnabled={false}`) |
| Embeds restricted to `https:` | `3648-3654` |
| Slide frame tool (Components → Slide), slide labels, selected-frame conversion | `3610-3621` plus patch (ShapesSwitcher, `App.frameToolVariant`, `getFrameLabel`) |
| Duplicating slides copies speaker notes | `3622-3641` |
| Slide frames cannot be title-edited | `2920-2926` |
| Sidebar docked preference | `3606` (`readSidebarPinned`) |
| Slides panel with History button in footer | `3711-3756` |
| Library with starter libraries and localStorage persistence | `119-138`, `3690-3696` |
| Auto zoom-to-content on open | `474-536`, `3146-3150`, `3687-3688` |
| Theme follows the app theme (toggle hidden) | `1081-1089`, `3665` |

### 5.2 Main menu customised from stock

`board-editor.tsx:3698-3710`. Items shown:

- Open file (custom, replaces LoadScene; editors only)
- Save to active file (editors)
- Export
- Save as image
- Search
- Help
- Clear canvas (editors)
- Separator
- Change canvas background (editors)

Stock items not rendered: LoadScene (`loadScene: false`, `3662`), ToggleTheme (`toggleTheme: false`, `3665`), Socials, LiveCollaborationTrigger, and the Excalidraw+ links.

### 5.3 Image upload

| Behaviour | Location |
|---|---|
| Capture `files` from `onChange` | `2916`, `2952` |
| Debounced persistence | `2834-2843` |
| Upload and receipts | `scene-assets.ts:25-98` |
| Hydration on load | `board-editor.tsx:1581`, `1669`, `405`, `723`, `771` |
| Image bytes from share snapshots during live collaboration | `1831-1835` |
| ICO MIME alias and `move` placement cursor | patch hunks at `patches/...patch:47-54`, `183-254` |

### 5.4 Import and export

| Feature | Location |
|---|---|
| Open file (menu item, Ctrl/Cmd+O, hidden input accepting `.excalidraw,.json,.png,.svg`) | `3700`, `3120-3130`, `3588-3599` |
| Drag-and-drop `.excalidraw`/`.json` (capture phase; other files fall through to Excalidraw) | `3578-3586` |
| Import replaces the scene as an undoable LWW edit | `3067-3118`, `import-scene.ts` |
| Import error banner | `3600` |
| Export / Save to active file / Save as image (stock) | `3661-3664`, `3702-3704` |
| Download conflict draft as `(Recovered).excalidraw` | `1049-1070` |
| "Make a copy" into own workspace (read-only viewers) | `3177-3207`, `3448-3457` |
| Copy `.excalidraw` filename | `868-880` |

### 5.5 Autosave and status

- **Debounce.** 450 ms (`2843`). A shared recipient's draft is journaled immediately (`2826-2831`).
- **Status labels.** Loading board, Saving, Synced locally, Synced, Sync failed, Conflict, Local save failed, Project deleted (`100-117`).
  - Editors see them in `SyncStatusDropdown`; viewers see `BoardInfoDropdown` (`3475-3503`).
- **Conflict actions.** Keep local, Save as new board, Download draft (`3490-3492`).

### 5.6 Undo and redo

- Stock Excalidraw history.
- Cleared on `offline` (`434-438`), on collaboration disconnect (`339`), on board change/unmount (`445-450`) and on restore hydrate (`1247`).
- Remote and canonical applies use `CaptureUpdateAction.NEVER` (`416-419`, `755`, `793`); import uses `IMMEDIATELY` (`3105`).
- An undo that returns to the committed signature cancels the pending save (`3031-3038`).
- Some remote applies omit `captureUpdate` (`1861`, `1969`); see §9.

### 5.7 Frames

- **Load path.** Persisted frames load through `restoreElements`, which keeps `frameId` membership (`226-230`). This is the reload fix described in `docs/features/frame-reload-recovery-2026-10-05.md`.
- **Slide frames.** These are native frames tagged with `customData` at creation by the patch. Undo of a cleared `customData` is forced by the patched `ElementsChange` (`patch:38-45`).

### 5.8 Read-only, view-only and gated modes

`viewModeEnabled` is set when any of `isReadOnly || isSpectator || isTransitioningCollab || isRefreshingAfterReconnect || restorationBlocked` holds (`3642`).

`isReadOnly` is set by:

- viewer role (`1590-1596`, `1802-1806`)
- `sync-blocked` (`1701`, `2015`)
- generation conflicts (`355`, `400`, `1814`, `1938`, `1951`, `2701`)
- reconnect failure (`423`)

Other gated states:

| State | Location |
|---|---|
| Read-only header (View only badge, Make a copy) | `3441-3458` |
| Spectator banner when the room is at capacity (10/10) | `3509-3537` |
| Collab transition banner | `3538-3566` |
| Refreshing banner | `3567-3572` |
| Presentation role (renders `PresentationView` instead of the editor) | `3290` |
| Access denied, with sign-in and switch-account actions | `3292-3305` |
| Board not found | `3307-3319` |
| Load failure with Retry | `3321-3333` |

### 5.9 MCP-driven canvas operations (local bridge)

`board-editor.tsx:2095-2513`:

- Slide data operations
- `share_board` (publishes the current scene first if not yet shared)
- `add_elements`, `update_elements`, `create_slide`, `slide_command` (duplicate/earlier/later/move_before/move_after/remove), `delete_elements`, `clear_canvas`
- `set_selection`, `zoom_to_content`, `find_elements`, `group_elements`, `ungroup_elements`
- `export_image` (SVG), `insert_library_item` (architecture templates), `auto_layout`, `set_canvas_background`
- `list_projects`, `list_boards`, `create_board`, `rename_board`, `switch_board`

Mutations are refused when read-only, restore-gated or unmounted (`2148-2156`).

### 5.10 Offline behaviour

| Behaviour | Location |
|---|---|
| Owner saves stay local (`saveBoard`, then queued cloud sync) | `2575-2599` |
| Cloud scene calls reject offline | `scene-service.ts:127-129` |
| Shared recipients journal drafts and replay them on reload | `2826-2831`, `1557-1579`, `2709-2719` |
| Owner can open a cached board when the share lookup is transiently unavailable | `board-loading.ts:16-18`, `board-editor.tsx:1722` |
| Reconnect barrier blocks edits until the committed head is re-checked | `335-432` |
| `online` listeners reload notes and retry restores | `1420`, `1428` |
| Offline ends the undo session | `434-438` |

### 5.11 Keyboard shortcuts

- Ctrl/Cmd+O opens a file (`3120-3130`).
- All stock Excalidraw shortcuts apply, but `handleKeyboardGlobally` is off while Share, the slide stage, History or a restoration is open (`3645`).
- `autoFocus` is off for the same dialogs (`3644`).
- Rename input: Enter submits, Escape cancels (`3376-3400`).

### 5.12 Header

The header is portalled into the app shell.

- **Breadcrumb.** Workspace / project filter link / board name (`3338-3437`).
- **Rename.** Inline rename, max 60 characters (`882-995`, `3376-3428`).
- **Share button.** Shown to owners or on non-shared boards (`3461-3471`).
- **Other.** Collaborator avatars (`3505`).

## 6. Key flows

### 6.1 Open a board, load the scene (local + cloud), render

```mermaid
flowchart TD
  A["boardId changes / auth changes / accessRevision++<br/>board-editor.tsx:1432"] --> B["reset refs, epoch++, setInitialData(null)"]
  B --> C["workspaceApi.loadBoardWithProject (RxDB + boardHistoryStore)"]
  B --> D["sharingService.getSharedBoard(..., canonicalFromLocal)<br/>(may call sceneService.load under read pin)"]
  B --> L["loadLibraryItems() promise"]
  C & D --> E{"local syncStatus = sync-blocked?"}
  E -- yes --> NF["shared = not-found"]
  E -- no --> R["resolveBoardSharing(owner, uid, ...)<br/>board-loading.ts"]
  R --> S{"shared.status"}
  S -- restricted, not local owner --> AD["re-check local; else AccessDenied"]
  S -- allowed + config --> C1["Case 1: cloudScene = config.scene"]
  C1 --> M1["merge local doc elements + ledger (LWW)<br/>unless owned generation conflict"]
  M1 --> M2["merge shared-recipient draft if same generation"]
  M2 --> H1["restoreSceneAssets(finalScene, cloudScene.files)"]
  H1 --> P1["compute canEdit; set refs + signatures;<br/>queue workspaceStore.applyCloudBoardScene on saveChain"]
  P1 --> I["setInitialData -> mount Excalidraw key=boardId:canvasEpoch"]
  S -- not-found/unavailable + local doc --> C2["Case 2: restoreSceneAssets(document.scene)"]
  C2 --> P2["refs + signatures; read-only if conflict/blocked;<br/>syncBoardSceneToShare if signed in"]
  P2 --> I
  S -- nothing --> NB["Board not found"]
  I --> J["first onChange absorbs normalization<br/>(awaitingInitialSceneRef) + auto-centre"]
  I --> K["subscriptions: head listener 1301, share 1756,<br/>owned cloud scene 1913, sync status 1997, MCP 2078"]
```

`sceneService.load` and `loadUnshared` (used by sharing, workspace and reconnect) work as follows:

```mermaid
sequenceDiagram
  participant C as sceneService.load
  participant F as Functions (callables)
  participant FS as Firestore head
  C->>C: recentSceneCache hit and head observed or verified? return cached
  C->>F: acquireBoardSceneReadPin (ensureBoardScene once if bootstrap pending)
  C->>FS: getDocFromServer(boardScenes/id); head must equal pin rev/gen
  C->>C: loadCachedRevision (chunk + revision caches)
  alt cache miss
    C->>F: readBoardScenePage(000000..) up to 6 pages (batches of 6)
    C->>C: validate manifest consistency + manifestDigest
    C->>F: readBoardSceneChunks (8 ids per call, 6 calls in parallel)
    C->>C: verify each chunk digest, assembleScene
  end
  C->>F: renewBoardSceneReadPin every 60 s while reading
  C->>F: releaseBoardSceneReadPin (finally)
  C->>C: cacheRecentScene (30 s, 16 MiB) and return LoadedScene
```

### 6.2 Edit, autosave, chunked write

```mermaid
flowchart TD
  U["user gesture (pointer/key/drop/paste)<br/>userHasInteractedRef=true"] --> O["Excalidraw onChange(elements, appState, files)<br/>board-editor.tsx:2912"]
  O --> X{"reconnectBarrier?"} -- yes --> Z["drop"]
  X -- no --> SS["sceneSession.publish (slides see it even read-only)"]
  SS --> G{"readOnly / transitioning / restore gate?"} -- yes --> Z
  G -- no --> T["synthesize tombstones for vanished elements;<br/>reconcileElementsAndDeletionLedger"]
  T --> RA{"applyingRemoteScene?"} -- yes --> Z
  RA -- no --> SIG["signature; skip transport-only remote change;<br/>absorb if initial / no interaction / unchanged"]
  SIG --> BC["broadcastChanges (RTDB, if collab)<br/>re-reconcile post-broadcast"]
  BC --> CM{"== committedSignature?"} -- yes --> CANCEL["cancel timer, pendingScene=null"]
  CM -- no --> SCH["scheduleSave: pendingScene; draft journal if recipient;<br/>state='Saving'; 450 ms timer"]
  SCH --> ENQ["enqueueSceneSave on saveChainRef<br/>(epoch/uid/restore checks after every await)"]
  ENQ --> OWN{"documentRef (owner)?"}
  OWN -- yes --> WS["workspaceApi.saveBoard -> boardHistoryStore.save + RxDB projection<br/>-> queueSync (workspace-api)"]
  WS --> SH{"isSharedBoard?"} -- yes --> USS["sharingService.updateSharedScene"]
  OWN -- no --> DR["saveSharedSceneDraft; history-protocol: boardHistoryStore.save;<br/>updateSharedScene; acknowledgeSharedSceneDraft"]
  WS -.->|"history-sync / workspace-api:261"| CMT
  USS --> CMT
  DR --> CMT
  CMT["storeSceneAssets -> sceneService.commit"] --> PEND{"pending candidate in sessionStorage?"}
  PEND -- yes --> RES["commitBoardScene(old id) -> resolve receipt"]
  PEND -- no --> LOOP["attempt<8: load base (pinned), check generation/fence,<br/>merge elements LWW, keep base ledger, packScene(base.chunks)"]
  RES --> LOOP
  LOOP --> NOOP{"chunks identical?"} -- yes --> DONE["return base"]
  NOOP -- no --> BEG["beginBoardSceneUpload(expectedHeadRevisionId, generation, fence, counts, digest)"]
  BEG --> STG["stageBoardSceneChunk x new chunks; stageBoardScenePage x pages"]
  STG --> REM["remember candidate in sessionStorage"]
  REM --> COM["commitBoardScene -> receipt (CAS on head)"]
  COM -- revision conflict --> BACK["reload head; generation changed? SceneGenerationError;<br/>else jittered backoff, retry"] --> LOOP
  COM -- ok --> ACK["forget candidate; cache chunks;<br/>caller acknowledgeBoardScene (merge if newer local revision)"]
```

### 6.3 Image upload to persistence

```mermaid
sequenceDiagram
  participant X as Excalidraw
  participant E as BoardEditor
  participant L as IndexedDB (boardHistoryStore/RxDB)
  participant S as sync (history-sync / sharing-service)
  participant A as scene-assets.ts
  participant G as boardAsset callable
  participant K as sceneService.commit
  X->>E: onChange(files with data: URL)
  E->>E: scheduleSave (450 ms) to enqueueSceneSave
  E->>L: saveBoard(scene incl. bytes)  [or shared draft]
  L-->>S: queueSync / updateSharedScene
  S->>A: storeSceneAssets(scene, assetRoot, projectId, {gen, fence})
  A->>A: assert history gate; getDocFromServer(head); generation check
  alt file already has matching storagePath (receipt)
    A-->>S: strip dataURL
  else
    A->>G: stat(storagePath)
    alt missing
      A->>G: upload(dataURL, mimeType) (<10 MiB)
    end
    A-->>S: {dataURL:'', storagePath}
  end
  S->>K: commit(scene with locators)
  K-->>S: LoadedScene
  S->>A: restoreSceneAssets(result, knownFiles) (reuse local bytes)
  S->>L: acknowledgeBoardScene(restored)
```

### 6.4 Import a `.excalidraw` file

```mermaid
flowchart LR
  A["Ctrl/Cmd+O, menu 'Open file', or drop .excalidraw/.json"] --> B{"canImportRef and not restore-gated"}
  B -- no --> X["ignore"]
  B -- yes --> C["capture epoch, ++importRequestRef, uid, generation"]
  C --> D["loadFromBlob(file, appState, null)"]
  D --> E{"epoch/request/uid/generation/api unchanged?"}
  E -- no --> X
  E -- yes --> F["replaceSceneElementsAndDeletionLedger(current, imported, ledger)<br/>imported: version = max(own, prev, ledger+1)+1, new nonce<br/>others: tombstoned with version+1"]
  F --> G["addFiles; updateScene(captureUpdate: IMMEDIATELY)"]
  G --> H["onChange(...) -> normal autosave"]
  G --> I["scrollToContent(fit)"]
  D -- error --> ER["setImportError (role=alert)"]
```

### 6.5 Conflict and merge of local vs remote scene

```mermaid
flowchart TD
  subgraph Load["At load (1534-1597)"]
    L1["local doc conflict OR (cloud gen != local gen AND not synced)"] -->|yes| LC["generationConflict: show cloud scene, read-only, 'Conflict'"]
    L1 -->|no| LM["reconcileElementsAndDeletionLedger(local, cloud)"]
    LM --> LD{"recipient draft gen == cloud gen?"}
    LD -- yes --> LDM["merge draft, then replay save (2709)"]
    LD -- no --> LC
  end
  subgraph Live["While open"]
    SUB["share snapshot 1756 / owned cloud scene 1913"] --> GC{"generation changed?"}
    GC -- "history protocol" --> HP["ignore; head listener 1301 drives restoreHydrate"]
    GC -- "with pending edits or live collab" --> LC2["Conflict + read-only"]
    GC -- no --> RM["per-element LWW reconcile, apply if signature differs"]
    REC["RTDB reconnect 335"] --> RG{"gen mismatch or dirty local?"}
    RG -- yes --> LC2
    RG -- no --> RH["re-hydrate from loadFresh"]
    SAVE["save throws SceneGenerationError / BOARD_GENERATION_CONFLICT 2684"] --> HP2{"history protocol?"}
    HP2 -- yes --> RG2["restore gate + restoreHydrate"]
    HP2 -- no --> LC2
  end
  subgraph Store["Local store (index.ts)"]
    ACK["acknowledgeBoardScene: later local edits -> mergeBoardScenes(local, cloud)"]
    APP["applyCloudBoardScene: pending + generation differs -> 'conflict'; pending -> merge; else replace"]
  end
  LC2 --> UI["SyncStatusDropdown: keep local / save as new board / download draft"]
```

All merges use the same rule: a higher `version` wins; on equal versions the lower `versionNonce` wins. Compacted ledger records beat equivalent full tombstones.

### 6.6 Leaving the page

```mermaid
flowchart TD
  A["tab hidden (visibilitychange)"] --> F["flushSave() (async)"]
  B["beforeunload"] --> F
  B --> W{"hasUnsavedChangesRef"} -- yes --> P["preventDefault + returnValue='' (browser prompt)"]
  C["in-app navigation (TanStack useBlocker)"] --> F2["await flushSave()"] --> W2{"still unsaved?"}
  W2 -- yes --> Q["window.confirm('...Leave anyway?')"]
  W2 -- no --> GO["navigate"]
  U["hasUnsavedChanges = editable && (Saving | Sync failed | Local save failed | Conflict |<br/>pendingScene | signed-in private board 'Synced locally')"]
```

Unload handlers are not installed while read-only, in presentation mode or when access is denied (`3153`). The blocker is disabled while read-only, refreshing after reconnect, clean, or denied (`3218`).

## 7. Invariants the code relies on

1. **Serialized saves.** Every durable editor save runs on `saveChainRef` (`2569-2678`). After each await it re-checks `boardEpochRef`, the Firebase uid and `restoreGateRef` (`checkIdentity`, `2565-2568`), so late completions cannot write into another board, account or restored generation.
2. **No save without interaction.** `onChange` absorbs Excalidraw normalization, font loads and layout until `userHasInteractedRef` is true (`2976-2997`). Importing, MCP mutations and slide interactions set the flag explicitly (`3098`, `2157`, `253-256`).
3. **Remote applies are not edits.** Remote applies are bracketed by `onRemoteSceneApply('before'|'after')`; the guard lasts one animation frame (`610-659`). Transport-only remote changes are recognized by content signature (`2967-2974`).
4. **Generation and fence.** `expectedGeneration` is captured at enqueue time (`2560`).
   - Local saves reject a different `cloudGeneration` (`2579-2580`).
   - Cloud commits reject a mismatched generation or fence (`scene-service.ts:956-962`).
   - A generation change never merges automatically; it leads to Conflict or to a restore hydrate.
5. **Server-owned deletion ledger.** Cloud commits keep the base ledger (`scene-service.ts:971`); the canonical refresh keeps the loaded ledger (`736`, `779`).
6. **Immutable chunks and CAS publication.** Unchanged chunks are reused by ID. A no-op commit returns the base (`975-976`). The head advances only through `commitBoardScene` with `expectedHeadRevisionId`. Readers verify page-manifest consistency, `manifestDigest` and every chunk digest before assembling (`307-354`, `364-456`).
7. **Idempotent commit.** A candidate is recorded in sessionStorage before `commitBoardScene` (`1061-1067`) and resolved before any new candidate (`921-946`). The receipt digest and generation must match (`1076-1077`).
8. **Pinned reads.**
   - The head must equal the pin (`599-603`).
   - Every page or chunk request is wrapped in `ensureReadPin` before and after (`281-294`).
   - Caches are populated only after full assembly under a live pin (`458-470`).
   - An account change clears all caches (`223-230`).
   - Cached scenes are reused only when the head is observed or verified (`504-526`).
9. **Content-addressed images.** File IDs are treated as immutable content. A matching `storagePath` is an upload receipt. Uploads are de-duplicated per path (`scene-assets.ts:57-92`).
10. **Acknowledgement never clobbers newer edits.** `acknowledgeBoardScene` merges when `current.revision > revision` and refuses when the head changed or the board is blocked or in conflict (`index.ts:588-611`). `applyCloudBoardScene` marks a conflict on a pending generation mismatch (`index.ts:643-652`).
11. **Single remote mirror writer.** The deterministic leader is the earliest-joined non-owner session in the same generation (`2855-2860`).
12. **Imports win LWW.** Imported versions exceed both current and ledger versions (`import-scene.ts:28-33`, `4-19`).
13. **Restore hydrate.** Hydrates are single-flight (`hydrationInFlightRef`, `1138`, `1297`). Editing resumes only after a new Excalidraw API mounts and the head no longer has `restoreOperationId` (`1262-1287`).

## 8. Cross-area touchpoints

| Area | Touchpoints |
|---|---|
| Collaboration | `useCollaboration` (`660-687`); `reconcileElementsAndDeletionLedger` and `reconcileElementsLWW` (`57`); RTDB active sessions via `sharingService.registerActiveSession`/`subscribeToActiveSessions` (`559-599`); `broadcastChanges` (`3010`); `broadcastCanonicalScene` (`748`, `782`); reconnect handling (`335`) |
| History (board-history, history-service, history-sync) | `boardHistoryStore` is the committed-content authority behind `RxDbWorkspaceStore` (`index.ts:399-428`). The editor calls `boardHistoryStore.save`, `initialize`, `getCommittedContent`, `applyCloudRestore` and `listOutbox` (`920-964`, `1156-1230`, `2615-2660`, `707`). Also `HistoryDialog` (`3239-3279`), `assertHistoryMutationAllowed`/`setHistoryEditingState` (`316`, `904`, `2573`), and the events `board-history-local-save` and `board-history-fence-refreshed` |
| Slides and notes | `sceneSession` feeds `SlidesPanel`/presentation (`251`, `3731`); `convertSelectedFramesToSlides`, `createSlide`, `duplicateSlide`, `commitSlideCommand`, `normalizeDuplicatedSlides`; `copySlideNotes`, `replaceBoardNoteDrafts`, `hasDirtyBoardNotes`; the patched `frameTool`/`getFrameLabel` |
| MCP bridge | WebSocket at `VITE_MCP_BRIDGE_URL ?? ws://127.0.0.1:8787` (`2088`); `sendScene` on open, focus and every local change (`3042`); `slideDataOperations` and `createSlideDataHandler`; `generateArchitecturalTemplate`, `computeAutoLayout` |
| Sharing | `sharingService.getSharedBoard`, `subscribeToSharedBoard`, `updateSharedScene`, `syncBoardSceneToShare`, `rememberShareConfig`; shared-scene drafts; `ShareModal` receives the scene from refs (`3230`); `PresentationView` |
| Workspace | `workspaceApi.loadBoardWithProject`, `saveBoard`, `renameBoard`, `subscribeToCloudScene`, `subscribeToBoardSyncStatus`, `keepLocalConflict`, `loadDeferredCloudNotes`, `flushCloud`, `createBoard`/`createProject`; the `board-sync:{id}` event (`workspace-api.ts:274`) |
| Functions | Callables `boardAsset`, `ensureBoardScene`, `acquire`/`renew`/`releaseBoardSceneReadPin`, `readBoardScenePage`, `readBoardSceneChunks`, `beginBoardSceneUpload`, `stageBoardSceneChunk`, `stageBoardScenePage`, `commitBoardScene`, `createNamedBoardSceneVersion`, `listNamedBoardSceneVersions`, `prepare`/`fence`/`publish`/`activateBoardSceneGenerationReset`, `acquireNamedBoardSceneVersionReadPin`, `updateBoardContent`. The scene codec is imported from `functions/src/scene-codec.ts` (`scene-service.ts:20`) |
| Fonts | `scheduleWhiteboardFontPreload` (`2740`); the patch exports `registerCustomFonts`/`loadCustomFonts` used by `features/fonts/*` |
| Loading UI | `board-load:{id}` progress events from `scene-service.ts:261,356,389,445`, consumed by `components/board-loading.tsx` |

## 9. Observed risks

Severity reflects likelihood multiplied by impact, as judged from code reading only. None of these were reproduced.

### Likely bugs and races

| # | Location | Risk | Why |
|---|---|---|---|
| R1 | `board-editor.tsx:2803-2815` | Collab-to-solo flush writes a **stale `appState`** and **drops `deletionLedger`** | `appStateRef` only tracks `selectedElementIds` from `onChange` (`2953`), so a background or grid change made in the UI is reverted by this save. `void enqueueSceneSave(scene)` has no `catch`, so a failure is unhandled with no status update. |
| R2 | `board-editor.tsx:2953` | `appStateRef` is stale for all UI-made `appState` changes | It is also used by `handleMakeCopy` (`3197`), `ShareModal` (`3230`), `share_board` (`2130`), `getSceneSize` and `sendScene` (`2056`). Copies and shares can carry an outdated background color. |
| R3 | `board-editor.tsx:1432-1460` together with `2892-2894` | `pendingSceneRef` is not reset when `boardId` or auth changes | The component instance persists across `/boards/$boardId` changes (`router.tsx:32-39`, no remount key). If a flush failed (`2687`) and the user confirmed leaving, the effect at 2892 reschedules board A's scene with board B's `scheduleSave` and `documentRef`, or the recipient-draft path for B. |
| R4 | `board-editor.tsx:1861`, `1969` | Remote snapshots applied with `updateScene` without `captureUpdate` | Excalidraw 0.18 defaults to `EVENTUALLY`, so remote changes can fold into the user's next undo step. Other remote paths use `NEVER` (`418`, `755`). |
| R5 | `board-editor.tsx:2095-2513` | An operation that throws (e.g. a bad skeleton in `convertToExcalidrawElements`, `2163`) leaves `operationRef.current` set | `onChange` then never calls `sendScene` again (`3042`); the caller gets no result. `JSON.parse` (`2096`) is unguarded. |
| R6 | `board-editor.tsx:2233-2235` | Unsupported `slide_command` action returns without clearing `operationRef` | Same effect as R5 |
| R7 | `board-editor.tsx:2162-2511` | Unknown operation types get no `operation_result` | There is no final `else`; MCP calls hang until the server times out. |
| R8 | `board-editor.tsx:2483-2502` | MCP `rename_board` bypasses history fencing | Unlike `finishEditingName` (`904-909`), it passes no `nameRevision`/`expectedFence` and does not call `assertHistoryMutationAllowed`. |
| R9 | `scene-assets.ts:106-121`; `board-editor.tsx:1581`, `1669` | One unreadable image fails the whole board load | `restoreSceneAssets` throws on missing bytes inside an unbounded `Promise.all` (one callable per image, all concurrent); the load becomes "Could not load board". |
| R10 | `scene-service.ts:963-972` | A merged commit may contain both a full tombstone and a compacted ledger entry for the same ID | Elements are the union of local and base (`reconcileElementsLWW`), while the ledger is the base's. `mergeBoardScenes` rejects that combination (`scene-merge.ts:51`). Whether the server codec rejects it is unverified. |
| R11 | `index.ts:235-247`, `456`, `468` | `normalizedBoard` coerces any status other than `synced` to `local-only` | `upsertBoard` or a metadata insert of a `conflict`, `sync-blocked` or `sync-failed` document silently clears that state. Callers are in workspace-api (other area). |
| R12 | `index.ts:293-298` | `bootstrap()` is memoized forever | Its result is not invalidated by `setWorkspaceIdentity`, so a later identity can see a stale first project or board. |

### Missing or stale effect dependencies

| Location | Issue |
|---|---|
| `board-editor.tsx:1301-1412` | The head listener reads `isReadOnly` (`1314`) and `boardMeta` (`1320-1324`) from the subscription-time closure. A permission downgrade does not stop baseline seeding. |
| `board-editor.tsx:1756-1911` | Uses `resolvedTheme` (`1874`) without depending on it. |
| `board-editor.tsx:2558-2682` | `enqueueSceneSave` deps `[boardId, isSharedBoard, queryClient]` but reads `boardMeta` (`2631-2635`). |
| `board-editor.tsx:2543-2555` | The MCP socket effect depends on `isReadOnly`, `resolvedTheme` and the whole `authUser` object, so every toggle closes and reopens the bridge socket. `navigate`, `queryClient` and `boardMeta?.projectOwnerId` are used but not listed. |
| `board-editor.tsx:3044-3053` | `onChange` lists the unused `isLazyCollabActive`, causing extra identity churn. |

### Performance and memory

| Location | Issue |
|---|---|
| `board-editor.tsx:2928-3028` | Every `onChange` does a full `JSON.stringify` signature three times (`2966`, `2968`, `3028`), two full ledger reconciles, and a full-element fingerprint in `sceneSession.publish` (`scene-session.ts:29-33`). This is O(scene) per pointer move on boards up to the 64 MiB cloud budget. |
| `scene-assets.ts:38` | `storeSceneAssets` does a `getDocFromServer` head read on every save of any board with images, even when every file has a receipt. |
| `index.ts:410-418`, `529-537` | Each `loadBoard`, `saveBoard` and `mark*` call scans all projects, and `loadBoard` writes a projection on read. Each status update performs extra reads and writes. |
| `board-editor.tsx:119-138` | Starter libraries are fetched from a third-party host on every board open until the user changes the library. |
| `scene-service.ts:174-191` | Module-level caches (32 MiB chunks plus 16 MiB recent scenes) live for the tab's lifetime. They are bounded, but the eviction loops re-encode payloads (`237`). |

### Dead code and oversized responsibility

| Location | Issue |
|---|---|
| `features/scenes/scene-signature.ts` | Not imported by app code. It differs from the editor's copy (no `deletionLedger`), so `tests/remote-scene-autosave.test.ts` exercises a different signature than production. |
| `board-editor.tsx:3573-3576` | The `!initialData` spinner is unreachable (early return at `3334`). |
| `import-scene.ts:4` | `replaceSceneElements` is exported but used only internally. |
| `scene-service.ts:187`, `473` | Two overlapping in-flight de-duplication maps (`sceneLoadsInFlight`, `sceneLoadRequests`). |
| `index.ts:326` | `legitimateDocs = documents` (no filtering; misleading name). |
| `board-editor.tsx` (3762 lines) | Mixes loading, four subscriptions, the save pipeline, restore orchestration, a 480-line MCP operation switch (`2078-2555`), rename across three storage paths, and header UI. The MCP switch and the restore hydrate (`1137-1299`) are self-contained candidates for extraction. |
| `board-editor.tsx:1078-1079` | Header portal targets are found with `document.getElementById` during render, so they depend on an incidental re-render. |
| `scene-service.ts:20` | The web bundle imports Functions source by a five-level relative path, coupling the two build graphs. |

### Security and privacy note

`board-editor.tsx:2088`: production builds (no `VITE_MCP_BRIDGE_URL` in `apps/whiteboard/.env.production`) connect to `ws://127.0.0.1:8787` and retry with backoff. Any local process on that port can read the scene and drive edits, renames, board creation and navigation for the signed-in user. There is no handshake on the client side. This is by design for the MCP bridge, but it is unauthenticated (see the MCP area).

### Doc and code disagreements

| Doc | Claim | Code |
|---|---|---|
| `docs/decisions/002-storage-seam-and-local-indexeddb.md` | `IndexedDbWorkspaceStore` is the adapter | The class is `RxDbWorkspaceStore` on RxDB/Dexie (`index.ts:292`). Committed content is owned by `boardHistoryStore`; the RxDB `boards` row is a projection (`index.ts:404-437`). |
| `docs/decisions/006-chunked-firestore-board-persistence.md` (Decision section) | "Browser clients read and stage payloads directly in Firestore" | Reads and staging go through callables under read pins (`scene-service.ts:297`, `417`, `1027`, `1038`). The ADR's own Q&A notes that ADR 007 superseded this; the Decision text was not updated. |
| `docs/features/image-upload-persistence.md` / ADR 003 | "Matching immutable storage receipts skip all image calls during movement" | True for `boardAsset` callables, but every such save still performs a Firestore `getDocFromServer` head read (`scene-assets.ts:38`). |
| `patches/README.md` | Describes ICO, cursor, slide frame, sidebar and resize changes | Does not mention the font hunks: generic-family fallback (`patch:5-12`), lazy custom font-face loading (`26-36`), quote stripping in the font picker and loading on open (`60-75`), font-load failure handling (`78-93`), and the new exports `registerCustomFonts`/`loadCustomFonts` (`275-317`, `442-457`). |
| `docs/features/frame-reload-recovery-2026-10-05.md` | Persisted elements load with `restoreElements` | Matches `prepareInitialElements` (`226-230`); MCP `add_elements` still correctly uses the skeleton converter (`2163`). No disagreement. |
| `docs/features/board-behavior-contract-2026-10-04.md` | Pending and sync-failed states warn on close | Matches `3132-3175`. No disagreement. |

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
