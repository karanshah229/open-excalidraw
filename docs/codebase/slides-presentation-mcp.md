# Slides, presentations and the MCP agent bridge

Scope: `apps/whiteboard/src/features/slides/*`, `apps/whiteboard/src/routes/presentation.tsx`, `apps/whiteboard/src/features/mcp-bridge/*`, `packages/mcp/src/*`, `packages/mcp/package.json`, `functions/src/slide-notes.ts`, and the wiring in `apps/whiteboard/src/routes/board-editor.tsx`. Code was read on 2026-11-21 at `fcddd8b`; the speaker-notes, presentation and touchpoint parts were updated after the core rework (Phase 3, 2026-11-22). The file inventory (§2) was updated for `caa06c2` (2026-11-28), which split `packages/mcp/src/index.ts` into `bridge.ts`, `schemas.ts` and `tools-*.ts`, and split the slides panel, the notes editor, the shared presentation page and the MCP operation handlers into smaller files without changing behaviour. Where the code and the docs disagree, this file follows the code and lists the difference in section 9.

## 1. Purpose and summary

Slides are ordinary Excalidraw `frame` elements with a small metadata tag. There is no separate deck document. Each slide's position in the deck comes from a rational order key stored in `customData`, not from where it sits on the canvas or in the element array. Speaker notes are kept outside the scene, in an IndexedDB draft cache and in the `slideNotes` Cloud Function's Firestore documents, and have their own revision counter.

Presenting happens on the client:

- **Slideshow** renders the active slide to a PNG and shows it in a fullscreen overlay in the editor window.
- **Presenter view** adds a same-origin popup with notes, a thumbnail strip and a timer. The popup is a React portal, not a second app.
- **Present role recipients** get a separate, editor-free route (`PresentationView`) that renders slides from the live shared board scene.

There is no "follow the presenter" synchronization. Every viewer navigates on their own (see section 4.8).

The MCP bridge is a stdio MCP server (`packages/mcp`) that also runs a WebSocket server on port 8787. Each open browser tab (an editor, or a Present-role presentation page) connects as an "adapter":

- The adapter pushes its scene to the server. The server caches the last scene and increments a global `revision`.
- MCP tools either answer from that cache (`get_canvas`, `get_selection`, `validate_dag`, `get_capabilities`, `get_schema`) or forward an `operation` message to exactly one adapter: the one that last published a scene. They then wait for an acknowledgement that carries the operation ID.
- Slide and data operations (`get_slides`, notes, previews, sharing) run through a shared handler that does not need an Excalidraw API. Drawing operations need a mounted editor.

```mermaid
flowchart LR
  Agent[MCP client / agent] -- stdio JSON-RPC --> MCP[packages/mcp index.ts<br/>McpServer + tools-*.ts<br/>BrowserBridge bridge.ts, WebSocketServer :8787]
  MCP -- "operation {id,type,...}" --> EA[Editor adapter<br/>mcp-bridge/use-mcp-bridge.ts]
  MCP -- "operation" --> PA[Presentation adapter<br/>presentation-data-bridge.ts]
  EA -- "scene / operation_result" --> MCP
  PA -- "scene / operation_result" --> MCP
  EA --> SC[slide-commands.ts<br/>createSlide / commitSlideCommand]
  EA --> SD[slide-data-operations.ts<br/>createSlideDataHandler]
  PA --> SD
  SD --> NS[notes-store.ts] --> FN[functions slideNotes callable]
  SD --> SR[slide-renderer.ts exportToBlob]
  SD --> SS[sharing-service / project-service]
```

## 2. File inventory

