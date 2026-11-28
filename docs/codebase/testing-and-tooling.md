# Testing and tooling

How OpenExcalidraw is built, linted, type-checked and tested. All paths are relative to the repository root. Rewritten after the core rework (Phase 3, 2026-11-22): the runners are Windows-safe since Phase 0d (`f810f5d`), the v1-only suites were deleted, the behaviour suites were ported to the v2 core (`d698374`), and CI runs the v2 suites. Pass/fail history: [ci-and-test-baseline.md](../rework/ci-and-test-baseline.md).

**Bottom line:** every runner starts on Windows and Linux. `pnpm test:unit` runs all pure unit suites; four emulator runners cover the v2 backend, the v2 client, the security fixes and the v2 editor E2E; the older browser suites run through `tests/run-regression-tests.mjs`. CI (`.github/workflows/ci.yml`) runs all of them, but has not yet run on GitHub.

## 1. Purpose and layout

| Location | Contents |
| --- | --- |
| `tests/*.test.ts` | Pure Node unit tests run through `tsx` (`board-history-model`, `collab-load-simulation`, `mcp-tools-suite`, `slides-model`, `storage-scene-merge`) |
| `tests/v2-client/` | Board-core unit tests (`merge`, `cloud-scene-store`, `v2-board-session`, `parity`, with `fakes.ts`) and emulator tests (`emulator-sync`, `emulator-room`) |
| `tests/v2-wire/` | Editor-wiring unit tests (`scene-adapter`, `boundary`) and the browser E2E (`e2e.mjs`, 20 scenarios; `legacy-fixture.mjs` seeds v1 data with admin writes) |
| `tests/v2-backend/` | Rules, checkpoint trigger, cleanup, migration, format contract, notes parity, integration, operator scripts, security findings #11/#13, project claims, storage access, purge of deleted boards (`purge-deleted.test.mjs`, including the `V2_PURGE_ENABLED` switch since `08fba71`); `trigger.e2e.mjs` against the functions emulator |
| `tests/security-fixes/` | C1 MCP bridge (`mcp-bridge.test.ts`) and C2/C3 backend (`backend.test.mjs`) |
| `tests/editor/` | `m2-mcp-dispatch.test.ts` (unit) and the browser smoke (`browser-smoke.mjs` via `run-smoke.mjs`) |
| `tests/*.test.mjs`, `tests/*.mjs` | Puppeteer browser suites (regression list), emulator suites, probes |
| `tests/run-*.mjs` | Orchestrators: `run-all-tests`, `run-unit-tests`, `run-regression-tests`, `run-projects-e2e`, `run-slides-tests`, `run-security-probes` |
| `tests/helpers/` | `platform.mjs` (Chrome path, modifier key, `importFile`, `linkDir`, `spawnTool`, `killTree`), `run-with-env.mjs`, `collab-state.mjs` (reads `window.__boardCoreV2`, room sessions and heads for the ported suites) |
| `tests/fixtures/image-formats/` | Nine `pattern.*` images |
| `tests/*.py`, `tests/image-rules-status.mjs` | Live-project audit scripts (see §6.5) |
| `apps/whiteboard/tests/` | 10 browser-side fixtures loaded through Vite as `/tests/<name>.ts` |

Generated output goes to `.system_generated/` (git-ignored): logs, `results.json`, screenshots, emulator TMP directories.

## 2. Running locally on Windows

Toolchain: Node 22, pnpm 10.18, Chrome at `C:\Program Files\Google\Chrome\Application\chrome.exe` (found by `platform.mjs`; `CHROME_PATH` overrides). `firebase-tools` is a workspace dev dependency (`pnpm exec firebase`). firebase-tools 15 needs **Java 21+**: the runners use Android Studio's JBR when present. Do not set `JAVA_TOOL_OPTIONS` (it breaks the Storage emulator); the runners give each emulator a short private `TMP` under `.system_generated/`.

