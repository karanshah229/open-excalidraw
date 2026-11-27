# OpenExcalidraw

An editable Excalidraw canvas with a local MCP bridge. It is designed for Pi, Claude Code, Codex, OpenCode, agy, and any other MCP client that can launch a stdio server.

## Workspace

- `apps/whiteboard` — Vite, React, and Excalidraw.
- `packages/mcp` — stdio MCP server plus the local browser WebSocket bridge.
- `packages/storage` — storage seam and the browser IndexedDB adapter.
- `docs/decisions` — durable architecture decisions.

## Run it

```bash
pnpm install
pnpm build
pnpm dev
```

Open `http://127.0.0.1:5173/`. The canvas retries its local bridge connection with backoff (5 s, growing to 60 s; focusing the tab retries at once), so it can be opened before or after your agent client launches the MCP server.

The whiteboard and MCP process are separate by design: the web app keeps the editable scene open; your agent client owns the stdio MCP process. A single `pnpm dev:all` command is available for raw-protocol development, but it is not the normal way to attach Pi or another MCP client.

## Tests

```bash
npm test
# Equivalent for this pnpm workspace:
pnpm test
```

This runs build/typecheck/lint, every unit suite (`pnpm test:unit`, including the v2 board-core suites), project E2E, image persistence/format tests, deleted-project sync, the browser regression suites (including the confirmed board behavior contract), the v2 backend, client and editor E2E suites, the security-fix tests, the editor smoke test and the security probes, all against local demo Firebase emulators. It requires pnpm, Java 21+ (firebase-tools 15) and Google Chrome (found at its usual install path, or set `CHROME_PATH`); the Firebase CLI comes from the workspace. Logs and results are saved in `.system_generated/all-tests/`.

Single groups: `pnpm test:unit`, `pnpm check:tests`, `pnpm test:e2e:regression` (browser regression suites), `pnpm test:v2-backend`, `pnpm test:v2-client:emulators`, `pnpm test:v2-wire:e2e`, `pnpm test:security-fixes`, `pnpm test:security-probes`, `pnpm test:editor:smoke`, `pnpm test:e2e:projects`, `pnpm test:slides`. Emulator suites use fixed port blocks from their `*.firebase.json`; run suites that share a block one at a time. On Windows, point `TMP`/`TEMP` at a short directory on the repo drive and do not set `JAVA_TOOL_OPTIONS` (see [docs/rework/ci-and-test-baseline.md](docs/rework/ci-and-test-baseline.md)). Live-account checks (`--live=*`, `tests/image-*.py`) touch real projects and are never run by `pnpm test` or CI.

## Configure an agent

After `pnpm build`, point the agent's MCP configuration at this executable:

```json
{
  "mcpServers": {
    "open-excalidraw": {
      "command": "node",
      "args": ["/Users/karan/projects/Personal_projects/agentic-whiteboard/packages/mcp/dist/index.js"]
    }
  }
}
```

Start the whiteboard, then use the configured agent normally. The agent starts its own MCP child process; that child opens the local bridge at `ws://127.0.0.1:8787` and connects to the open canvas.

## Live-write contract

`add_elements`, `update_elements`, and `delete_elements` do not claim success merely because JSON was generated. Each request is sent to the browser adapter and succeeds only after the adapter returns the updated Excalidraw scene with the matching operation ID. `expectedRevision` protects callers from overwriting a scene changed by someone else.

Read `get_schema` before writing, `get_canvas` before editing existing items, and `get_selection` when acting on the current selection. `validate_dag` detects cycles among bound Excalidraw arrows.

For slide creation, previews, notes and Present sharing, see the [MCP slideshow tool contracts](docs/slideshow.md#mcp-slideshow-tools).

## Local persistence

The web app stores projects and board metadata in IndexedDB through `@agentic-whiteboard/storage` (see [ADR 002](docs/decisions/002-storage-seam-and-local-indexeddb.md)). Board content is saved by the board core (`apps/whiteboard/src/features/board-core`): every edit goes to IndexedDB first, and signed-in boards are then saved to Firebase as one compressed scene object per revision with a Firestore head, plus server-side version history and lazy live collaboration. See [ADR 008](docs/decisions/008-simple-board-core.md) and the [codebase guide](docs/codebase/README.md).