| File | Lines | Responsibility | Key exports |
|---|---|---|---|
| `apps/whiteboard/src/features/slides/slide-model.ts` | 108 | Defines a slide (tagged frame), the rational order-key math, ordering, labels and the active-slide fallback | `Slide`, `SlideMetadata`, `slideMetadata`, `compareOrder`, `orderBetween`, `getSlides`, `slideCustomData`, `newSlideData`, `slideLabel`, `activeSlideAfterChange` |
| `apps/whiteboard/src/features/slides/slide-commands.ts` | 242 | Undoable scene mutations: move, place, remove, convert frames, duplicate, create (shared by the UI and MCP) | `SlideCommand`, `applySlideCommand`, `commitSlideCommand`, `convertSelectedFramesToSlides`, `normalizeDuplicatedSlides`, `duplicateSlide`, `createSlide` |
| `apps/whiteboard/src/features/slides/notes-store.ts` | 284 | IndexedDB note drafts (`agentic-whiteboard:slide-notes`), the `slideNotes` callable wrapper, note copying, compare-and-swap, the local note log, board-wide note reads and restores for history | `MAX_NOTE_LENGTH`, `NoteDraft`, `RemoteNote`, `noteKey`, `readNoteDraft`, `writeNoteDraft`, `acknowledgeNote`, `callNote`, `copySlideNotes`, `replaceNoteDraft`, `appendNoteLog`, `readLoggedNotesAt`, `readBoardNoteDrafts` |
| `apps/whiteboard/src/features/slides/slide-notes.tsx` | 148 | Notes editor component: text area, autosave timers (cloud write 600 ms after typing, retry every 15 s), status line, conflict UI, read-only mode | `SlideNotes` |
| `apps/whiteboard/src/features/slides/notes-session.ts` | 170 | Loading and syncing one slide's notes, split out of `slide-notes.tsx` in `caa06c2`: draft load, cloud write, conflict and failure status | `NotesSession`, `NotesTarget`, `NotesUi` |
| `apps/whiteboard/src/features/slides/slide-preview-cache.ts` | 40 | Byte-bounded LRU of preview blobs (32 MiB) | `createSlidePreviewCache` |
| `apps/whiteboard/src/features/slides/slide-preview.tsx` | 103 | Lazy thumbnail or large preview component, IntersectionObserver, blob URL lifetime | `SlidePreviewCacheContext`, `SlidePreview` |
| `apps/whiteboard/src/features/slides/slide-renderer.ts` | 92 | Frame-cropped PNG export, content fingerprint, serial render queue that runs foreground jobs first | `renderSlide`, `slideRenderKey`, `queuedSlideRender` |
| `apps/whiteboard/src/features/slides/slides-panel.tsx` | 383 | Slides sidebar tab, navigation, reorder/duplicate/remove, in-editor fullscreen stage, Presenter view launch | `SlidesPanel` |
| `apps/whiteboard/src/features/slides/slides-panel-parts.tsx` | 180 | Pieces of the panel since `caa06c2`: presentation controls, per-slide actions, the slideshow stage | `PresentControls`, `SlideActions`, `SlideshowStage` |
| `apps/whiteboard/src/features/slides/speaker-view.tsx` | 256 | Popup window lifecycle hook and the Presenter view portal (preview, filmstrip, timer, read-only notes) | `useSpeakerWindow`, `SpeakerView` |
| `apps/whiteboard/src/routes/presentation.tsx` | 491 | Editor-free presentation page for Present-role recipients and `/presentations/$boardId` | `PresentationPage`, `PresentationView` |
| `apps/whiteboard/src/features/slides/presentation-model.ts` | 63 | Pure helpers of the presentation page, moved out of `presentation.tsx` in `caa06c2`: scene and theme, role, render order, key navigation, clock | `presentationScene`, `presentationTheme`, `presentationRole`, `renderOrder`, `navigationTarget`, `formatClock` |
| `apps/whiteboard/src/features/slides/shared-presenter-view.tsx` | 171 | Views of the presentation page, moved out in `caa06c2`: slide stage, slideshow controls, the Presenter View in the speaker window | `SlideStage`, `SlideshowControls`, `SharedPresenterView` |
| `apps/whiteboard/src/features/mcp-bridge/use-mcp-bridge.ts` | 228 | The editor's bridge socket: connect, backoff, reconnect on focus, scene publication, dispatch | `useMcpBridge`, `useMcpBridgeSender` |
| `apps/whiteboard/src/features/mcp-bridge/bridge-protocol.ts`, `operation-dispatch.ts` | 182, 70 | Bridge URL and strict parsing of incoming operations; dispatch to handlers with uniform error replies | `resolveMcpBridgeUrl`, `parseBridgeMessage`, `dispatchBridgeOperation` |
| `apps/whiteboard/src/features/mcp-bridge/operation-handlers.ts` | 313 | One handler per drawing and slide operation, and the handler map | `editorOperationHandlers`, `editorBridgeOperationTypes` |
| `apps/whiteboard/src/features/mcp-bridge/workspace-operation-handlers.ts` | 81 | Handlers for `list_projects`, `list_boards`, `create_board`, `rename_board` and `switch_board` (split out in `caa06c2`) | `workspaceHandlers` |
| `apps/whiteboard/src/features/mcp-bridge/editor-operation-context.ts` | 58 | The editor services every handler receives (split out in `caa06c2`) | `EditorOperationContext`, `Handler` |
| `apps/whiteboard/src/features/mcp-bridge/mcp-operations.ts` | 206 | Pure helpers for `insert_library_item` templates and `auto_layout` | `ArchitectureTemplateType`, `AutoLayoutOptions`, `generateArchitecturalTemplate`, `computeAutoLayout` |
| `apps/whiteboard/src/features/mcp-bridge/slide-data-operations.ts` | 298 | Data-only MCP operations (slides, notes, preview, sharing) shared by editor and presentation adapters | `SlideDataContext`, `slideDataOperations`, `describeSlides`, `createSlideDataHandler` |
| `apps/whiteboard/src/features/mcp-bridge/presentation-data-bridge.ts` | 82 | WebSocket adapter for the presentation page (data operations only) | `usePresentationDataBridge` |
| `packages/mcp/src/index.ts` | 31 | Entrypoint since `caa06c2`: creates the `McpServer` and the `BrowserBridge`, registers the tool groups, starts the WebSocket server with the bridge security policy | none |
| `packages/mcp/src/bridge.ts` | 163 | The browser side of the server: connected adapters, the cached scene and selection, the revision counter, `dispatch` with the revision check and timeout, acknowledgements | `BrowserBridge`, `json`, `failure`, `offline` |
| `packages/mcp/src/tools-canvas.ts` | 266 | 14 tools: capabilities, schema, canvas, selection read, element add/update/delete, clear, slides and notes | `registerCanvasTools` |
| `packages/mcp/src/tools-layout.ts` | 215 | 10 tools: selection, zoom, find, group/ungroup, export, background, templates, `auto_layout`, `validate_dag` | `registerLayoutTools`, `registerAnalysisTools` |
| `packages/mcp/src/tools-workspace.ts` | 155 | 8 tools: projects, boards and sharing | `registerWorkspaceTools` |
| `packages/mcp/src/schemas.ts` | 8 | The shared `expectedRevision` zod schema | `expectedRevision` |
| `packages/mcp/src/bridge-security.ts` | 131 | Loopback bind, Origin allowlist, optional pairing token | `resolveBridgeSecurityConfig`, `createBridgeClientVerifier`, `isLoopbackHost` |
| `packages/mcp/package.json` | 26 | `@agentic-whiteboard/mcp`, bin `agentic-whiteboard-mcp` → `dist/index.js`; deps `@modelcontextprotocol/sdk ^1.25.1`, `ws ^8.18.3`, `zod ^3.24.2` | none |
| `functions/src/slide-notes.ts` | 134 | `slideNotes` onCall: access check, revision CAS, idempotency receipts, history snapshot publish | `slideNotes`, `MAX_NOTE_LENGTH` |
| `apps/whiteboard/src/routes/board-editor.tsx` (excerpts) | 3762 | Wires the slide tool, labels, duplication hook, `SlidesPanel` and the editor WebSocket adapter | see section 8 |

## 3. Slide data model

### 3.1 Slides are tagged frames

- A slide is an element where all of the following hold (`slide-model.ts:47-63`):
  - `type === 'frame'`
  - `!isDeleted`
  - `customData.agenticWhiteboard.slide` equals `{ schemaVersion: 1, orderKey }`, and `orderKey` matches `/^(-?\d{1,120})\/([1-9]\d{0,119})$/` (`slide-model.ts:5`, `13-21`)
  - its bounds are finite and its width and height are greater than zero
- Ordinary frames and `magicframe` elements sit next to slides without migration. `slideCustomData` keeps any other `customData` (`slide-model.ts:65-73`).
- Slides have no title. Labels are derived as `Slide N` (`slide-model.ts:80-84`). The editor cancels native frame-title editing for slides (`board-editor.tsx:2920-2925`) and supplies `getFrameLabel={slideLabel}` (`board-editor.tsx:3621`).
- Membership is native Excalidraw: children carry `frameId`. `describeSlides` reports the `elementIds` whose `frameId` is the slide (`slide-data-operations.ts:30-43`).
- Excalidraw itself is patched (`patches/@excalidraw__excalidraw@0.18.1.patch`). The patch adds the `frameTool` / `frameVariant: 'slide'` tool, `getFrameLabel` and the `onDuplicate` hook that `board-editor.tsx:3610-3641` uses.

### 3.2 Ordering

- An order key is a rational number `p/q` with a BigInt numerator and denominator. `compareOrder` cross-multiplies (`slide-model.ts:23-28`). Ties are broken by element ID (`slide-model.ts:58-62`).
- `orderBetween(a, b)` works as follows (`slide-model.ts:30-45`):
  - With neither key: `0/1`.
  - With only a `before` key: one step after it (`(a+b)/b`).
  - With only an `after` key: one step before it (`(a-b)/b`).
  - With both: the mediant `(a+c)/(b+d)`. It throws `Slide order needs rebalancing.` when `a/b >= c/d`.
- A new slide is appended after the last one (`newSlideData`, `slide-model.ts:75-78`).
- Moves and placements change only the moved slide's key. If the mediant throws or the key is longer than 160 characters, every slide is renumbered to `index/1` in the same update (`slide-commands.ts:38-52`).
- Duplicates get a key between the source and the next distinct key. Tied ranks are normalized first (`slide-commands.ts:116-136`, `95-114`).
- `convertSelectedFramesToSlides` appends the selected frames in **scene array order**, not visual order, each one step after the previous (`slide-commands.ts:79-84`).

### 3.3 Speaker notes: storage and access control

*Updated after the core rework (Phase 3, 2026-11-22): notes no longer go through the v1 board history store or the history editing gate, and carry no generation or fence.*