```powershell
pnpm install                 # applies patches/@excalidraw__excalidraw@0.18.1.patch
pnpm build                   # whiteboard tsc -b && vite build; mcp, storage, functions tsc
pnpm dev                     # Vite on http://127.0.0.1:5173
pnpm check; pnpm check:tests; pnpm lint; pnpm test:unit
node tests/v2-wire/run-e2e.mjs        # emulators + Vite 5190 + 20 E2E scenarios
```

`apps/whiteboard/.env.development` is git-ignored. When present, `pnpm dev` talks to the real development project, not to emulators; the test runners always use `demo-*` emulators.

## 3. Every pnpm script

### Root `package.json`

| Script | What it runs |
| --- | --- |
| `dev`, `dev:all`, `dev:whiteboard`, `dev:mcp` | Vite and/or the MCP server in watch mode |
| `build`, `check`, `check:tests`, `lint`, `lint:fix`, `format`, `format:check` | Build, `tsc` for packages and for `tsconfig.tests.json`, ESLint, Prettier |
| `measure` | `scripts/measure/run.mjs` (metrics harness; measure v1 with `--ref aa5fa0b`) |
| `test` | `tests/run-all-tests.mjs` (every stage, §4) |
| `test:unit` | `tests/run-unit-tests.mjs` |
| `test:v2-client`, `test:v2-client:emulators` | Board-core unit tests; emulator tests |
| `test:v2-wire`, `test:v2-wire:e2e` | Editor-wiring unit tests; browser E2E |
| `test:v2-backend` | `tests/v2-backend/run.mjs` |
| `test:security-fixes`, `test:security-probes` | C1–C3 suites; historical probes expecting FIXED |
| `test:editor:smoke` | `tests/editor/run-smoke.mjs` |
| `test:e2e:regression` and the single-suite shortcuts (`test:e2e:collab`, `test:e2e:chaos`, `test:e2e:visual`, `test:network`, `test:repro`, `test:inactive`, `test:zoom`, `test:solo`, `test:undo`, `test:collab:undo`, `test:flash`, `test:owner`, `test:solo:undo`, `test:collab:ops`, `test:mcp:e2e`, `test:dropdown`, `test:e2e:undo-session`, `test:e2e:board-info`) | `tests/run-regression-tests.mjs [--test=<file>]` |
| `test:e2e:projects` | `tests/run-projects-e2e.mjs` |
| `test:images`, `test:images:formats`, `test:images:formats:prod-bundle`, `test:images:cloud`, `test:images:formats:cloud` | Image suites, local or on `image-persistence.firebase.json` |
| `test:images:formats:dev` | Writes to the development project (`--live=development`) |
| `test:sync:deleted-project`, `test:slides:notes` | Emulator suites on `image-persistence.firebase.json` |
| `test:slides`, `test:slides:prod` | Slides model + browser; production bundle |
| `test:mcp` | `tests/mcp-tools-suite.test.ts` |
| `test:history:local`, `test:history:model` | `board-history-local.test.mjs` (browser), `board-history-model.test.ts` |
| `test:e2e:metadata` | Build, then `metadata-assets.test.mjs` |
| `check:images:deployment` | `python3 tests/image-deployment-status.py` (read-only audit of dev and prod) |

Package scripts: `apps/whiteboard` (`dev`, `build`, `check`), `packages/mcp` (`dev`, `build`), `packages/storage` (`build`, `check`), `functions` (`build`, `check`, `backfill:access`, which runs the share-view backfill with `--views-only`, its only mode since `08fba71`).

## 4. Orchestrators

### `tests/run-unit-tests.mjs` (`pnpm test:unit`)

Runs: `board-history-model`, `collab-load-simulation`, `mcp-tools-suite`, `slides-model`, `storage-scene-merge`, `editor/m2-mcp-dispatch` (tsx), `image-access-policy` (node), `tests/v2-client/{cloud-scene-store,merge,parity,v2-board-session}.test.ts` and `tests/v2-wire/{scene-adapter,boundary}.test.ts` (tsx `--test`). Logs in `.system_generated/unit/`. `collab-load-simulation` is a known baseline failure.

### `tests/run-all-tests.mjs` (`pnpm test`)

