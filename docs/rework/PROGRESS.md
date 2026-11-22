# Core rework: progress log

Goal: keep the product surface (UI, workspace, sharing UI, slides, presenter view, fonts, MCP tools) and replace the over-built sync/storage core with a simpler design on Firebase. Background: [../codebase/README.md](../codebase/README.md) and [../codebase/risk-register.md](../codebase/risk-register.md).

Branch: `rework/simple-core` (local only, not pushed). Nothing is deployed to any Firebase project; all new backend work is verified on local emulators.

## Phases

| Phase | Scope | Status |
|---|---|---|
| 0a | Bug-fix archaeology: catalogue every bug fix and the special handling it introduced, so the new core keeps the behaviour | in progress |
| 0b | Baseline measurements of the current approach (static + runtime), with a re-runnable harness | in progress |
| 0c | Fix critical security holes C1–C5 | in progress |
| 0d | CI and Windows-safe test runners | in progress |
| 1 | Split `BoardEditor` behind a board-session seam | not started |
| 2 | New core: scenes, history, collaboration (simple design) + migration | not started |
| 3 | Delete old core, clean feature modules, compare metrics | not started |

## Working rules for agents

- **Never commit, stash, reset, checkout or rebase.** The orchestrator owns git and commits per task.
- **Stay inside your file ownership** (listed in your brief). If you need a change in a file you don't own, write it under "Requests" in your report instead.
- **Only the CI agent edits the root `package.json`.** Others report scripts they want added.
- **Emulator ports.** Never use the default ports or the ports in existing `*.firebase.json` files while other agents run. Each agent gets its own config and port block:

| Agent | Config file | Port block |
|---|---|---|
| Baseline measurement | `measure.firebase.json` | 9300–9399 |
| Security fixes | `security-fixes.firebase.json` | 9400–9499 |
| CI runners | existing configs (sequentially) | as configured |

- **Firebase CLI:** `pnpm exec firebase …` (installed as a workspace dev dependency). Java 17 is on PATH.
- **Chrome:** `C:\Program Files\Google\Chrome\Application\chrome.exe`, via `puppeteer-core`, headless.
- **Never touch production** (`open-excalidraw-b2ab4`) or the dev project (`open-excalidraw-dev-2`). No deploys. Emulators use `demo-*` project IDs only.

## Log

| Date | Event |
|---|---|
| 2026-11-22 | Branch created; codebase docs committed (`f569844`); `firebase-tools` added as a dev dependency |
| 2026-11-22 | Phase 0 agents launched (ledger, baseline, security, CI). [ADR 008](../decisions/008-simple-board-core.md) drafted: the target design for scenes, history, collaboration and the `BoardSession` seam |