- **Local draft:** IndexedDB database `agentic-whiteboard:slide-notes`, store `notes`, key `${identity}:${boardId}:${slideId}` (`notes-store.ts` `noteKey`). The record is `NoteDraft { key, text, revision, dirty, mutationId }`.
- **Local-only boards:** a per-slide note log (`appendNoteLog`, `readLoggedNotesAt`) gives history previews and restores their notes without any cloud call.
- **Cloud:** the client calls `projectCall('slideNotes', {...})` (`notes-store.ts` `callNote`). The callable has four operations: `read` and `write` (one slide), `list` (all current notes of a board) and `version` (notes of a history version). The server keeps `slideNotes/{boardId}/notes/{slideId}` (authoritative) and an idempotency receipt at `slideNotes/{boardId}/receipts/{mutationId}` with a TTL on `expiresAt`. The checkpoint trigger copies the notes of each kept version to `slideNotes/{boardId}/versions/{revision}/pages/*` (`functions/src/v2/notes.ts`); `migrateBoardToV2` flattens legacy note snapshots into the documents (`functions/src/v2/legacy-notes.ts`).
- **Server authorization** (`functions/src/slide-notes.ts`):
  - Requires `request.auth`, and App Check unless `ASSET_ENFORCE_APP_CHECK=false`.
  - Checks IDs against `/^[\w-]{1,160}$/` and text length ≤ 20000.
  - Inside a transaction, a read needs `canReadSpeakerNotes`, which allows editors or owners plus Present grants (`functions/src/asset-policy.ts:23-38`). A write needs edit access through `canAccessAsset(..., true, ...)`. Both require an active project and board.
  - Unshared boards are allowed only for the owner's UID.
  - A write needs `revision === current.revision`; otherwise it returns `{ ...current, conflict: true }`. A reused `mutationId` with different content is refused.
- **Client gates:**
  - `SlideNotes` treats `permission-denied` and `unauthenticated` as "requires editor access" (`slide-notes.tsx:54-61`).
  - In the MCP data handler, plain viewers are denied and Present is read-only (`slide-data-operations.ts:201-204`).
  - Notes are shown only when `canEdit`. Speaker view is read-only (`slides-panel.tsx:304`, `343`; `speaker-view.tsx:224-233`).
- **Conflicts:** the user picks "Use my draft" or "Use cloud version" (`slide-notes.tsx`). Notes edited by someone else reach an open notes editor through its 15 s poll or a reload; they are not live-streamed.
- **Duplication** copies notes as a separate step (`notes-store.ts:91-127`).
- **Removal:** removing a slide boundary keeps its notes, by design (`docs/slideshow.md:19`).

### 3.4 Preview cache and rendering

- `renderSlide` calls `exportToBlob` with `exportingFrame: slide`, scales to `size / max(w,h)` (capped at 8×), uses the board background and theme, and never embeds the scene (`slide-renderer.ts:6-23`).
- `slideRenderKey` fingerprints the following (`slide-renderer.ts:25-52`):
  - theme, background, and the slide's `id:version:versionNonce`
  - every element that is not owned by another frame and whose rotated bounding box (with 20 px padding) overlaps the slide
  - for images, whether the image's `dataURL` is present
- Renders run one at a time. Foreground jobs go first (`slide-renderer.ts:54-91`).
- `createSlidePreviewCache` holds an LRU per slot (`${slideId}:${size}`) and keeps one key per slot. Blobs larger than the 32 MiB cap are never stored (`slide-preview-cache.ts:2-40`).
- One cache exists per `SlidesPanel` (per `[boardId, identity]`, `slides-panel.tsx:63-64`). The MCP data handler has its own cache (`slide-data-operations.ts:98-105`).
- `SlidePreview` behavior (`slide-preview.tsx:34-86`):
  - renders when visible (IntersectionObserver, 100 px margin) or when preloading
  - debounces by 180 ms, or 60 ms for large previews
  - keeps the old image until a replacement is ready
  - discards results whose key went stale
- Panel warm-up: 1 s after the Slides tab opens, offscreen thumbnails get `preload` (`slides-panel.tsx:75-80`, `299`).
- The presentation route uses `renderSlide` directly at 1920 px, with a Promise cache keyed by render key. It warms the whole deck when there are 10 slides or fewer; otherwise it warms the current slide and its neighbours (`presentation.tsx:166-203`).

## 4. User-visible features

| # | Feature | Where |
|---|---|---|
| 4.1 | **Slides panel**: a Slides tab in the shared board sidebar, an empty state with **Create slide** (arms the `frame`/`slide` tool), numbered thumbnail cards, previous/next with counter, scroll position kept across tab switches | `slides-panel.tsx:183-363`, `247-263`, `266-303`, `435-468`; mounted at `board-editor.tsx:3711-3756` |
| 4.2 | **Slide tool / convert selected frames**: choosing Components → Slide with native frames selected converts them in place in one undo step; with no frames selected it arms the slide drawing tool | `board-editor.tsx:3610-3620` → `slide-commands.ts:66-92` |
| 4.3 | **Reorder**: move earlier/later buttons (editors only); MCP adds `move_before` / `move_after` | `slides-panel.tsx:307-326`; `slide-commands.ts:17-63` |
| 4.4 | **Duplicate**: the panel button, or native Ctrl+D through `onDuplicate`; offsets the copy by width+60, remaps IDs, groups and bindings; copies notes | `slides-panel.tsx:166-178`, `327`; `slide-commands.ts:116-179`; `board-editor.tsx:3622-3641` |
| 4.5 | **Remove slide boundary**: the frame is tombstoned and the drawings keep their positions with `frameId` cleared | `slides-panel.tsx:330-338`; `slide-commands.ts:21-28` |
| 4.6 | **Previews**: lazy thumbnails, large stage preview, error/loading placeholder | `slide-preview.tsx:21-103`; `slide-renderer.ts` |
| 4.7 | **Speaker notes**: editor below the panel's slide actions, autosave (IndexedDB on every keystroke, cloud after 600 ms debounce plus a 15 s retry), status line, **Retry cloud sync**, conflict resolution | `slides-panel.tsx:339-352`; `slide-notes.tsx:186-232`, `176`, `205` |
| 4.8 | **Slideshow (present mode, editor window)**: a fullscreen `role=dialog` overlay inside the Excalidraw container showing the PNG of the active slide; leaving fullscreen closes it; if fullscreen is refused it stays windowed with a message | `slides-panel.tsx:131-164`, `380-427` |
| 4.9 | **Presenter view (editor)**: available from the Slideshow dropdown for `canEdit` only; opens a 900×700 `about:blank` popup, copies stylesheets into it, and portals `SpeakerView` (1600 px preview, 240 px filmstrip, timer with pause/reset, read-only notes with 14–36 px text size) into it; the audience stays windowed, not fullscreen; a blocked popup shows "Allow popups…" | `slides-panel.tsx:224-227`, `141-146`, `366-379`; `speaker-view.tsx:10-65`, `67-256` |
| 4.10 | **Present-role sharing (live board, not a snapshot)**: a board link opened by someone with `effectiveRole === 'presentation'` renders `PresentationView` instead of the editor; it subscribes to the shared board and renders from the live scene. There is no separate presentation-only artifact (ADR 004 was superseded by ADR 005) | `persistence/v2/board-access.ts` (role `presentation`), `use-board-persistence.ts` (`presentationConfig`), `routes/board-editor.tsx`; `presentation.tsx`. `subscribeToSharedBoard` re-reads the policy views and the v2 head on every head change |
| 4.11 | **`/presentations/$boardId` route**: the same `PresentationView`, lazily loaded | `router.tsx:9-10`, `41-50`; `presentation.tsx:35-38` |
| 4.12 | **Shared Presenter View**: the landing page has Slideshow plus a dropdown with Presenter View; presenter mode opens the popup **and** requests fullscreen; notes are read through `callNote('read')` per slide, read-only; a failed read shows an empty note | `presentation.tsx:297-311`, `315-404`, `205-232`, `449-487` |
| 4.13 | **Follow presenter / live audience sync**: **not implemented.** Each window keeps its own `index`. "Live" in ADR 005 means live board content. Audience following is listed as later work (`docs/plans/slideshow-implementation-plan.md:30`) | n/a |
| 4.14 | **Share button in the Slides header**: opens the board Share modal (editors only) | `slides-panel.tsx:232-241`; `board-editor.tsx:3713` |