Stages in order (`E2E_TEST_STAGES=a,b` selects some): `build`, `typecheck`, `lint`, `unit`, `history-local`, `slides-browser`, `slides-production`, `projects-e2e`, `images-local-persistence`, `images-local-formats`, `images-production-bundle-formats`, `images-cloud` (re-enters itself under `firebase emulators:exec` on `image-persistence.firebase.json` and runs `images-cloud-persistence`, `images-cloud-formats`, `presentation-access`, `slide-notes-access`, `deleted-project-sync`), `older-browser-regression`, `v2-backend`, `v2-client-emulators`, `security-fixes`, `v2-wire-e2e`, `editor-smoke`, `security-probes`. It copies `functions/lib` into a temp runtime with `.env.demo-*` files, so a developer's live settings cannot change test policy.

The Firebase-free local suites (`images-local-*`, `images-production-bundle-formats`, `slides.e2e`, `slides-production`) were skipped at `d698374` through `tests/helpers/known-product-gaps.mjs` because local-only boards could not open without Firebase. `4e903c4` fixed that and deleted the helper; they all run again. `fonts.test.mjs` runs too when started by hand (it now builds and previews a Firebase-free bundle in mode `e2e`), but it is still in no runner or CI job.

### `tests/run-regression-tests.mjs`

Starts `regression.firebase.json` emulators (`demo-regression`) and a Vite server with `regression-fixture.ts`, then runs each file in its list sequentially (`--test=a.mjs,b.mjs` selects). Current list: `board-rail-ui`, `undo-session-lifecycle`, `sharing-flow-audit`, `export-retry`, `presentation-access`, `slides-shared`, `board-behavior-contract` (600 s timeout), `e2e-collab-suite`, `collab-chaos-live`, `network-lifecycle`, `repro-user-str`, `inactive-tab-presence-cursor`, `board-auto-zoom-center`, `solo-no-collab-banner`, `incognito-undo-beforeunload`, `collab-undo-resurrect`, `delete-all-reload-flash`, `unauthenticated-owner-hidden`, `solo-delete-collab-undo`, `collab-undo-further-ops`, `mcp-live-e2e`, `mcp-slides-e2e`, `create-board-modal-dropdown-scroll`, `e2e-smoke-test-and-screenshots`, `e2e-non-anonymous-test`, `browser-collab-verify`, `e2e-visual-screenshots`. The `--history`/`--legacy-functions` modes were removed in Phase 3.

### Emulator runners

| Runner | Config | What it runs |
| --- | --- | --- |
| `tests/v2-backend/run.mjs` | `v2-backend.firebase.json` (9500–9599, `demo-v2-backend`) | Builds `functions/src` into a temp dir (never touches `functions/lib`), copies the real rules. Phase A: every `*.test.mjs` sequentially. Phase B: `trigger.e2e.mjs` against the functions emulator. `--skip-e2e` runs phase A only |
| `tests/v2-client/run-emulator-tests.mjs` | `v2-client.firebase.json` (9600–9640, `demo-v2-client`) | Two Firebase JS SDK clients in Node against the real rules: sync, restore, images, room, LWW, cleanup |
| `tests/security-fixes/run.mjs` | `security-fixes.firebase.json` (9401–9405) | MCP bridge suite and backend suite (`--mcp`, `--backend`) |
| `tests/v2-wire/run-e2e.mjs` | `v2.firebase.json` (9900–9970, project `demo-image-persistence`) | Emulators + one Vite (5190, mode `v2`) + `e2e.mjs` (`--only=create,live,...`, `--keep`) |
| `tests/editor/run-smoke.mjs` | `phase1.firebase.json` (9700–9799, `demo-phase1`) | Browser smoke: MCP bridge, share as link editor, guest edits, history dialog, import + reload |
| `tests/run-security-probes.mjs` | `security-e2e.firebase.json` | `security-local-repro`, `security-e2e`, `security-audit-repro`; each prints FIXED/REPRODUCED per finding and fails on a differing verdict (`--only=local,e2e,audit`) |
| `tests/run-projects-e2e.mjs` | `projects.firebase.json` | `projects.e2e.mjs` |
| `tests/run-slides-tests.mjs` | none | `slides.e2e.mjs` against Vite |

