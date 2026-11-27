# Feature map

Every user-visible feature of OpenExcalidraw, where you reach it in the UI, and where it lives in code. Built from the area docs in this folder, which hold the detail and the file:line references; this page is the index into them. Updated after the core rework (Phase 3, 2026-11-22); line numbers that remain in the table are from commit `fcddd8b` and may have drifted.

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
      Cloud scene head + gzip objects
      Images
      Import .excalidraw
      LWW merge, lazy migration
      Read-only and gated modes
    Sharing
      Invite by email
      Viewer, Editor, Present roles
      Anyone with the link
      Project inheritance
    Collaboration
      Lazy room on 2+ sessions
      Presence avatars, cursors
      LWW element sync
      Spectator cap 10
      Reconnect re-read
    History
      Server checkpoints
      Timeline and preview
      Restore as an LWW edit
      30-day retention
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
| Global loading overlay and "Loading board…" spinner (no percentage since the chunked loader was deleted) | all | During loads | `components/workspace-loading.tsx`, `components/board-loading.tsx` |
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
| Rename board inline (max 60 chars) | O/E | Breadcrumb pencil in editor | `use-board-persistence.ts` `renameBoard` (owner: `workspaceApi.renameBoard`; editor: `renameBoardV2`) |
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
| Excalidraw canvas with image tool, snapping on, AI off, `https:` embeds only | O/E | `/boards/:id` | `features/editor/components/board-canvas.tsx` |
| Customised main menu: Open file, Save to, Export image, Search, Help, Reset canvas, background | O/E | Hamburger menu | `features/editor/components/board-main-menu.tsx` |
| Library with starter libraries (persisted in localStorage) | O/E | Right rail → Library | `features/editor/library.ts` |
| Search on canvas | all | Right rail → Search, Ctrl+F | stock Excalidraw |
| Auto zoom-to-content on open | all | On load | `features/editor/use-canvas-interaction.ts` |
| Autosave: local IndexedDB at once, cloud save after 450 ms (one gzip object + head CAS) | O/E | Automatic | `persistence/v2/scene-adapter.ts`, `features/board-core/cloud-scene-store.ts` |
| Lazy migration of a v1 board on first open | all | Automatic | `persistence/v2/board-access.ts` `prepareV2Scene` → `migrateBoardToV2` |
| Sync status popover and board details (filename, revision, size) | O/E | (i) button in header | `components/sync-status-dropdown.tsx`, `persistence/v2/status-map.ts` |
| "Keep Local Version" in the Conflict state (only for an unreadable cloud scene): re-read and merge | O/E | Sync popover | `actions.resolveConflict` in `use-board-persistence.ts` |
| Image upload once to `boards/{id}/files/*`, hydration on load | O/E | Image tool, paste, drop | `cloud-scene-store.ts`, `board-core/scene-reader-core.ts` |
| Import `.excalidraw` / `.json` (menu, Ctrl+O, drag-and-drop) as one undoable step that wins LWW | O/E | Menu → Open file | `features/editor/use-scene-import.ts`, `board-core/merge.ts` `replaceSceneTransform` |
| Export image, save to file (stock) | all | Menu | stock Excalidraw |
| "Make a copy" into own workspace | V | Read-only header | `features/editor/use-make-copy.ts` |
| Read-only mode with "View only" badge | V | Header | `features/editor/components/board-header.tsx` |
| Leave-page protection while saves are pending | O/E | Close tab or navigate away | `features/editor/use-leave-guard.ts` |
| Offline editing; merged by LWW and saved on reconnect | O/E | Automatic | `board-core/v2-board-session.ts`, `local-scene-store.ts` |
| One-time import of unsynced v1 local edits on the first v2 open | O/E | Automatic | `persistence/v2/legacy-draft.ts` |
| Copy `.excalidraw` filename | O/E | Header dropdowns | `components/sync-status-dropdown.tsx`, `board-info-dropdown.tsx` |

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
| Lazy collab: turns on when a shared board has ≥2 sessions in `rooms/{id}/sessions` | O/E/V/A | Automatic | `features/board-core/live-room.ts` |
| "Connecting to live collaboration…" banner (700 ms, informational; canvas stays editable) | O/E | When the second person joins | `use-board-persistence.ts`, `editor-banners.tsx` |
| Presence avatars (5 + `+N`), anonymous city names and colours | O/E | Header | `collaborator-bar.tsx`, `anonymous-user.ts` |
| Live cursors and selections (33 ms throttle, cleared after 8 s idle) | O/E | Canvas | `live-room.ts` `setCursor`, `use-board-persistence.ts` |
| Live element sync with last-writer-wins merge | O/E | Canvas | `live-room.ts`, `firebase-room-transport.ts`, `board-core/merge.ts` |
| Spectator cap: the first 10 editing sessions (`canEdit: true`) by server join time edit, later ones view with a banner; viewer sessions do not count | all | Banner | `live-room.ts` `isSpectatorSession`, `roleChanged` |
| "Refreshing board…" while the server head is re-read after a reconnect | O/E | After network drop | `v2-board-session.ts` `recover()` |
| Peer saves unpersisted live edits if the author disappears; abandoned-room records recovered on next open | — | Invisible | `v2-board-session.ts` |
| Daily room cleanup (records the head already contains, stale presence) | — | Invisible | `functions/src/v2/room-cleanup.ts` |
| Follow mode | — | **Not implemented**; Excalidraw's user list is hidden by CSS | `styles.css:609-613` |