### Keyboard controls

| Context | Keys | Where |
|---|---|---|
| Panel navigation strip | ←/→ previous/next (moves the camera with `scrollToContent`, 0.8 zoom factor, fitted to the space left of the panel) | `slides-panel.tsx:266-275`, `103-122` |
| Editor slideshow stage | → / PageDown / Space next; ← / PageUp previous; Home / End; Esc closes; Tab is swallowed (focus trap); propagation stopped | `slides-panel.tsx:389-414` |
| Excalidraw global shortcuts | Turned off while the stage, share modal or history is open | `board-editor.tsx:3645` |
| Speaker popup (editor) | The same navigation keys (ignored inside textarea, input and select; Space ignored on buttons); Esc closes the presentation through a capture listener | `speaker-view.tsx:95-104`, `127-144` |
| Presentation route (main and popup) | → / PageDown / Space, ← / PageUp, Home, End; ignored on textarea, input and button. **No Esc handler**: Esc only leaves browser fullscreen and the slideshow keeps running in a window | `presentation.tsx:233-257` |
| Notes textarea | `stopPropagation`, so typing never triggers canvas shortcuts | `slide-notes.tsx:247` |

## 5. MCP

> **Line references.** The `board-editor.tsx:<line>` references in this section and in §9 point at the pre-Phase-1 editor (`fcddd8b`). Phase 1 (`fc3513b`) moved the bridge socket and the operation switch to `features/mcp-bridge/use-mcp-bridge.ts`, `operation-dispatch.ts` and `operation-handlers.ts` (and fixed B2: a throwing handler no longer leaves `operationRef` set); Phase 3 did not change the tools. `caa06c2` moved the five workspace handlers (`list_projects`, `list_boards`, `create_board`, `rename_board`, `switch_board`) to `workspace-operation-handlers.ts`. Match the handlers by operation name.
>
> The `index.ts:<line>` references point at the single-file server before `caa06c2`. The tools now live in `packages/mcp/src/tools-canvas.ts`, `tools-layout.ts` and `tools-workspace.ts` (see §2 for which tools are where); the revision check, dispatch, timeouts, routing and socket handling are in `bridge.ts` (`BrowserBridge`); the `expectedRevision` schema is in `schemas.ts`. The bridge exposure described in §5.2 and S1/S2 was fixed in `2a59f2b` (`bridge-security.ts`: loopback bind, Origin allowlist, optional pairing token). Match the code by tool name.

### 5.1 Tool catalogue

Revision notes:

- "scene rev" means the server-global `revision`. It is checked **only on the MCP server, against its cached value, before dispatch** (`BrowserBridge.dispatch` in `packages/mcp/src/bridge.ts`). The browser does not check it again.
- Every successful tool response gets `revision` merged in (`bridge.ts`). For responses acknowledged by a scene message, `revision` is the value after the increment.
- Timeouts are 12 s unless noted as 25 s (the `timeoutMs` default of `dispatch`).

