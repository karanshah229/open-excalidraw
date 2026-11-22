# Feature map

Every user-visible feature of OpenExcalidraw, where you reach it in the UI, and where it lives in code. Built from the area docs in this folder, which hold the detail and the file:line references; this page is the index into them. Line numbers are as of commit `fcddd8b`.

Legend for the **Who** column: **O** owner, **E** editor, **V** viewer, **P** present-role recipient, **A** anonymous link visitor, **L** "continue without signing in" (local-only) user.

```mermaid
mindmap
  root((OpenExcalidraw))
    Shell
      Sign-in or local mode
      Theme light/dark/auto
      Settings: MCP status, account
      Chunk-load recovery
      Fonts: 20 families
    Workspace
      Projects and boards
      Search, filter, sort
      Thumbnails
      Archive, rename, delete
      Bulk ZIP download
    Editor
      Excalidraw canvas
      Autosave local then cloud
      Chunked cloud scenes
      Images
      Import .excalidraw
      Conflict handling
      Read-only and gated modes
    Sharing
      Invite by email
      Viewer, Editor, Present roles
      Anyone with the link
      Project inheritance
    Collaboration
      Lazy collab on 2+ sessions
      Presence avatars, cursors
      LWW element sync
      Spectator cap 10
      Reconnect barrier
    History
      Local versions and outbox
      Timeline and preview
      Restore with editing gate
      Offline import branches
    Slides
      Slide frames
      Reorder, duplicate
      Speaker notes
      Slideshow, Presenter view
      Present-role page
    Agents
      MCP stdio server
      WebSocket bridge
      32 tools
```

## 1. App shell, auth and settings

Detail: [app-shell-and-ui.md](app-shell-and-ui.md).

| Feature | Who | Where in the UI | Main code |
|---|---|---|---|
| Sign-in screen: Google popup or "Continue without signing in" | all | First visit to `/` | `components/sign-in-screen.tsx`, `app.tsx:60-74` |
| Local-only workspace (IndexedDB, no cloud) | L | Sign-in screen | `app.tsx:69-72`; flag `agentic-whiteboard:local-workspace` |
| Header with breadcrumb and status slots | all | Top bar | `app.tsx:78-99` |
| User menu: Preferences, Logout | O/E/V | Avatar, top right | `components/user-dropdown.tsx` |
| Theme light / dark / auto, pre-paint (no flash) | all | Settings → Preferences | `lib/theme-context.tsx`, `index.html:36-52` |
| MCP server status, start/stop (dev server only), permission re-check | all | Settings → MCP Server | `features/settings/use-mcp-status.ts`, `vite.config.ts:32-95` |
| Account details (read-only) and "Download your boards" | all | Settings → Account | `features/settings/settings-page.tsx:311-378` |
| Global loading overlay and board-load percentage | all | During loads | `components/workspace-loading.tsx`, `components/board-loading.tsx` |
| Access-denied card (switch account, go to workspace, sign in) | all | Board or project without access | `components/access-denied.tsx` |
| Auto-reload once after a deploy removes old code chunks | all | Invisible | `lib/chunk-recovery.ts` |
| 20 fonts (10 system, 10 bundled WOFF2), background preload, Retry notice in picker | O/E | Excalidraw font picker | `features/fonts/*` |
| Route error screen with Reload | all | Any route crash | `router.tsx:54-64` |

## 2. Workspace, projects and boards

Detail: [workspace-projects-sharing.md](workspace-projects-sharing.md).

