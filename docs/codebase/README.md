# OpenExcalidraw codebase guide

OpenExcalidraw is a hosted Excalidraw whiteboard with projects, Google-Docs-style sharing, real-time collaboration, version history, slides with speaker notes, and a local MCP bridge so AI agents can draw on the open canvas. It runs at <https://open-excalidraw-b2ab4.web.app/> (production) and `http://localhost:5173/` (dev).

This folder is a map of the code. It was first written at commit `fcddd8b` (2026-11-21) and updated for the core rework on branch `rework/simple-core` (Phase 3, 2026-11-22), which replaced the scene, history and collaboration core ("v1") with the simple core of [ADR 008](../decisions/008-simple-board-core.md) ("v2"). Code wins over the older design docs in `docs/`; where they disagree, each area doc lists the disagreement. Nothing from the rework is deployed yet.

## Reading order

| Doc | Read it for |
|---|---|
| **This page** | Architecture, data stores, environments, vocabulary |
| [feature-map.md](feature-map.md) | Every user-visible feature → where it is in the UI and the code |
| [user-journeys.md](user-journeys.md) | End-to-end flows per persona, with branches and failure states |
| [risk-register.md](risk-register.md) | Ranked list of likely bugs, security holes and cost risks, with their status after the rework |
| [app-shell-and-ui.md](app-shell-and-ui.md) | Boot, routing, auth, contexts, header, Settings, share dialog UI, fonts, Vite config |
| [board-editor-and-scenes.md](board-editor-and-scenes.md) | The editor route and its hooks, the persistence boundary, the board core (scene stores, session), images, import, Excalidraw patch |
| [workspace-projects-sharing.md](workspace-projects-sharing.md) | Workspace home, projects, boards CRUD, bulk export, Firestore model, permission matrix and rules |
| [realtime-collaboration.md](realtime-collaboration.md) | RTDB room tree and rules, presence, cursors, LWW merge, spectator cap, room cleanup |
| [version-history.md](version-history.md) | Server checkpoints, local checkpoints, preview, restore, retention |
| [slides-presentation-mcp.md](slides-presentation-mcp.md) | Slides model, notes, slideshow, presenter view, Present role, the 32 MCP tools and bridge protocol |
| [backend-functions.md](backend-functions.md) | The 16 Cloud Functions, scene storage, migration, rules, emulator configs |
| [testing-and-tooling.md](testing-and-tooling.md) | Running locally on Windows, every pnpm script, test catalogue, CI |
| [existing-docs-index.md](existing-docs-index.md) | Every older doc in `docs/`, classified current / historical / stale, plus project timeline |
| [code-index.md](code-index.md) | Generated AST summary: every top-level symbol per file, hooks and effects of big components, module dependency graph. Regenerate with `node scripts/generate-code-index.mjs` |
| [../rework/PROGRESS.md](../rework/PROGRESS.md) | The rework log: phases, commits, deploy order, open items |

## Architecture

```mermaid
flowchart LR
  subgraph Agent["Developer machine"]
    AC["Agent client<br/>(Claude Code, Codex, …)"]
    MCP["packages/mcp<br/>stdio MCP server"]
    AC <-->|stdio| MCP
  end

  subgraph Browser["Browser tab — apps/whiteboard (React 18 + Vite + Excalidraw 0.18 patched)"]
    Shell["Shell: router, auth, theme, settings"]
    WS["Workspace: projects, boards, export"]
    ED["Board editor<br/>(useBoardPersistence)"]
    BC["Board core: BoardSession<br/>scene stores, live room, history"]
    SL["Slides / presentation"]
    LS[("IndexedDB<br/>board-core scenes + checkpoints;<br/>RxDB workspace metadata")]
    ED --> BC
    ED --- SL
    BC --> LS
    WS --> LS
  end

  MCP <-->|"WebSocket :8787<br/>scene + operations"| ED

  subgraph Firebase["Firebase project"]
    AUTH["Auth: Google + anonymous"]
    FS[("Firestore<br/>projects, shares, share views,<br/>sceneHeads + versions, slideNotes")]
    RTDB[("Realtime DB<br/>rooms (sessions, presence,<br/>elements), access mirror")]
    ST[("Storage<br/>scene objects, images")]
    FN["Cloud Functions (16)<br/>callables, triggers, daily cleanup"]
    HOST["Hosting: SPA"]
  end

  Shell --> AUTH
  WS -->|"callables + listeners"| FN
  BC -->|"upload object + head CAS (rules)"| ST & FS
  BC <-->|"live room (lazy)"| RTDB
  SL -->|slideNotes| FN
  FS -->|"sceneHeads trigger"| FN
  FN --> FS & RTDB & ST
  WS -->|"own metadata"| FS
  HOST -.serves.-> Browser
```

How the pieces fit:

- **Local first.** Every edit is written to the board-core IndexedDB record at once. The cloud save follows after 450 ms. The app works offline and in "continue without signing in" mode.
- **One object per revision.** A board's cloud scene is an immutable gzip object in Storage (`boards/{id}/scenes/{revision}-{uuid}.json.gz`) pointed at by Firestore `sceneHeads/{id}`. Clients upload the object and move the head with a compare-and-swap transaction; the rules check both. A conflicting save merges with the newer head by last-writer-wins and retries. No callable is on the save path.
- **History is server-side.** A trigger on `sceneHeads` keeps the previous object as a version (at most one per 5 minutes of activity, plus every restore, import and named save); a daily job deletes versions after 30 days. Restore is a normal save.
- **Live collaboration is lazy.** A shared board's tab joins `rooms/{id}/sessions`. With two or more sessions, tabs exchange complete elements through RTDB transactions and merge them by `version` / `versionNonce`. Up to 10 live editors; later sessions spectate.
- **Access is decided on the server.** Share policy lives in Firestore `boardShares` / `projectShares`, written only by functions and readable only by the owner. Others read email-free share views. The policy is mirrored into RTDB `boardAccess` / `projectAccess` so RTDB rules can enforce it. When read access narrows, Storage download tokens of the board are revoked.
- **Old boards migrate lazily.** A board without a head is converted on first open by the `migrateBoardToV2` callable (any reader may trigger it); an operator script migrates all boards at once.
- **Agents talk to the browser, not the backend.** The MCP server holds no data. It forwards tool calls over a local WebSocket to whichever editor tab last published a scene, and returns once the tab echoes the operation ID.