| Tool | Inputs (zod) | Output | Browser operation (file:line) | Revision / conflict semantics |
|---|---|---|---|---|
| `get_capabilities` | none | `{whiteboardConnected, activeBoardId, revision, writeGuarantee, tools[32]}` | none, server-local (`index.ts:106-153`) | n/a |
| `get_canvas` | `detail: 'summary'\|'full'` = summary | summary `{revision, elementCount, byType}` (counts include deleted elements when the last scene contained them) or `{revision, scene}` | none, cached scene (`index.ts:155-165`) | Error `whiteboard_offline` if no scene |
| `get_selection` | none | `{revision, selectionIds, elements}` | none, cached (`index.ts:167-180`) | same |
| `get_schema` | none | Static skeleton examples, templates, layouts | none (`index.ts:182-209`) | n/a |
| `add_elements` | `elements: record[] (≥1)`, `expectedRevision?` | `{ok, operationId, revision, elementCount, byType}`. **New element IDs are not returned** | `convertToExcalidrawElements(..., {regenerateIds:true})` + `updateScene` (`board-editor.tsx:2162-2171`) | scene rev |
| `update_elements` | `patches: {id, changes}[] (≥1)`; the server removes `changes.id` and `changes.type` | summary | `newElementWith(element, changes)` (`board-editor.tsx:2172-2179`) | scene rev |
| `delete_elements` | `ids[] (≥1)`, `expectedRevision?` | summary | `isDeleted: true` (`board-editor.tsx:2239-2244`) | scene rev |
| `clear_canvas` | `expectedRevision?` | `{ok, clearedCount}` | soft-deletes everything (`board-editor.tsx:2245-2250`) | scene rev |
| `set_selection` | `ids: string[]` | `{ok, selectedCount, selectedIds}` | `updateScene({appState:{selectedElementIds}})` (`board-editor.tsx:2251-2264`) | none; no scene message, so `revision` is unchanged |
| `zoom_to_content` | `targetIds?`, `animate` = true | `{ok, message}` | `scrollToContent` / `zoomToContentWithPadding` (`board-editor.tsx:2265-2284`) | none |
| `find_elements` | `query?`, `type?` (sent as `elementType`) | `{ok, count, elements[]}` | filter over `elementsRef` (`board-editor.tsx:2285-2313`) | none |
| `group_elements` | `ids (≥2)`, `expectedRevision?` | `{ok, groupId, groupedCount}` | appends a group ID by spreading (`board-editor.tsx:2314-2327`) | scene rev |
| `ungroup_elements` | `ids?`, `groupId?`, `expectedRevision?` | `{ok, message}` | `board-editor.tsx:2328-2347` | scene rev |
| `export_image` | `darkMode?`, `exportBackground` = true, `exportPadding` = 16 | `{ok, format:'svg', elementCount, svg}` | `exportToSvg` (`board-editor.tsx:2348-2371`) | none |
| `set_canvas_background` | `color`, `expectedRevision?` | `{ok, viewBackgroundColor}` | `updateScene({appState})` (`board-editor.tsx:2406-2417`) | scene rev |
| `insert_library_item` | `template` (7-value enum), `x` = 200, `y` = 200, `label?`, `expectedRevision?` | `{ok, template, insertedCount, insertedIds}` | `generateArchitecturalTemplate` (`mcp-operations.ts:15-237`) → `board-editor.tsx:2372-2390` | scene rev |
| `auto_layout` | `layout` = horizontal \| vertical \| grid, `ids?`, `spacing` = 80, `columns` = 3, `startX?`, `startY?`, `expectedRevision?` | `{ok, layout}` | `computeAutoLayout` (`mcp-operations.ts:239-292`) → `board-editor.tsx:2391-2405` | scene rev |
| `list_projects` | none | `{ok, projects[]}` | `workspaceApi.listWorkspace` (`board-editor.tsx:2418-2433`) | none |
| `list_boards` | `projectId?` | `{ok, boards[]}` | `board-editor.tsx:2434-2454` | none |
| `create_board` | `name`, `projectId?`, `openBoard` = true | `{ok, board}` | `workspaceApi.createBoard` + navigate (`board-editor.tsx:2455-2482`) | none |
| `rename_board` | `name`, `boardId?` | `{ok, boardId, name}` | `board-editor.tsx:2483-2502` | none |
| `switch_board` | `boardId` | `{ok, boardId}`, acknowledged before navigation finishes | `navigate` (`board-editor.tsx:2503-2510`) | none |
| `get_slides` | none | `{boardId, slides[{id, number, x, y, width, height, orderKey, elementIds}]}` | `describeSlides` (`slide-data-operations.ts:110`) | none |
| `create_slide` | exactly one of `elementIds[] (≥1)` or `bounds {x, y, width>0, height>0}`, `padding` 0–1000 = 24, `expectedRevision?` | `{boardId, slide}` | `createSlide` (`slide-commands.ts:182-241`) via `board-editor.tsx:2180-2193` | scene rev; one undo step (`IMMEDIATELY`) |
| `slide_command` | `slideId`, `action` ∈ earlier \| later \| duplicate \| remove \| move_before \| move_after, `targetSlideId?`, `expectedRevision?` | summary. **The duplicate's new ID is not returned** | `board-editor.tsx:2194-2238` → `commitSlideCommand` / `duplicateSlide`; notes copied fire-and-forget | scene rev; `IMMEDIATELY` undo |
| `get_slide_notes` | `slideId` | `{boardId, slideId, text, noteRevision, draftMutationId, hasUnsyncedDraft, readOnly}` | `slide-data-operations.ts:201-222` | note revision (separate from scene rev); 25 s |
| `set_slide_notes` | `slideId`, `text ≤ 20000`, `expectedRevision` (the **note** revision), `mutationId?` (uuid), `expectedDraftMutationId?` | `{boardId, slideId, noteRevision, text}` or `{ok:false, error:'note_revision_conflict', currentRevision}` | `slide-data-operations.ts:223-247` | Cloud: the server checks the revision in a transaction, a reused `mutationId` is idempotent, and a dirty local draft blocks the write. Local: draft token plus revision compare-and-swap; 25 s |
| `get_slide_preview` | `slideId`, `size` 64–2048 = 800 | text `{boardId, slideId, size, cached, revision}` plus an `image/png` content item | `slide-data-operations.ts:173-200`; rejects blobs over 8 MiB | none; 25 s |
| `get_share_info` | `boardId?` \| `projectId?` | `{ok, ...policy, projectPolicy, projectRole, effectiveRole, shareUrl}` | `slide-data-operations.ts:111-170` | n/a |
| `share_board` | `boardId?`, `generalAccess?`, `generalRole?`, `inviteEmail?`, `inviteRole` = **editor**, `removeEmail?`, `inheritProjectAccess?`, `expectedAccessRevision?` | `{ok, boardId, shareUrl, generalAccess, generalRole, accessRevision, inheritProjectAccess, invitedEmails, collaborators}` | `patchPolicy` + `sharingService.saveShareConfig` (`slide-data-operations.ts:44-70`, `137-152`); the editor publishes a private board's scene once (`board-editor.tsx:2118-2142`) | `expectedAccessRevision` checked on the client and by the server; 25 s |
| `share_project` | `projectId`, the same policy fields | `{ok, projectId, shareUrl, ...policy}` | `projectService.manage('share')`; owner-only check on the client (`slide-data-operations.ts:116-128`) | `expectedAccessRevision`; 25 s |
| `validate_dag` | none | `{valid, cycles, inspectedBoundArrows, revision}` | none, cached scene (`index.ts:675-707`) | n/a |

All 32 registered tools appear in `get_capabilities.tools` (`index.ts:118-151`).

### 5.2 Bridge protocol

- **Transport:** `new WebSocketServer({ port: bridgePort })`. The port comes from `AGENTIC_WHITEBOARD_BRIDGE_PORT` and defaults to 8787. No `host` is set (`index.ts:9`, `713`). Browsers connect to `import.meta.env.VITE_MCP_BRIDGE_URL ?? 'ws://127.0.0.1:8787'` (`board-editor.tsx:2088`, `presentation-data-bridge.ts:34`).
- **Server → adapter:**
  - On connect: `{type:'bridge_status', connected:true, revision}` (`index.ts:717`).
  - Operations: `{type:'operation', operation:{...fields, type, id}}`. The `id` is a `randomUUID()` (`index.ts:53-54`).
  - Bad input: `{type:'error', message:'Invalid bridge message.'}` (`index.ts:754`).
- **Adapter → server:**
  - `{type:'scene', boardId, scene:{elements, appState}, selectionIds, operationId?, result?}` (`board-editor.tsx:2046-2063`). The editor sends its full `appState`. The presentation adapter sends only `{viewBackgroundColor, theme}` (`presentation-data-bridge.ts:20-29`).
  - `{type:'operation_result', operationId, ok, data?, error?}` (`board-editor.tsx:2065-2076`).
- **Server handling** (`index.ts:719-756`):
  - A message with an `operationId` that the sending socket does not own is **dropped completely**, including any scene it carries (`:732`).
  - A `scene` message makes its sender the `activeAdapter`, sets `activeBoardId`, replaces the cached scene and selection, increments `revision`, and resolves the pending operation if one matches. If `result` is missing, it resolves with `{ok, operationId, ...summarize()}`.
  - An `operation_result` resolves or rejects the matching pending operation.
- **Routing:** an operation goes to `activeAdapter` if it is open. Otherwise it goes to the first open adapter (`index.ts:55-58`). With no adapters the result is `whiteboard_offline`.
- **Timeouts:** 12 s by default, 25 s for notes, preview and sharing. On timeout the pending entry is deleted and the tool returns `operation_failed`. The browser is **not** told to cancel (`index.ts:62-66`).
- **Disconnect:** pending operations for that socket are rejected. If the socket was the active adapter, `scene`, `activeBoardId` and `selectionIds` are cleared (`index.ts:758-771`).
- **Who publishes scenes:**
  - Editor: on open, on focus, on every `onChange` while no operation is in progress (`board-editor.tsx:3042`), and on Excalidraw API ready (`board-editor.tsx:3687`).
  - Presentation adapter: on open, on focus, and whenever the scene, background or theme changes (`presentation-data-bridge.ts:36`, `64`, `73-87`).