| Feature | Who | Where in the UI | Main code |
|---|---|---|---|
| Workspace home grouped by project, plus "Last 7 days" | all | `/` | `features/workspace/workspace-home.tsx` |
| Project page | all | `/?projectId=…` or `/projects/:id` | `workspace-home.tsx:34-37` |
| Search boards (`/` to focus) | all | Search box | `workspace-filters.tsx:45-109` |
| Filter: All / Owned / Shared, include archived, project checklist | all | Funnel button | `workspace-filters.tsx:110-209` |
| Sort: latest, oldest, A–Z, Z–A | all | Sort button | `workspace-filters.tsx:10-16` |
| Empty states with quick-idea chips | all | Empty workspace or project | `workspace-empty-state.tsx` |
| Create board, optionally creating a project inline | O/L | "New board" | `create-board-modal.tsx`, `workspace-api.ts:818-835` |
| Create board in someone else's shared project (callable) | E | "New board" in shared project | `functions/src/project-access.ts:495-555` |
| Rename board inline (max 60 chars) | O/E | Breadcrumb pencil in editor | `board-editor.tsx:882-995` |
| Delete board (owner only, soft delete on server) | O | Card menu | `delete-board-modal.tsx`, `project-access.ts:288-315` |
| Project menu: Share, Rename, Download, Archive, Delete | O (others: Download, Archive) | "⋮" on a project group | `project-actions.tsx` |
| Archive / unarchive project (personal preference) | all | Project menu | `workspace-api.ts:785-801` |
| Delete project (soft; boards become read-only "Project deleted") | O | Project menu | `workspace-api.ts:802-817`, `project-access.ts:208-252` |
| Board thumbnails (lazy SVG, cached, dark-mode aware) | all | Board cards | `board-preview.tsx:56-193` |
| Sync label and Private badge on cards | all | Board cards | `board-preview.tsx:12-18,218-223` |
| Bulk download: Excalidraw / SVG / PNG as numbered ZIP parts ≤256 MB with manifest and retry | all | Project menu, Settings | `download-boards-modal.tsx`, `export-boards.ts` |
| Move board between projects | — | **Not implemented**; rules pin `projectId` | `firestore.rules:43` |

## 3. Board editor

Detail: [board-editor-and-scenes.md](board-editor-and-scenes.md).

| Feature | Who | Where in the UI | Main code |
|---|---|---|---|
| Excalidraw canvas with image tool, snapping on, AI off, `https:` embeds only | O/E | `/boards/:id` | `routes/board-editor.tsx:3601-3667` |
| Customised main menu: Open file, Save to, Export image, Search, Help, Reset canvas, background | O/E | Hamburger menu | `board-editor.tsx:3698-3710` |
| Library with starter libraries (persisted in localStorage) | O/E | Right rail → Library | `board-editor.tsx:119-138,3690-3696` |
| Search on canvas | all | Right rail → Search, Ctrl+F | stock Excalidraw |
| Auto zoom-to-content on open | all | On load | `board-editor.tsx:474-536` |
| Autosave: 450 ms debounce → IndexedDB → background cloud sync | O/E | Automatic | `board-editor.tsx:2557-2846`, `features/scenes/scene-service.ts` |
| Sync status popover (8 states) and board details (filename, version, size) | O/E | (i) button in header | `components/sync-status-dropdown.tsx` |
| Conflict actions: keep local, save as new board, download draft | O/E | Sync popover in Conflict state | `board-editor.tsx:997-1070` |
| Image upload, persistence and hydration | O/E | Image tool, paste, drop | `features/assets/scene-assets.ts` |
| Import `.excalidraw` / `.json` (menu, Ctrl+O, drag-and-drop) as one undoable step | O/E | Menu → Open file | `board-editor.tsx:3056-3130`, `features/scenes/import-scene.ts` |
| Export image, save to file (stock) | all | Menu | stock Excalidraw |
| "Make a copy" into own workspace | V | Read-only header | `board-editor.tsx:3177-3207` |
| Read-only mode with "View only" badge | V | Header | `board-editor.tsx:3441-3458` |
| Leave-page protection while saves are pending | O/E | Close tab or navigate away | `board-editor.tsx:3132-3219` |
| Offline editing with queued cloud sync | O/E | Automatic | `board-editor.tsx:2575-2599` |
| Guest drafts for shared recipients, replayed on reload | E (non-owner) | Automatic | `features/sharing/shared-scene-drafts.ts` |
| Copy `.excalidraw` filename | O/E | Breadcrumb copy icon | `board-editor.tsx:868-880` |

## 4. Sharing and permissions

Detail: [workspace-projects-sharing.md](workspace-projects-sharing.md) §4–§6.