## Where data lives

| Data | Local (browser) | Cloud | Written by |
|---|---|---|---|
| Projects and board metadata | RxDB `projects`, `boards` | Firestore `users/{uid}/projects/{pid}(/boards/{bid})` | Client (owner), functions for shared |
| Share policy | — | Firestore `projectShares`, `boardShares` (owner-readable), `*ShareViews` (+ `members/{email}`); RTDB `projectAccess`, `boardAccess` | Functions only |
| Board scene (elements, persisted appState, file metadata) | IndexedDB `open-excalidraw-board-core-v2` (`scenes`) | Storage `boards/{bid}/scenes/*`, Firestore `sceneHeads/{bid}` | Client (rules-checked), migration |
| Images | Local scene record (bytes) | Storage `boards/{bid}/files/{fileId}` | Client upload once (rules-checked) |
| Live room | — | RTDB `rooms/{bid}/{sessions,presence,elements}` | Client (rules-checked), daily cleanup |
| Version history | IndexedDB `checkpoints` (local-only boards) | Firestore `sceneHeads/{bid}/versions`, the kept Storage objects | `checkpointSceneHead` trigger |
| Speaker notes | IndexedDB drafts; note log for local-only boards | Firestore `slideNotes/{bid}/notes`, `receipts`, `versions/{rev}/pages` | `slideNotes` callable, checkpoint trigger |
| v1 local data (read once for import) | `agentic-whiteboard:shared-drafts`, v1 board history store | — | Not written any more |
| Preferences | localStorage (`theme`, `sidebar-pinned`, `library`, `local-workspace`, `user`) | Firestore `projectPreferences` (archive) | Client |

Legacy v1 cloud data (`boardScenes/**`, `*/assets/*`, RTDB `boards/`, `presence/`, `activeSessions/`, `system/`) stays until it is purged after migration; only the Admin SDK can read it.

## Environments

| Environment | Firebase project | Regions | Notes |
|---|---|---|---|
| Production | `open-excalidraw-b2ab4` | Callables and schedules `asia-southeast1`, Firestore triggers `asia-south1` | App Check enforced |
| Development (`default`) | `open-excalidraw-dev-2` | `us-central1` | App Check off |
| Emulators | `demo-image-persistence`, `demo-regression`, `demo-v2-backend`, … | `us-central1` | One `*.firebase.json` per test family; see [backend-functions.md §5](backend-functions.md#5-emulator-configurations) |

## Repository layout

| Path | What it is | Size |
|---|---|---|
| `apps/whiteboard/src` | The web app (React, TanStack Router/Query, Radix, Excalidraw); the board core is `features/board-core` | ~19k lines TS/TSX + 5k CSS |
| `functions/src` | Cloud Functions (Node 22, 2nd gen); v2 core in `functions/src/v2` | ~3.3k lines; compiled `functions/lib` is committed |
| `packages/storage` | RxDB workspace store (metadata), the v1 local history store (read once for import) and scene merge | ~1.7k lines |
| `packages/mcp` | Stdio MCP server + WebSocket bridge | ~0.9k lines |
| `patches/` | pnpm patch of `@excalidraw/excalidraw` (slide frames, fonts, sidebar dock, ICO, undo of `customData`) | — |
| `firestore.rules`, `database.rules.json`, `storage.rules` | Security rules | 12 KB, 18 KB, 7 KB |
| `scripts/` | `generate-code-index.mjs`, `measure/` (metrics harness), `v2/migrate-all.mjs` (operator migration) | — |
| `tests/`, `apps/whiteboard/tests/` | Unit, emulator and browser E2E suites | see [testing-and-tooling.md](testing-and-tooling.md) |
| `docs/` | ADRs, feature notes, rework docs, older plans, handoffs and research | see [existing-docs-index.md](existing-docs-index.md) |

## Vocabulary

| Term | Meaning | Analogy |
|---|---|---|
| **Head** | `sceneHeads/{boardId}`: the one mutable document saying which scene object is current, with an integer `revision` | A Git branch pointer |
| **Scene object** | An immutable gzip file holding the whole scene of one revision | A Git commit |
| **CAS** | Compare-and-swap: a save succeeds only if the head is still at the revision the client started from | A ticket number at a deli counter |
| **LWW** | Last-writer-wins merge per element: higher `version`, then lower `versionNonce` | — |
| **Tombstone** | A deleted element kept as `isDeleted: true` so the deletion syncs; dropped after 30 days | — |
| **Room** | RTDB `rooms/{boardId}`: sessions, presence and live element records of one board | A meeting room that opens when the second person arrives |
| **Spectator** | A session beyond the 10 live editors: sees live edits, cannot edit | — |
| **Version / checkpoint** | A kept old scene object listed under `sceneHeads/{id}/versions` (server) or a local checkpoint (local-only boards) | A photo filed every few minutes |
| **Lazy migration** | Converting a v1 board to a v2 head on first open (`migrateBoardToV2`) | — |
| **v1 / v2** | The old core (chunked scenes, generations, epochs, outbox) and the new one (ADR 008) | — |
| **Present role** | A share role that shows only the presentation page, not the editor | — |