- **Reconnection:**
  - Editor: retries after `min(5000 × 1.5^min(n,5), 60000)` ms on close. Focus forces an immediate reconnect (`board-editor.tsx:2514-2532`). The effect also tears down and reconnects whenever `isReadOnly`, `authUser`, `boardMeta.projectId`, `resolvedTheme` and similar dependencies change (`board-editor.tsx:2543-2555`).
  - Presentation adapter: fixed 5 s retry (`presentation-data-bridge.ts:60-62`).
- **Editor operation gates:**
  - The editor adapter only connects when there is no `presentationConfig`, no `accessDenied`, no `boardNotFound`, and `initialData` exists (`board-editor.tsx:2079`).
  - Drawing operations are refused when the user is read-only, the restore gate is set, or the API is not mounted (`board-editor.tsx:2148-2156`).
  - Data operations use a role computed on the client (`board-editor.tsx:2105-2109`).
  - The presentation adapter allows only `slideDataOperations` (`presentation-data-bridge.ts:43-44`).
- **Security / origin checks:**
  - None. There is no Origin allowlist, no pairing token or authentication, and no loopback bind (`index.ts:713-718`).
  - Message payloads are not validated against a schema or size limit.
  - Compared with `docs/security-audit-2026-10-02.md` §12, two items are now fixed: operations are no longer broadcast, and only the owning socket can acknowledge.

### 5.3 Configuring an agent client

- Build with `pnpm build`. Then point the MCP client at `node <repo>/packages/mcp/dist/index.js` over stdio (`README.md:39-51`), or use the `agentic-whiteboard-mcp` bin (`packages/mcp/package.json:6-8`).
- Development: `pnpm dev:mcp` (`tsx watch`) or `pnpm dev:all` (root `package.json:9-11`).
- The server identifies itself as `open-excalidraw` version `0.2.0` (`index.ts:100`). Its stderr logs `OpenExcalidraw MCP is ready` (`index.ts:775`).
- Isolate the port with `AGENTIC_WHITEBOARD_BRIDGE_PORT` on the server and `VITE_MCP_BRIDGE_URL` on the web app. The tests use 47887 or 18787 (`docs/slideshow.md:74`, `tests/security-mcp-repro.mjs:13`).
- The Settings area has a status probe and Vite-managed start/stop (`features/settings/use-mcp-status.ts`, `apps/whiteboard/vite.config.ts:6-40`). Those belong to the Settings area.

## 6. Key flows

### 6.1 Start presenting (editor window)

```mermaid
sequenceDiagram
  actor U as Editor user
  participant P as SlidesPanel
  participant S as Stage overlay
  participant R as slide-renderer queue
  participant B as Browser Fullscreen API
  U->>P: click Slideshow (slides-panel.tsx:200)
  P->>P: openStage() flushSync setStage(true), onStageChange(true)
  Note over P: board-editor disables handleKeyboardGlobally (3645)
  P->>S: render fullscreen-slides dialog + SlidePreview large (418)
  S->>R: queuedSlideRender(active, scene, 2560) foreground
  R-->>S: PNG blob, cached by slot/key
  P->>B: stage.requestFullscreen()
  alt granted
    B-->>P: fullscreenchange, enteredFullscreen=true
  else denied
    P-->>U: "Fullscreen unavailable · showing a windowed presentation"
  end
  U->>S: ArrowRight / Space / PageDown
  S->>P: go(position+1, moveCamera=false)
  U->>S: Esc, or user leaves fullscreen
  S->>P: closeStage() exits fullscreen, restores focus
```

### 6.2 Viewer joins a live presentation (Present role)

```mermaid
sequenceDiagram
  actor V as Present recipient
  participant BE as board-editor.tsx
  participant SS as sharingService
  participant PV as PresentationView
  participant F as slideNotes callable
  V->>BE: open /boards/:id
  BE->>SS: resolve share config
  SS-->>BE: effectiveRole = presentation (1527)
  BE->>PV: render PresentationView with config (3290)
  PV->>SS: subscribeToSharedBoard(boardId) (presentation.tsx:90)
  SS-->>PV: live config.scene (repeated updates)
  PV->>PV: getSlides, renderSlide 1920 px, warm deck or neighbours
  V->>PV: Slideshow or Presenter View (gesture)
  opt Presenter View
    PV->>PV: speaker.open() popup + portal
    PV->>F: callNote read per slide (auth or anonymous)
    F-->>PV: text (canReadSpeakerNotes)
  end
  PV->>PV: requestFullscreen on stage
  Note over PV: navigation is local, there is no presenter-follow channel
  SS-->>PV: access revoked, error shown and popup closed (presentation.tsx:90-98)
```

### 6.3 Speaker view in a second window (editor)

```mermaid
sequenceDiagram
  actor U as Editor
  participant P as SlidesPanel (main window)
  participant H as useSpeakerWindow
  participant W as Popup window (about:blank)
  participant N as SlideNotes readOnly
  U->>P: Slideshow dropdown, Presenter view
  P->>P: openStage(presenter=true), no fullscreen request
  P->>H: open(.excalidraw)
  H->>W: window.open('', '_blank', popup 900x700), clone styles, append root
  alt popup blocked
    H-->>P: false, closeStage and "Allow popups..."
  end
  P->>W: createPortal(SpeakerView) sharing the same React state
  W->>N: SlideNotes(readOnly) reads IndexedDB, then callNote read, polls every 15 s
  U->>W: ArrowRight in popup
  W->>P: onGo(index) sets the main window's active slide
  U->>W: Esc (capture listener)
  W->>P: onEnd = closeStage closes popup
  Note over H: a 500 ms poll notices the user closed the popup and clears host
```

### 6.4 Agent calls `add_elements` end to end

```mermaid
sequenceDiagram
  participant A as Agent
  participant M as MCP server
  participant E as Editor adapter (board-editor)
  participant X as Excalidraw API
  A->>M: tools/call add_elements {elements, expectedRevision}
  M->>M: assertRevision vs cached revision (no browser recheck)
  M->>E: {type:operation, operation:{type:add_elements, elements, id}}
  E->>E: gate isReadOnly / restoreGate / api mounted
  E->>E: operationRef = id (suppresses onChange scene publishes)
  E->>X: convertToExcalidrawElements(regenerateIds) + updateScene
  E->>M: {type:scene, operationId:id, scene, selectionIds}
  M->>M: activeAdapter=E, scene cached, revision++
  M-->>A: {ok, operationId, elementCount, byType, revision}
  Note over M,A: if 12 s pass first, the agent gets operation_failed but the browser may still apply the change
```

### 6.5 Agent creates slides