## 5. Emulator topology

Every config uses a `demo-*` project id; nothing touches a real project. Port blocks do not overlap except `firebase.json`/`image-persistence.firebase.json` (default ports) and the two security configs (shared 1xxxx block). Full table: [backend-functions.md §5](backend-functions.md#5-emulator-configurations).

## 6. Test catalogue

### 6.1 Unit

See §4 (`run-unit-tests.mjs`). The v2 unit suites use in-memory fakes (`tests/v2-client/fakes.ts`, `tests/v2-wire/fake-excalidraw.ts`) and the real `BoardSession`.

### 6.2 Emulator (no browser)

`tests/v2-backend/*`, `tests/v2-client/emulator-*.test.mjs`, `tests/security-fixes/backend.test.mjs`, `slide-notes-access.test.mjs`, `deleted-project-sync.test.mjs` (browser + emulator), `image-access-policy.test.mjs` (needs `functions/lib`).

### 6.3 Browser E2E

| Group | Suites |
| --- | --- |
| v2 editor | `tests/v2-wire/e2e.mjs` (20 scenarios): create, flash, live, guest20, gesture, undo-remote, offline, history, image, rename, thumb, export, present, copy, spectator, legacy, exportlegacy, notes, v1draft, projectboard |
| Behaviour contract | `board-behavior-contract.test.mjs` (B-number scenarios) |
| Collaboration | `e2e-collab-suite`, `collab-chaos-live`, `network-lifecycle`, `inactive-tab-presence-cursor`, `solo-no-collab-banner`, `solo-delete-collab-undo`, `collab-undo-resurrect`, `collab-undo-further-ops`, `undo-session-lifecycle`, `incognito-undo-beforeunload`, `repro-user-str` |
| Sharing and workspace | `sharing-flow-audit`, `presentation-access`, `projects.e2e`, `deleted-project-sync`, `unauthenticated-owner-hidden`, `create-board-modal-dropdown-scroll`, `board-rail-ui` |
| Images and export | `image-persistence`, `image-formats`, `export-retry`, `metadata-assets` |
| Slides and fonts | `slides.e2e`, `slides-shared`, `slides-production`, `fonts` |
| MCP | `mcp-live-e2e`, `mcp-slides-e2e` |
| Visual and misc. | `e2e-visual-screenshots`, `delete-all-reload-flash`, `board-auto-zoom-center`, `e2e-smoke-test-and-screenshots`, `e2e-non-anonymous-test`, `browser-collab-verify` (the last three have no assertions) |
| Local history | `board-history-local.test.mjs` |

The ported suites read v2 observables (`window.__boardCoreV2`, `rooms/{id}/sessions`, `sceneHeads`, scene-object uploads) through `tests/helpers/collab-state.mjs` instead of v1 internals.

### 6.4 Security probes

`security-e2e.mjs` (findings 1–13), `security-audit-repro.mjs`, `security-local-repro.mjs`, `security-mcp-repro.mjs`; all assert the fixed behaviour. Findings 11 and 13 were fixed in `cbee537`; the probes were updated then and have not been run since.

### 6.5 Live and ops scripts (real Firebase projects)

| File | What it does |
| --- | --- |
| `image-formats.test.mjs --live=development` | Writes test boards and images to `open-excalidraw-dev-2` |
| `image-persistence.test.mjs --live=development\|production` | Production needs `ALLOW_PRODUCTION_WRITES=I_UNDERSTAND` |
| `image-deployment-status.py`, `image-live-board-audit.py`, `image-rules-status.mjs` | Read-only audits of dev and prod |
| `image-token-migration.py --apply` | Changes Storage token metadata on dev or prod (v1 asset paths) |

### 6.6 `apps/whiteboard/tests` fixtures

`regression-fixture.ts` (regression suites), `history-fixture.ts`, `image-cloud-fixture.ts`, `image-formats-fixture.ts`, `deleted-project-sync-fixture.ts`, `emulator-document-fixture.ts`, `frame-reload-fixture.ts`, `fonts-fixture.ts`, `projects-bootstrap.ts`, `security-bootstrap.ts`. The v1 fixtures (`chunked-scene-fixture.ts`, `dev-history-fixture.ts`, `history-sync-status-fixture.tsx`) were deleted.

## 7. Lint, format, typecheck

- **ESLint** flat config (`eslint.config.js`): recommended JS and TypeScript rules, then `eslint-config-prettier`.
- **Prettier** (`.prettierrc`): no semicolons, single quotes, width 120.
- **TypeScript**: `strict` everywhere. `pnpm check:tests` type-checks `tests/**/*.ts` and `apps/whiteboard/tests/**/*.ts` through `tsconfig.tests.json`; CI runs it as a blocking step.
- No pre-commit hooks.

## 8. CI (`.github/workflows/ci.yml`)

| Job | Steps |
| --- | --- |
| `static-and-unit` | `pnpm build` (inert `VITE_FIREBASE_*` placeholders), `pnpm check`, `pnpm check:tests`, `pnpm lint`, `pnpm test:unit` |
| `emulator-backend` | Java 21; functions build; `tests/v2-backend/run.mjs`, `tests/v2-client/run-emulator-tests.mjs`, `tests/security-fixes/run.mjs` |
| `browser-e2e` (matrix) | `v2-wire` (`tests/v2-wire/run-e2e.mjs`), `regression`, `projects`, `slides` (`test:slides && test:slides:prod`), `local-and-images` (`E2E_TEST_STAGES=history-local,images-local-persistence,images-local-formats,images-production-bundle-formats,images-cloud`), `security-probes` |

Every job uploads `.system_generated/**` on failure. The workflow runs on push, pull request and manual dispatch. It has not run on GitHub yet (the branch is local).

## 9. Workspace, agent and git tooling

- **`pnpm-workspace.yaml`**: packages `apps/*`, `functions`, `packages/*`; `patchedDependencies` for `@excalidraw/excalidraw@0.18.1`.
- **`.worktreeinclude`**: copies the four git-ignored Firebase env files (dev and prod, web and functions) into new worktrees.
- **`scripts/`**: `generate-code-index.mjs`, `measure/` (metrics harness), `proof/` (old-vs-new proof tooling), and the operator scripts in `v2/`: `migrate-all.mjs`, `purge-deleted.mjs` (dry run by default; independent of `V2_PURGE_ENABLED`), `backfill-project-claims.mjs`, `backfill-storage-access.mjs`, `revoke-all-download-tokens.mjs`. The `scene-maintenance-*` scripts were deleted.

## 10. Observed risks

| # | Risk | Status |
| --- | --- | --- |
| R1 | Not runnable on Windows | Fixed in Phase 0d (`f810f5d`) |
| R2 | No CI | Workflow exists; first GitHub run pending |
| R4 | A test can write to production | Guarded by `ALLOW_PRODUCTION_WRITES` |
| R5 | `image-token-migration.py --apply` changes live metadata from `tests/` | Open |
| R7 | Production env files copied into every worktree | Open |
| R8 | `run-projects-e2e` writes `functions/.env.demo-projects` into the source tree | Open |
| R9 | Fixed sleeps in older suites; occasional flakes (`network-lifecycle`, `collab-chaos-live` before `ca0c937`) | Open |
| R10 | Assertion-free scripts in the regression list count as passes | Open |
| R12 | Stale security probes | Fixed: probes assert FIXED and are wired (`test:security-probes`) |
| R14 | `fonts.test.mjs` is not in any script, runner or CI job | Open |
| R16 | Port collisions between `firebase.json` and `image-persistence.firebase.json` | Open |
| R18 | `--legacy-functions` depended on an old commit | Removed with the mode |
| R19 | Untyped test code | Fixed: `check:tests` covers `tests/**/*.ts` and `apps/whiteboard/tests/**/*.ts` |
