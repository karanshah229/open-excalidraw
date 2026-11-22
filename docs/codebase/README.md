# OpenExcalidraw codebase guide

OpenExcalidraw is a hosted Excalidraw whiteboard with projects, Google-Docs-style sharing, real-time collaboration, version history, slides with speaker notes, and a local MCP bridge so AI agents can draw on the open canvas. It runs at <https://open-excalidraw-b2ab4.web.app/> (production) and `http://localhost:5173/` (dev).

This folder is a full map of the code as of commit `fcddd8b` (2026-11-21). Code wins over the older design docs in `docs/`; where they disagree, each area doc lists the disagreement.

## Reading order

| Doc | Read it for |
|---|---|
| **This page** | Architecture, data stores, environments, vocabulary |
| [feature-map.md](feature-map.md) | Every user-visible feature → where it is in the UI and the code |
| [user-journeys.md](user-journeys.md) | End-to-end flows per persona, with branches and failure states |
| [risk-register.md](risk-register.md) | Consolidated, ranked list of likely bugs, security holes and cost risks |
| [app-shell-and-ui.md](app-shell-and-ui.md) | Boot, routing, auth, contexts, header, Settings, share dialog UI, fonts, Vite config |
| [board-editor-and-scenes.md](board-editor-and-scenes.md) | `board-editor.tsx` section by section, autosave, chunked scene client, images, import, local store, Excalidraw patch |
| [workspace-projects-sharing.md](workspace-projects-sharing.md) | Workspace home, projects, boards CRUD, bulk export, Firestore model, permission matrix and rules |
| [realtime-collaboration.md](realtime-collaboration.md) | RTDB tree and rules, presence, cursors, LWW reconciliation, epochs and fences |
| [version-history.md](version-history.md) | Local history and outbox, cloud versions, preview, restore, cleanup |
| [slides-presentation-mcp.md](slides-presentation-mcp.md) | Slides model, notes, slideshow, presenter view, Present role, the 32 MCP tools and bridge protocol |
| [backend-functions.md](backend-functions.md) | All 38 Cloud Functions, chunked storage protocol, maintenance/GC, assets, storage rules, emulator configs |
| [testing-and-tooling.md](testing-and-tooling.md) | Running locally on Windows, every pnpm script, test catalogue, emulators |
| [existing-docs-index.md](existing-docs-index.md) | Every older doc in `docs/`, classified current / historical / stale, plus project timeline |
| [code-index.md](code-index.md) | Generated AST summary: every top-level symbol per file, hooks and effects of big components, module dependency graph. Regenerate with `node scripts/generate-code-index.mjs` |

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
    ED["Board editor (board-editor.tsx)"]
    COL["Collaboration"]
    HIS["History"]
    SL["Slides / presentation"]
    LS[("IndexedDB via RxDB<br/>packages/storage<br/>boards, history, outbox,<br/>drafts, notes")]
    ED --- COL & HIS & SL
    WS --> LS
    ED --> LS
  end

  MCP <-->|"WebSocket :8787<br/>scene + operations"| ED

  subgraph Firebase["Firebase project"]
    AUTH["Auth: Google + anonymous"]
    FS[("Firestore<br/>projects, boardShares,<br/>boardScenes chunks,<br/>versions, notes")]
    RTDB[("Realtime DB<br/>lobby, presence,<br/>element records,<br/>access mirror, epochs")]
    ST[("Storage<br/>images, collab snapshot")]
    FN["Cloud Functions (38)<br/>callables, triggers, schedules"]
    HOST["Hosting: SPA"]
  end

  Shell --> AUTH
  WS -->|"callables + listeners"| FN
  ED -->|"chunked commit / pinned reads"| FN
  COL <-->|"live sync"| RTDB
  HIS --> FN
  SL --> FN
  FN --> FS & RTDB & ST
  WS -->|"own metadata"| FS
  HOST -.serves.-> Browser