```mermaid
sequenceDiagram
  participant A as Agent
  participant M as MCP server
  participant E as Editor adapter
  participant C as slide-commands.createSlide
  participant D as slide-data handler
  A->>M: get_canvas / find_elements to get element IDs
  A->>M: create_slide {elementIds, padding:24, expectedRevision}
  M->>E: operation create_slide
  E->>C: createSlide(api, operation)
  C->>C: validate exactly one of ids or bounds, no framed elements
  C->>C: bounds from getCommonBounds + padding, frame with newSlideData orderKey
  C->>C: contained = fully inside elements, minus split groups
  C->>E: updateScene IMMEDIATELY (one undo step)
  E->>M: scene + result {boardId, slide}
  M-->>A: {boardId, slide{id, number, orderKey, elementIds}, revision}
  A->>M: slide_command {slideId, action:move_before, targetSlideId}
  M->>E: commitSlideCommand place
  A->>M: set_slide_notes {slideId, text, expectedRevision:noteRevision}
  M->>D: handle set_slide_notes, callNote write
  D-->>M: {noteRevision, text}
  A->>M: get_slide_preview {slideId, size:800}
  M-->>A: metadata + image/png
```

## 7. Invariants

1. Slide order comes only from `orderKey` compared as a rational number, with element ID as the tie-break. Array order, z-index and coordinates never affect it (`slide-model.ts:47-63`).
2. Every authored slide mutation is one `CaptureUpdateAction.IMMEDIATELY` update, so it is one undo step. This covers move, place, remove, convert, duplicate and create (`slide-commands.ts:59-62`, `86-90`, `174-177`, `231-239`). Duplication through the native path renormalizes inside the duplicate transaction (`board-editor.tsx:3640`).
3. Removing a slide never deletes its drawings. Only the frame is tombstoned, and the children's `frameId` is cleared (`slide-commands.ts:21-28`).
4. `createSlide` never wraps frames or already-framed elements, and never splits a group across a frame boundary (`slide-commands.ts:192-201`, `221-230`).
5. Notes never enter scene JSON, MCP scene payloads (`get_canvas`, `get_slides`) or rendered PNGs. They are only reachable through `get_slide_notes` or the notes UI (`slide-data-operations.ts:30-43`; `docs/slideshow.md:11`).
6. Plain viewers cannot read notes. The Present role reads them without editing. Owners and editors read and write. The server is authoritative (`functions/src/slide-notes.ts:81-88`); the client mirrors it (`slide-data-operations.ts:201-204`).
7. Note writes are compare-and-swap on the note revision. A conflict keeps the local draft (`slide-notes.tsx:113-117`; `functions/src/slide-notes.ts:125`). The same `mutationId` from the same actor is idempotent (`:101-110`).
8. An acknowledgement must not overwrite text typed while the request was pending. `acknowledgeNote` only replaces text when the `mutationId` matches (`notes-store.ts:46-68`).
9. Note writes carry no board generation or fence (removed with the v1 history protocol in Phase 3); concurrency is handled by the per-note revision (item 7).
10. Preview images are cached only under a content fingerprint. A stale render is never shown in place of a newer key (`slide-preview.tsx:72`).
11. The MCP server sends each operation to exactly one adapter. Only that adapter's socket can acknowledge it (`index.ts:55-58`, `732`).
12. A presentation-role adapter never performs drawing mutations (`presentation-data-bridge.ts:43-44`).

## 8. Cross-area touchpoints

| Area | Touchpoint |
|---|---|
| Board editor / scene session | `createSceneSession` feeds `SlidesPanel` through `useSyncExternalStore` (`board-editor.tsx:251`, `slides-panel.tsx:66`). `onChange` publishes before the permission gates (`board-editor.tsx:2927-2928`). `canEdit` is computed from `isReadOnly`, spectator mode, collab transitions, `accessDenied` and the restoration gate (`board-editor.tsx:3746-3753`) |
| Excalidraw patch | `frameTool`, `frameVariant:'slide'`, `getFrameLabel`, `onDuplicate` come from `patches/@excalidraw__excalidraw@0.18.1.patch` |
| Sidebar | `BoardSidebar` hosts the Slides tab (`features/sidebar/board-sidebar.tsx`, `slides-panel.tsx:185-245`) |
| Board history | `readCurrentBoardNotes`, `readVersionBoardNotes`, `restoreBoardNotes` feed the history preview and restore (`persistence/v2/history-source.ts`); the checkpoint trigger stores version notes (`functions/src/v2/notes.ts`). The v1 history store and editing gate are no longer used |
| Sharing / permissions | `sharingService.getShareConfig`, `saveShareConfig`, `subscribeToSharedBoard` (reads the policy views and the v2 head: `loadV2Scene` plus an `onSnapshot` on `sceneHeads/{id}`); `projectService.manage`; `policyRole` / `strongestRole`; `canReadSpeakerNotes` / `canAccessAsset` in `functions/src/asset-policy.ts` |
| Auth | `ensureAuthenticatedUser` (anonymous sign-in) before note calls (`presentation.tsx:210`, `slide-data-operations.ts:206`) |
| Workspace | `workspaceApi.listWorkspace`, `createBoard`, `createProject` and `renameBoard` for the board MCP tools |
| Settings | `use-mcp-status.ts` probes the same bridge URL and opens throwaway sockets that briefly register as adapters; `mcp-settings-section.tsx` shows the result (split out of `settings-page.tsx` in `caa06c2`). `vite.config.ts` has `/api/mcp/start` and `/api/mcp/stop` |
| App chrome / theme | `useAppChrome().setPresentationActive` hides the header (`presentation.tsx:42-46`); `useTheme` |
| Window events | `slide-notes-updated` (MCP note writes → `SlideNotes` reload and presentation notes refetch). The v1 `board-history-local-save` and `board-history-editing-state` events are gone |

## 9. Observed risks

Risks S1–S6 and B1–B17 were found at `fcddd8b`; see the line-reference note in §5. C1 (S1/S2 bridge exposure) was fixed in `2a59f2b`, B2 in Phase 1, and B1 no longer applies (Phase 3); the others were not re-checked.

### 9.1 Security (local bridge)

| # | Risk | Location | Why |
|---|---|---|---|
| S1 | The WebSocket server listens on every network interface | `packages/mcp/src/index.ts:713` | No `host: '127.0.0.1'` is passed, so `ws` binds every interface. A LAN peer can connect as an adapter. README says 127.0.0.1 (`README.md:51`) |
| S2 | No Origin check, pairing or authentication, and any socket can take over the active adapter | `index.ts:714-737` | Any socket that sends `{type:'scene'}` becomes `activeAdapter`. It then receives every later agent operation (including note text and share parameters), can return forged results, and can feed attacker-written scene text to the agent (prompt injection) |
| S3 | The browser trusts any process on port 8787 | `board-editor.tsx:2088-2098`; `presentation-data-bridge.ts:34-39` | If another local process holds 8787, it can send `share_board {generalAccess:'anyone_with_link', generalRole:'editor', boardId:<any>}`, `share_project` or `clear_canvas` to a signed-in tab. The production hosted app connects as well. Server-side rules still apply, but the user's own credentials authorize the change |
| S4 | No client-side owner check for `share_board` | `slide-data-operations.ts:137-140` | Only `share_project` checks for the owner (`:121`). Editor and Present adapters attempt `saveShareConfig` and rely entirely on backend rules. `docs/slideshow.md:68` describes this as "owner-only" |
| S5 | `inviteRole` defaults to `editor` | `index.ts:620-623`; `slide-data-operations.ts:60` | An agent that invites someone without giving a role grants edit access, not the least privilege |
| S6 | `update_elements` can write any field | `index.ts:241-244`; `board-editor.tsx:2173-2176` | Only `id` and `type` are removed. `customData.agenticWhiteboard.slide`, `frameId` and `isDeleted` can be patched directly. This goes against the plan's "Generic patches must not circumvent metadata validation" (`docs/plans/slideshow-implementation-plan.md:95`) |