| Feature | Who | Where in the UI | Main code |
|---|---|---|---|
| Share dialog: invite by email (defaults to Viewer) | O | "Share" in header, Slides header, project menu | `components/share-modal.tsx`, `features/sharing/sharing-service.ts` |
| Roles: Viewer, Editor, Present; Remove access | O | Person row menu | `share-modal.tsx:517-653` |
| General access: Restricted or Anyone with the link (+ link role) | O | "General access" | `share-modal.tsx:656-786` |
| Project-level sharing inherited by boards; "Use project access" | O | Share dialog banner | `share-modal.tsx:455-480`, `functions/src/project-access.ts` |
| Copy link | all with access | Share dialog | `share-modal.tsx:344-355` |
| Effective role = strongest of direct and inherited | — | On open | `workspace-projects-sharing.md` §4 |
| Anonymous Firebase sign-in for link visitors | A | Automatic on shared board | `features/collaboration/anonymous-user.ts` |
| Invitation emails | — | **Not implemented**; invitees just open the link | — |

## 5. Realtime collaboration

Detail: [realtime-collaboration.md](realtime-collaboration.md).

| Feature | Who | Where in the UI | Main code |
|---|---|---|---|
| Lazy collab: turns on when a shared board has ≥2 sessions in the lobby | O/E/V/A | Automatic | `board-editor.tsx:559-602`, `sharing-service.ts:539-695` |
| "Connecting to live collaboration…" banner (700 ms, read-only) | O/E | When the second person joins | `board-editor.tsx:2744-2793` |
| Presence avatars (5 + `+N`), anonymous city names and colours | O/E | Header | `collaborator-bar.tsx`, `anonymous-user.ts` |
| Live cursors and selections (33 ms throttle, cleared after 8 s idle) | O/E | Canvas | `use-collaboration.ts:390-568` |
| Live element sync with last-writer-wins reconciliation | O/E | Canvas | `collaboration-service.ts:485-584`, `reconcile.ts` |
| Spectator cap: first 10 sessions edit, the rest view with a banner | all | Banner | `collaboration-service.ts:737-778` |
| "Refreshing board…" reconnect barrier | O/E | After network drop | `board-editor.tsx:335-431` |
| Abandoned room checkpoint and cleanup (server, 30 s after last presence) | — | Invisible | `functions/src/scene-collaboration-fence.ts` |
| Follow mode | — | **Not implemented**; Excalidraw's user list is hidden by CSS | `styles.css:609-613` |

## 6. Version history

Detail: [version-history.md](version-history.md).

| Feature | Who | Where in the UI | Main code |
|---|---|---|---|
| Local version + outbox on every save | O/E | Automatic | `packages/storage/src/board-history.ts` |
| Outbox sync worker (head commit, history-only imports, receipts) | O/E | Automatic | `features/workspace/history-sync.ts` |
| History dialog: day-grouped timeline, 50 per page, "Saved on device / to cloud" | O/E | Right rail → clock icon (bottom) | `features/history/history-dialog.tsx` |
| Isolated preview with speaker notes per slide | O/E | Select a version | `history-dialog.tsx:22-108` |
| Restore with data-loss confirmation | O/E | "Restore this version" | `history-dialog.tsx:179-245`, `history-service.ts` |
| Blocking restore progress in every connected tab, with retry | all on board | Modal | `features/history/restoration-progress.tsx` |
| Offline edits kept as `offline-import` branches | O/E | Timeline | `history-sync.ts:224-261` |
| History upload status (pending / failed counts) | O/E | Sync popover | `components/use-history-sync-status.ts` |
| 30-day retention, hourly cleanup | — | Invisible | `functions/src/board-history-cleanup.ts` |

## 7. Slides and presenting

Detail: [slides-presentation-mcp.md](slides-presentation-mcp.md) §3–§4.

| Feature | Who | Where in the UI | Main code |
|---|---|---|---|
| Slides panel with thumbnails, prev/next counter | O/E | Right rail → Slides | `features/slides/slides-panel.tsx` |
| Create slide (arms the slide frame tool) or convert selected frames | O/E | Slides panel, toolbar → Slide | `slide-commands.ts:66-92`, Excalidraw patch |
| Reorder, duplicate (copies notes), remove boundary | O/E | Slides panel footer | `slide-commands.ts` |
| Speaker notes (IndexedDB per keystroke, cloud after 600 ms, conflict UI) | O/E | Slides panel → Notes | `slide-notes.tsx`, `notes-store.ts`, `functions/src/slide-notes.ts` |
| Slideshow: fullscreen overlay, arrows/PageUp/PageDown/Space/Home/End, Esc | O/E | Slides panel → Slideshow | `slides-panel.tsx:131-164,380-427` |
| Presenter view popup: big preview, filmstrip, timer, notes | O/E | Slideshow dropdown → Presenter view | `speaker-view.tsx` |
| Present-role page: live slides from the shared board, own Presenter View | P | Opening a board shared as Present | `routes/presentation.tsx` |
| `/presentations/:boardId` route | P/O/E | Direct link | `router.tsx:41-49` |
| Follow presenter / synced audience | — | **Not implemented** | `docs/plans/slideshow-implementation-plan.md:30` |