## 6. Version history

Detail: [version-history.md](version-history.md).

| Feature | Who | Where in the UI | Main code |
|---|---|---|---|
| Versions kept server-side: previous scene object kept when 5 min passed, or on restore/import/named | — | Automatic | `functions/src/v2/checkpoint-trigger.ts` |
| Local checkpoints for local-only boards (capped at 50) | L | Automatic | `board-core/local-scene-store.ts` |
| History dialog: day-grouped timeline, "Current version" first, "Load more versions" | O/E | Right rail → clock icon (bottom) | `features/history/history-dialog.tsx`, `persistence/v2/history-source.ts` |
| Isolated preview with speaker notes per slide | O/E | Select a version | `history-dialog.tsx`, `board-core/history-client.ts` |
| Restore as a normal edit; merges with pending and offline edits (no data-loss prompt); undo cleared | O/E | "Restore this version" | `history-client.ts`, `merge.ts` `replaceSceneTransform` |
| Blocking restore progress for the initiator until the restore is durable | O/E | Modal | `features/history/restoration-progress.tsx` |
| 30-day retention (named versions kept), daily cleanup | — | Invisible | `functions/src/v2/cleanup-scheduled.ts`, `cleanup-board.ts` |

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
| WebSocket bridge `ws://…:8787` to the open editor tab (retry 5 s → 60 s backoff) | developer | Automatic | `packages/mcp/src/index.ts`, `features/mcp-bridge/use-mcp-bridge.ts` |
| 32 tools: canvas read/write, selection, layout, templates, export, boards/projects, slides, notes, previews, sharing, DAG validation | developer | Agent client | catalogue in `slides-presentation-mcp.md` §5.1 |
| Write confirmation by operation ID; `expectedRevision` check (MCP-side only) | developer | — | `packages/mcp/src/index.ts:37-91` |

## 9. Backend capabilities (no direct UI)

Detail: [backend-functions.md](backend-functions.md).

| Capability | Main code |
|---|---|
| Scene head CAS and immutable scene objects (rules only, no callable) | `firestore.rules` (`sceneHeads`), `storage.rules` (`boards/{id}/scenes`, `files`) |
| Version checkpoints and version notes | `functions/src/v2/checkpoint-trigger.ts`, `v2/notes.ts` |
| Daily retention: expired versions, orphan objects and images, abandoned room records | `functions/src/v2/cleanup-scheduled.ts`, `cleanup-board.ts`, `room-cleanup.ts` |
| Migration of v1 boards (lazy callable and operator script) | `functions/src/v2/migrate.ts`, `migrate-all-admin.ts`, `scripts/v2/migrate-all.mjs` |
| Editor rename of a shared board | `functions/src/v2/rename.ts` (`renameBoardV2`) |
| Storage download-token revocation when read access narrows | `functions/src/v2/revoke-download-tokens.ts` |
| Access mirroring, share views and project callables | `functions/src/project-access.ts`, `access-role.ts` |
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
| Local-only boards in a build without a Firebase configuration | Fixed in `4e903c4`: they open from the device store (`localKeyValueBackend()`) | [risk-register.md](risk-register.md#fixed-after-phase-3) |