### 9.2 Bugs and races

| # | Risk | Location | Why |
|---|---|---|---|
| B1 | `set_slide_notes` over MCP failed after any history restore (`BOARD_GENERATION_CONFLICT`) | — | Subject removed in Phase 3: notes carry no generation |
| B2 | A handler exception leaves `operationRef` set | `board-editor.tsx:2158`, `2162-2179`, `2233-2235` | Synchronous handlers have no try/catch. Examples: a bad skeleton passed to `convertToExcalidrawElements`, or a missing `patches` field. The agent then times out and `operationRef.current` stays non-null, which turns off `onChange` scene publishing (`:3042`) until the next successful operation. The "Unsupported slide command" path also returns without resetting it |
| B3 | Asynchronous operations block scene publishing while they wait | `board-editor.tsx:2158`, `2348-2510` | `operationRef` stays set across `await`s (`export_image`, `list_*`, `create_board`). User edits made during that time are not sent to the server, so `revision` and `scene` go stale |
| B4 | A timed-out operation can still be applied | `index.ts:63-66` | The browser is not told to cancel. A late `scene` message with that `operationId` is dropped entirely (`:732`), so the server's scene stays stale. A retried `add_elements` then creates duplicates |
| B5 | `expectedRevision` is not atomic | `index.ts:37-46` | It is compared with the server's cached revision before the send. A user edit in flight can land between the check and the apply. `revision` also counts focus republishes and presentation-tab publishes |
| B6 | Whichever tab last published becomes the operation target | `index.ts:734`; `presentation-data-bridge.ts:64` | Editing or focusing any other tab (including a Present tab, which refuses drawing operations) silently changes the target board. This is documented, but surprising |
| B7 | Theme or auth changes reconnect the editor socket | `board-editor.tsx:2543-2555` | Pending operations on the old socket are rejected as "adapter disconnected" |
| B8 | `auto_layout` breaks containment and labels | `mcp-operations.ts:241`, `279-291` | It moves every non-arrow element on its own, including bound text (`containerId`), frame children and slide frames. Arrows are not re-routed. The tool description says "update connector paths" (`index.ts:501`) |
| B9 | `add_elements` and `slide_command duplicate` do not return new IDs | `board-editor.tsx:2166`, `2237` | The agent has to diff `get_canvas` or `get_slides` to find what it created |
| B10 | MCP drawing writes may not be individually undoable | `board-editor.tsx:2165`, `2178`, `2243` | `updateScene` is called without `captureUpdate` (the Excalidraw 0.18 default is `EVENTUALLY`), while slide commands use `IMMEDIATELY`. `get_capabilities` claims "applied undoable scene" (`index.ts:116-117`) |
| B11 | `delete_elements` and `clear_canvas` on a slide frame leave orphans | `board-editor.tsx:2239-2250` | Children keep `frameId` pointing at a tombstoned frame. Notes are orphaned, unlike `slide_command remove` |
| B12 | Duplicate notes are copied fire-and-forget and errors are swallowed | `board-editor.tsx:2200-2212`, `3628-3638` | The MCP success acknowledgement arrives before notes exist. A failure only goes to `console.error` |
| B13 | Order keys can grow without a bound in some paths | `slide-commands.ts:83`, `108`, `124` | Only `applySlideCommand` checks the 160-character length. If either part of a key goes past 120 digits, the regex check fails (`slide-model.ts:5`) and the slide silently turns back into an ordinary frame. This needs hundreds of alternating inserts, so the risk is low |
| B14 | Notes identity can differ between the panel and MCP | `board-editor.tsx:3736-3740` vs `slide-data-operations.ts:207` | The panel uses `'local-user'` for local-owner projects. MCP uses `auth.currentUser.uid` when it exists (for example an anonymous UID), so the two may read different IndexedDB drafts. This is possible but not verified |
| B15 | Presentation route: no Esc handler, and note failures look empty | `presentation.tsx:233-257`, `217-219` | Esc leaves the slideshow running in a window. A permission failure on notes shows the same "No speaker notes" text as an empty note |
| B16 | Shared presenter notes do not live-update | `presentation.tsx:205-232` | They refetch only on slide change or a same-tab `slide-notes-updated` event. Editor Speaker view polls every 15 s (`slide-notes.tsx:176`) |
| B17 | Bridge `onmessage` has no try around `JSON.parse` | `board-editor.tsx:2096`; `presentation-data-bridge.ts:38` | A malformed frame throws inside the handler and no result is sent |

### 9.3 Doc/code disagreements

| # | Doc claim | Code | Location |
|---|---|---|---|
| D1 | "retries its local bridge connection every second" (`README.md:20`) | 5 s base with ×1.5 backoff up to 60 s (editor); fixed 5 s (presentation) | `board-editor.tsx:2082`, `2517`; `presentation-data-bridge.ts:61` |
| D2 | Bridge "at `ws://127.0.0.1:8787`" (`README.md:51`) | Listens on all interfaces | `index.ts:713` |
| D3 | "`expectedRevision` protects callers from overwriting a scene changed by someone else" (`README.md:55`) | Only a pre-dispatch check against the cache; not atomic | `index.ts:37-46` |
| D4 | `share_board` "uses the existing owner-only permission service" (`docs/slideshow.md:68`) | No owner check on the client; editors and Present adapters can attempt it | `slide-data-operations.ts:137-140` |
| D5 | `auto_layout` "update connector paths" (`index.ts:501`) | Arrows are excluded and never adjusted | `mcp-operations.ts:241` |
| D6 | Fullscreen "2560-pixel target" (`docs/slideshow.md:17`) | True in the editor stage. The presentation route renders at 1920 | `presentation.tsx:181` |
| D7 | Security audit §12 says commands are broadcast and the scene persists after disconnect (`docs/security-audit-2026-10-02.md:145`) | Now single-target, and the scene is cleared when the active adapter disconnects. Binding, Origin and pairing are still missing. `tests/security-mcp-repro.mjs:39-51` still expects broadcast and a stale scene, so it would now hang or fail | `index.ts:55-58`, `765-770` |
| D8 | Plan: optional slide titles; BroadcastChannel for the second window (`docs/plans/slideshow-implementation-plan.md:14`; `docs/research/slideshow-architecture-2026-10-06.md:120`) | No titles. The popup is a React portal sharing state (`docs/slideshow.md:38` matches the code) | `slide-model.ts:80-84`; `speaker-view.tsx:9` |
| D9 | ADR 004: snapshot presentation publishing and a `presentations` callable | Superseded. No snapshot code is in this area | `docs/decisions/004-presentation-only-sharing.md:3` |
| D10 | README agent config uses a hard-coded macOS path to a former repo name `agentic-whiteboard` | Package is `@agentic-whiteboard/mcp` 0.1.0, but the server reports `open-excalidraw` 0.2.0 | `README.md:45`; `packages/mcp/package.json:2-4`; `index.ts:100` |