```

How the pieces fit:

- **Local first.** Every edit saves to IndexedDB first (450 ms debounce), together with a history version and an outbox entry. A background worker then pushes to the cloud. The app works fully offline and in "continue without signing in" mode.
- **Cloud scenes are chunked.** A board's scene in Firestore is a small mutable **head** document pointing at an immutable **revision**, whose manifest lists content-addressed **chunks**. Browsers never write scene payloads directly; they stage and commit through callables with compare-and-swap on the head.
- **Live collaboration is lazy.** A shared board runs solo until a second session appears in the RTDB lobby. Then tabs exchange complete elements through RTDB transactions and merge them with last-writer-wins on Excalidraw's `version` / `versionNonce`. A server function checkpoints the room into Firestore when it empties.
- **Access is decided on the server.** Share policy lives in Firestore `boardShares` / `projectShares`, written only by functions, and is mirrored into RTDB `boardAccess` / `projectAccess` so RTDB rules can enforce it.
- **Agents talk to the browser, not the backend.** The MCP server holds no data. It forwards tool calls over a local WebSocket to whichever editor tab last published a scene, and returns once the tab echoes the operation ID.

## Where data lives

| Data | Local (browser) | Cloud | Written by |
|---|---|---|---|
| Projects and board metadata | RxDB `projects`, `boards` | Firestore `users/{uid}/projects/{pid}(/boards/{bid})` | Client (owner), functions for shared |
| Share policy | — | Firestore `projectShares`, `boardShares`; RTDB `projectAccess`, `boardAccess` | Functions only |
| Board scene (elements, appState subset, files map, deletion ledger) | RxDB board document + history payloads | Firestore `boardScenes/{bid}` head → `revisions` → `chunks` | Functions via commit callables |
| Live room | — | RTDB `activeSessions`, `presence`, `boards/{bid}/generations/{g}/elements` | Client (rules-checked), functions prune |
| Images | Excalidraw `files` cache | Storage, served only through the `boardAsset` callable | Client upload via callable, functions |
| Version history | `boardHistoryStore` versions, payloads, outbox | Firestore `boardScenes/{bid}/versions`, `revisions`, `noteRevisions` | Functions via `boardHistory` callables |
| Speaker notes | IndexedDB drafts | Firestore note revisions via `slideNotes` callable | Client draft, function commit |
| Shared-recipient drafts | IndexedDB `agentic-whiteboard:shared-drafts` | — | Client |
| Preferences | localStorage (`theme`, `sidebar-pinned`, `library`, `local-workspace`, `user`) | Firestore `projectPreferences` (archive) | Client |

## Environments

| Environment | Firebase project | Regions | Notes |
|---|---|---|---|
| Production | `open-excalidraw-b2ab4` | Callables and RTDB functions `asia-southeast1`, Firestore triggers `asia-south1` | App Check enforced; tombstone compaction off |
| Development (`default`) | `open-excalidraw-dev-2` | `us-central1` | App Check off; compaction on |
| Emulators | `demo-image-persistence`, `demo-regression`, … | `us-central1` | One `*.firebase.json` per test family; see [backend-functions.md §6](backend-functions.md#6-emulator-configurations) |

## Repository layout

| Path | What it is | Size |
|---|---|---|
| `apps/whiteboard/src` | The web app (React, TanStack Router/Query, Radix, Excalidraw) | ~19k lines TS/TSX + 5k CSS |
| `functions/src` | Cloud Functions (Node 22, 2nd gen) | ~8k lines; compiled `functions/lib` is committed |
| `packages/storage` | Local store seam: RxDB workspace store, board history store, scene merge | ~1.7k lines |
| `packages/mcp` | Stdio MCP server + WebSocket bridge | ~0.8k lines |
| `patches/` | pnpm patch of `@excalidraw/excalidraw` (slide frames, fonts, sidebar dock, ICO, undo of `customData`) | — |
| `firestore.rules`, `database.rules.json`, `storage.rules` | Security rules | 13 KB, 46 KB, 2.5 KB |
| `tests/`, `apps/whiteboard/tests/` | ~105 unit, emulator and browser E2E tests | see [testing-and-tooling.md](testing-and-tooling.md) |
| `docs/` | ADRs, feature notes, plans, handoffs, research, reports | see [existing-docs-index.md](existing-docs-index.md) |

## Vocabulary

These terms appear throughout the code and the area docs.

| Term | Meaning | Analogy |
|---|---|---|
| **Head** | `boardScenes/{boardId}`: the one mutable document saying which revision is current | A Git branch pointer |
| **Revision** | An immutable snapshot manifest listing chunk IDs and digests | A Git commit |
| **Chunk** | A ≤512 KiB immutable slice of encoded scene records | A Git blob |
| **Generation** | A counter bumped by restore or reset; edits made against an older generation are refused | Starting a new chapter: notes written for the old chapter no longer apply |
| **Fence / restore fence** | A number checked on every write so stale writers are rejected | A ticket number at a deli counter: an old ticket is not served |
| **Connection epoch** | A server-minted token per tab connection; RTDB rules accept writes only with the current one | A visitor badge that expires when you leave the building |
| **Lobby** (`activeSessions`) | RTDB list of open tabs on a shared board; 2+ entries switch collaboration on | — |
| **LWW** | Last-writer-wins merge on element `version`, then `versionNonce` | — |
| **Tombstone / deletion ledger** | Deleted elements are kept as `isDeleted` markers, later compacted into a ledger so they don't come back | — |
| **Outbox** | Local queue of history captures waiting to upload | An email outbox |
| **Read pin** | A 5-minute lease that stops cleanup from deleting a revision while someone reads it | — |
| **Guest draft** | A non-owner editor's local copy of unsaved changes, replayed on reload | — |
| **Present role** | A share role that shows only the presentation page, not the editor | — |
