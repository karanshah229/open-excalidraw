# User journeys

End-to-end journeys through OpenExcalidraw, from the user's point of view, with the branches the code takes and the failure states a user can land in. Each journey links to the technical sequence diagram in the area doc that owns it. Line numbers are as of commit `fcddd8b`.

| # | Journey | Persona | Technical detail |
|---|---|---|---|
| J1 | First visit: sign in or work locally | New user | [app-shell-and-ui.md §6.2](app-shell-and-ui.md#62-sign-in-and-anonymous-handling) |
| J2 | Create a project and board, draw, autosave | Owner | [board-editor-and-scenes.md §6.1–6.2](board-editor-and-scenes.md#6-key-flows) |
| J3 | Share a board or project | Owner | [workspace-projects-sharing.md §6](workspace-projects-sharing.md#6-key-flows) |
| J4 | Open a shared link | Invitee / link visitor | [workspace-projects-sharing.md §6](workspace-projects-sharing.md#recipient-opens-a-shared-link) |
| J5 | Draw together in real time | Two or more editors | [realtime-collaboration.md §6](realtime-collaboration.md#6-key-flows) |
| J6 | Work offline, then reconnect | Owner or editor | [version-history.md §6.4](version-history.md#64-offline-then-reconnect) |
| J7 | Browse history and restore a version | Owner or editor | [version-history.md §6.2–6.3](version-history.md#6-key-flows) |
| J8 | Build slides and present | Owner or editor | [slides-presentation-mcp.md §6.1, §6.3](slides-presentation-mcp.md#6-key-flows) |
| J9 | Present to an audience via a Present link | Present-role recipient | [slides-presentation-mcp.md §6.2](slides-presentation-mcp.md#62-viewer-joins-a-live-presentation-present-role) |
| J10 | Let an AI agent draw via MCP | Developer | [slides-presentation-mcp.md §6.4–6.5](slides-presentation-mcp.md#64-agent-calls-add_elements-end-to-end) |
| J11 | Import a file, export, bulk download | Any user | [board-editor-and-scenes.md §6.4](board-editor-and-scenes.md#64-import-a-excalidraw-file), [workspace-projects-sharing.md](workspace-projects-sharing.md#bulk-download) |
| J12 | Manage projects: rename, archive, delete | Owner | [workspace-projects-sharing.md](workspace-projects-sharing.md#delete-a-project-that-has-boards) |
| J13 | Return after a deploy | Any user | [app-shell-and-ui.md §6.3](app-shell-and-ui.md#63-chunk-load-recovery-after-a-deploy) |

## J1. First visit: sign in or work locally

The root route shows a sign-in card unless the user is signed in with Google or has chosen local mode before. Board links (`/boards/:id`), presentation links and `/?projectId=` links skip the gate, so invitees are not blocked by it.

```mermaid
flowchart TD
  A[Open app] --> B{Path?}
  B -->|/boards/:id, /presentations/:id, /?projectId=| G[Skip gate: route decides access]
  B -->|other| C{Signed in with Google<br/>or local flag set?}
  C -->|yes| W[Workspace]
  C -->|no| S[Sign-in card]
  S -->|Continue with Google| P[Firebase popup]
  P -->|success| W2[Workspace: cloud mode<br/>local + shared projects]
  P -->|error| S
  S -->|Continue without signing in| L[Set local flag] --> W3[Workspace: local mode<br/>IndexedDB only]
```

What the user sees afterwards:

- **Cloud mode.** Owned boards are kept in IndexedDB and synced to Firestore; shared projects come from one `listSharedProjects` call, and the home page polls every 10 s.
- **Local mode.** Everything stays in this browser. A placeholder identity appears in the Share dialog and Settings → Account, and local projects show a "Shared" badge (both are known issues; see [feature-map.md §10](feature-map.md#10-known-gaps-and-behaviour-seen-in-the-running-app)).

## J2. Create a project and board, draw, autosave

```mermaid
flowchart LR
  A[New board] --> B[Name + pick or create project]
  B --> C[Board saved in IndexedDB]
  C --> D[Editor opens at /boards/:id]
  D --> E[Draw]
  E --> F[450 ms idle]
  F --> G[Save to IndexedDB<br/>+ local history version + outbox entry]
  G --> H{Online and signed in?}
  H -->|yes| I[Background sync: upload images,<br/>commit scene chunks with compare-and-swap]
  I --> J[Status: Synced]
  H -->|no| K[Status: Synced locally]
  I -->|generation moved on| X[Status: Conflict<br/>keep local / save as new / download]
```

Notes:

- Board creation in a project shared with you goes through the `createProjectBoard` callable, and the board is owned by the project owner.
- The first Excalidraw change event after load only absorbs Excalidraw's own normalisation; it does not mark the board dirty.
- Closing the tab while a save is pending triggers the browser's leave-page prompt; in-app navigation is blocked by the router until the flush finishes or the user chooses "Leave anyway".

## J3. Share a board or project

```mermaid
flowchart TD
  A[Share button] --> B[Share dialog]
  B --> C{Action}
  C -->|Add email| D[Invite as Viewer]
  C -->|Change role| E[Viewer / Editor / Present / Remove]
  C -->|General access| F[Restricted or Anyone with link + role]
  C -->|Board in project| G[Use project access]
  D & E & F & G --> H[Optimistic UI, one callable per change<br/>manageBoardAccess or manageProject]
  H -->|ok| I[Access revision bumped,<br/>access mirror updated]
  H -->|stale revision| J[Policy refreshed in dialog]
  H -->|error| K[Rolled back; Done retries]
  B --> L[Copy link → clipboard]
```

No email is sent; the owner shares the copied link. Project sharing applies to every board in the project unless a board overrides it.

## J4. Open a shared link

```mermaid
flowchart TD
  A[Open /boards/:id] --> B{Signed in?}
  B -->|no| C[Silent anonymous Firebase sign-in]
  B -->|yes| D
  C --> D[Read board share + parent project share]
  D --> E{Effective role<br/>= strongest of direct and inherited}
  E -->|none| F[Access denied card:<br/>sign in / switch account / workspace]
  E -->|Present| G[Presentation page: live slides]
  E -->|Viewer| H[Read-only editor + Make a copy]
  E -->|Editor| I[Editor; edits saved as guest drafts<br/>and committed to the owner's board]
  E -->|Owner| J[Full editor]
  H & I & J --> K[Join lobby; collaboration starts<br/>when 2+ sessions are present]
```

## J5. Draw together in real time

```mermaid
sequenceDiagram
  actor A as Editor A
  participant RT as Realtime Database
  actor B as Editor B
  A->>RT: joins lobby (solo mode, no live sync)
  B->>RT: joins lobby → 2 sessions
  RT-->>A: lobby changed
  Note over A,B: Both tabs: "Connecting to live collaboration…" (read-only),<br/>refresh committed scene, mint connection epoch,<br/>publish presence, re-seed elements
  A->>RT: element change (LWW transaction)
  RT-->>B: element record
  Note over B: apply with last-writer-wins,<br/>never enters B's undo stack
  A->>RT: cursor (33 ms throttle)
  RT-->>B: cursor + selection shown
  B--xRT: network drops
  Note over B: onDisconnect clears presence and token
  B->>RT: back online → "Refreshing board…" barrier,<br/>new epoch, re-seed
```

Limits and edge cases users can hit:

- **More than 10 sessions.** Session 11 and later get view-only mode with a "Room at editor capacity" banner.
- **Viewers.** They count in the lobby but never appear in the avatar bar.
- **Undo.** Native Excalidraw undo; undo history is cleared when the connection drops or the board changes.
- **Restore by someone else.** Every tab shows the blocking restoration modal, then reloads the restored version (J7).

## J6. Work offline, then reconnect

```mermaid
flowchart LR
  A[Offline] --> B[Edits saved to IndexedDB<br/>+ outbox; undo session ends]
  B --> C[Back online]
  C --> D[Reconnect barrier: re-check committed head]
  D --> E{Head generation changed<br/>or dirty edits conflict?}
  E -->|no| F[Outbox drains: newest capture becomes head,<br/>older ones uploaded as history-only]
  E -->|merge differs from local| G[Local tuple kept as<br/>offline-import branch in history]
  E -->|board restored meanwhile| H[Conflict state:<br/>keep local / save as new / download]
```

## J7. Browse history and restore a version

```mermaid
sequenceDiagram
  actor U as User
  participant D as History dialog
  participant F as Functions
  participant T as Other tabs
  U->>D: clock icon (right rail)
  D->>F: list versions (50 per page)
  D->>F: load newest version (verified chunks, images, notes)
  U->>D: pick a version → preview
  U->>D: Restore this version
  D-->>U: confirm if unsaved work would be lost
  D->>F: restore
  F->>F: lock Firestore + RTDB, drain live deltas,<br/>copy target into generation G+1
  F-->>T: head shows restoreOperationId
  Note over T: blocking "Restoring…" modal, editing gated
  F-->>D: new version published
  Note over U,T: every tab discards old pending work,<br/>hydrates the new head, clears undo
```

Restoring keeps current sharing settings. Unsynced offline work from other collaborators is discarded by design (see [version-history.md §9.2](version-history.md#92-data-loss-paths-most-are-by-design)).

## J8. Build slides and present

```mermaid
flowchart TD
  A[Slides panel] --> B{Has slides?}
  B -->|no| C[Create slide → slide tool armed]
  C --> D[Drag a frame on canvas]
  B -->|yes| E[Thumbnails, prev/next]
  A --> F[Select frames + toolbar → Slide<br/>converts them in place]
  E --> G[Reorder / duplicate / remove boundary]
  E --> H[Notes: saved locally per keystroke,<br/>to cloud after 600 ms]
  E --> I{Slideshow menu}
  I -->|Slideshow| J[Fullscreen overlay;<br/>arrows, Space, Home/End, Esc]
  I -->|Presenter view| K[Popup: big preview, filmstrip,<br/>timer, notes; audience stays in main tab]
```

## J9. Present to an audience via a Present link

The owner shares the board with the Present role (to people or "Anyone with the link"). Recipients opening the board link get the presentation page instead of the editor. Slides render from the live shared scene, so edits made by the owner show up. Each viewer navigates on their own; there is no follow-the-presenter mode.

## J10. Let an AI agent draw via MCP

```mermaid
sequenceDiagram
  actor Dev
  participant Agent as Agent client (Claude Code, Codex, …)
  participant MCP as packages/mcp (stdio)
  participant Tab as Editor tab
  Dev->>Agent: configure node packages/mcp/dist/index.js
  Agent->>MCP: launch (stdio)
  MCP->>MCP: listen on :8787
  Tab->>MCP: connect, publish scene (retry 5 s → 60 s)
  Agent->>MCP: get_schema, get_canvas
  Agent->>MCP: add_elements(expectedRevision)
  MCP->>MCP: check revision against cached scene
  MCP->>Tab: operation + operationId
  Tab->>Tab: convert + updateScene, autosave as usual
  Tab-->>MCP: scene with matching operationId
  MCP-->>Agent: ok + new revision
```

Settings → MCP Server shows whether the bridge is reachable. Start/Stop only works on the Vite dev server.

## J11. Import a file, export, bulk download

- **Import.** Menu → Open file, Ctrl+O, or drop a `.excalidraw`/`.json` file. Imported elements replace the scene as one undoable step; old elements become tombstones so the change syncs correctly.
- **Export one board.** Stock Excalidraw "Save to…" and "Export image…".
- **Bulk download.** Project menu or Settings → Download your boards; choose Excalidraw, SVG and/or PNG; downloads numbered ZIP parts of at most 256 MB with a manifest; failed boards can be retried.

## J12. Manage projects

- **Rename / Share / Delete** are owner-only in the project menu; others see Download and Archive.
- **Archive** is a personal preference and hides the project unless "Include archived" is ticked.
- **Delete** is a soft delete: shared links stop working, and the owner's local copies become read-only with the "Project deleted" status.

## J13. Return after a deploy

When a new version is deployed, old lazy-loaded code chunks disappear. The first failed chunk load triggers one silent page reload, at most once per 60 s and never while a canvas is open. On a board, the user instead sees the route error screen with a Reload button.