## 8. AI agents via MCP

Detail: [slides-presentation-mcp.md](slides-presentation-mcp.md) §5.

| Feature | Who | Where | Main code |
|---|---|---|---|
| Stdio MCP server launched by the agent client | developer | `packages/mcp/dist/index.js` | `packages/mcp/src/index.ts` |
| WebSocket bridge `ws://…:8787` to the open editor tab (retry 5 s → 60 s backoff) | developer | Automatic | `packages/mcp/src/index.ts:713`, `board-editor.tsx:2046-2555` |
| 32 tools: canvas read/write, selection, layout, templates, export, boards/projects, slides, notes, previews, sharing, DAG validation | developer | Agent client | catalogue in `slides-presentation-mcp.md` §5.1 |
| Write confirmation by operation ID; `expectedRevision` check (MCP-side only) | developer | — | `packages/mcp/src/index.ts:37-91` |

## 9. Backend capabilities (no direct UI)

Detail: [backend-functions.md](backend-functions.md).

| Capability | Main code |
|---|---|
| Chunked scene storage in Firestore (generations, chunks, manifests, compare-and-swap commit) | `functions/src/board-scenes.ts`, `scene-codec.ts` |
| Deletion ledger and tombstone compaction | `functions/src/scene-deletion-ledger.ts`, `scene-compaction-cleanup.ts` |
| Generation reset / transition | `functions/src/scene-generation-reset.ts`, `scene-generation-transition.ts` |
| Scene maintenance and safe garbage collection (planner, dry run, canary) | `functions/src/scene-maintenance-*.ts`, `scripts/scene-maintenance-*.mjs` |
| Board assets (image upload policy, access, soft delete) | `functions/src/board-assets.ts`, `asset-policy.ts`, `storage.rules` |
| Access mirroring and project callables | `functions/src/project-access.ts`, `access-role.ts` |
| Collaboration epochs and fence | `functions/src/scene-connection-epoch.ts`, `scene-collaboration-fence.ts` |
| History callables and cleanup | `functions/src/board-history*.ts` |
| Slide notes callable | `functions/src/slide-notes.ts` |

## 10. Known gaps and behaviour seen in the running app

Observed on `http://localhost:5173` in local-only mode on 2026-11-21, and confirmed in code by the area docs.

| Observation | Cause | Doc |
|---|---|---|
| A local-only project shows a **Shared** badge although access is Restricted | Local guest projects are classified as shared (`workspace-home.tsx:313-324`) | [workspace-projects-sharing.md](workspace-projects-sharing.md) R7 |
| Share dialog and Account page show a fixed placeholder identity in local mode | Hard-coded `DEFAULT_USER` (`lib/user-context.tsx:20-24`) | [app-shell-and-ui.md](app-shell-and-ui.md) §9 |
| History preview and workspace thumbnails label a slide **"Frame"** while the canvas shows "Slide 1" | Not yet traced. Likely cause: the slide label comes from the patched `getFrameLabel`, which only the editor instance applies | [board-editor-and-scenes.md](board-editor-and-scenes.md) appendix |
| The Slides panel closes after drawing a slide via "Create slide" | Not yet traced | [slides-presentation-mcp.md](slides-presentation-mcp.md) §4 |
| Console logs a `ws://127.0.0.1:8787` error on every retry when no MCP server is running | Bridge reconnect loop in the editor | [slides-presentation-mcp.md](slides-presentation-mcp.md) §5.2 |
| Deleting a board in local-only mode | Calls a callable that rejects guests | [workspace-projects-sharing.md](workspace-projects-sharing.md) R8 |
