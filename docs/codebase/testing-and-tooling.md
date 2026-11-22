# Testing and tooling

How OpenExcalidraw is built, linted, type-checked and tested, and what works on Windows today. All paths are relative to the repository root. Line references were taken on 2026-11-21 at `fcddd8b`.

**Bottom line:** All 15 pure unit test files, typecheck and lint pass on this Windows machine. None of the browser or emulator suites can run on Windows without changes: the runners call `pnpm` and `firebase` without a shell, and they create directory symlinks. Most browser tests also `import()` a raw Windows path for Vite, or hard-code the macOS Chrome path. There is no CI. The only quality gate is a developer running `pnpm test` on a Mac.

## 1. Purpose and layout

| Location | Contents |
| --- | --- |
| `tests/*.test.ts` | Pure Node unit tests, run through `tsx`. They import production modules from `apps/whiteboard/src`, `functions/src` and `packages/storage/src`. |
| `tests/*.test.mjs`, `tests/*.mjs` | Node `--test` suites, emulator integration tests, Puppeteer browser E2E suites, live-project probes and security reproductions. |
| `tests/run-*.mjs` | The four orchestrators: `run-all-tests`, `run-regression-tests`, `run-projects-e2e` and `run-slides-tests`. |
| `tests/helpers/` | `browser-navigation.mjs` (accepts the `beforeunload` dialog on a deliberate reload). `build-history-slideshow.mjs` turns divergence-test screenshots into a self-contained HTML evidence deck. `dev-firebase-inspector.mjs` is a read-only REST reader for the dev project, authenticated with `gcloud`. |
| `tests/fixtures/` | Nine `pattern.*` images (png, jpg, svg, gif, webp, bmp, ico, avif, jfif) and `scene-maintenance-classified-fixtures.mjs`, the planner's classified corpus. |
| `tests/*.py` | Read-only or opt-in audit scripts for live image storage. |
| `apps/whiteboard/tests/` | 14 browser-side fixtures and alternative entry points. Test pages load them through Vite as `/tests/<name>.ts`. They are not in any `tsconfig` `include`, so `pnpm check` does not type-check them. |

Generated output goes to `.system_generated/`, which is git-ignored (`.gitignore:41`): logs, `results.json` and screenshots.

## 2. Running locally on this Windows machine

Toolchain observed on this machine: Node 22.17.0, pnpm 10.18.0 (`package.json:6` pins `pnpm@10.18.0`), OpenJDK 17, and Chrome at `C:\Program Files\Google\Chrome\Application\chrome.exe`. The **Firebase CLI is not on PATH** and `firebase-tools` is not a workspace dependency. **`python3` is only the Microsoft Store alias.** `functions/lib` is already built; `packages/mcp/dist` and `apps/whiteboard/dist` are not.

### Install, build, develop

```powershell
pnpm install                 # applies patches/@excalidraw__excalidraw@0.18.1.patch (pnpm-workspace.yaml:6-7)
pnpm build                   # pnpm -r build: whiteboard tsc -b && vite build; mcp/storage/functions tsc
pnpm dev                     # Vite on http://127.0.0.1:5173 (apps/whiteboard/package.json:7)
pnpm --filter @agentic-whiteboard/mcp build   # then point an MCP client at packages/mcp/dist/index.js
```

- `.claude/launch.json` (untracked) defines a `whiteboard` preview: `pnpm dev:whiteboard -- --port 5173 --strictPort`.
- `apps/whiteboard/.env.development` is git-ignored (`.gitignore:11`) and is copied into new worktrees by `.worktreeinclude:2`. When it is present, `pnpm dev` talks to the real development project `open-excalidraw-dev-2`, not to emulators.
- The README's MCP config example uses a stale macOS path that still has the old repo name (`README.md:45`).

### Verified on Windows (2026-11-21)

| Command | Result |
| --- | --- |
| `pnpm check` | Exit 0 (about 20 s) |
| `pnpm lint` | 0 errors, **20 warnings**. The 2026-10-04 report recorded 4 (`docs/features/full-regression-report-2026-10-04.md:3`). |
| `node packages/mcp/node_modules/tsx/dist/cli.mjs tests/<name>.test.ts` for all 12 `tests/*.test.ts` files | All exit 0 |
| `node tests/image-access-policy.test.mjs` | Exit 0 (needs `functions/lib`) |
| `node --test tests/scene-maintenance-planner.test.mjs tests/scene-generation-transition.test.mjs` | 19/19 pass (needs `functions/lib`) |
| `CHROME_PATH=... node tests/board-history-local.test.mjs` | **Fails**: `ERR_UNSUPPORTED_ESM_URL_SCHEME`, because `import()` received `d:\...` (`tests/board-history-local.test.mjs:8`) |

A PowerShell sequence that runs everything that currently works on Windows:

```powershell
$tsx = 'packages/mcp/node_modules/tsx/dist/cli.mjs'
Get-ChildItem tests/*.test.ts | ForEach-Object { node $tsx $_.FullName }
pnpm --filter @agentic-whiteboard/functions build
node tests/image-access-policy.test.mjs
node --test tests/scene-maintenance-planner.test.mjs tests/scene-generation-transition.test.mjs
pnpm check; pnpm lint
```

### What breaks on Windows, and where

The README says the "older browser scripts currently expect Chrome's macOS installation path" (`README.md:32`). The real blockers go further than that.

| # | Problem | Where | Effect on Windows | Fix direction |
| --- | --- | --- | --- | --- |
| W1 | `spawn('pnpm'|'firebase', …)` without `shell: true`. These are `.cmd` shims on Windows. | `tests/run-all-tests.mjs:21,63-65,79,117`; `tests/run-regression-tests.mjs:65,73-74,105`; `tests/run-projects-e2e.mjs:17,33-34` | `ENOENT` (or `EINVAL` on Node ≥ 20.12), so every orchestrated stage fails. | Use `shell: process.platform === 'win32'` or resolve `pnpm.cmd`. |
| W2 | `symlink(…, 'dir')` for `functions/node_modules` | `tests/run-all-tests.mjs:91`; `tests/run-regression-tests.mjs:87` | `EPERM` unless Developer Mode is on or the shell is elevated | Use the `'junction'` type on win32. |
| W3 | `await import(require.resolve('vite'))` passes an absolute `D:\…` path | `tests/run-regression-tests.mjs:152`, `tests/run-slides-tests.mjs:5`, `tests/projects.e2e.mjs:57`, `tests/board-history-local.test.mjs:8`, `tests/deleted-project-sync.test.mjs:8`, `tests/fonts.test.mjs:7`, `tests/image-formats.test.mjs:8`, `tests/image-persistence.test.mjs:15`, `tests/metadata-assets.test.mjs:10`, `tests/slides-production.test.mjs:7`, `tests/security-dev-server.mjs:16`, `tests/sidebar-customization-probe.mjs:8` | `ERR_UNSUPPORTED_ESM_URL_SCHEME` (verified) | Wrap the path in `pathToFileURL(...).href`, as `tests/image-rules-status.mjs:10` already does. |
| W4 | Chrome path hard-coded to `/Applications/Google Chrome.app/...` with **no** `CHROME_PATH` override (29 files) | `board-auto-zoom-center.test.mjs:5`, `board-behavior-contract.test.mjs:14`, `browser-collab-verify.mjs:9`, `collab-chaos-live.test.mjs:6`, `collab-undo-further-ops.test.mjs:6`, `collab-undo-resurrect.test.mjs:6`, `create-board-modal-dropdown-scroll.test.mjs:5`, `delete-all-reload-flash.test.mjs:4`, `e2e-collab-suite.mjs:5`, `e2e-non-anonymous-test.mjs:5`, `e2e-smoke-test-and-screenshots.mjs:5`, `e2e-visual-screenshots.mjs:8`, `export-retry.test.mjs:12`, `fonts.test.mjs:36`, `inactive-tab-presence-cursor.test.mjs:5`, `incognito-undo-beforeunload.test.mjs:6`, `mcp-live-e2e.test.mjs:7`, `mcp-slides-e2e.test.mjs:18`, `network-lifecycle.test.mjs:4`, `repro-user-str.mjs:4`, `security-local-repro.mjs:6`, `sharing-flow-audit.test.mjs:8`, `sidebar-customization-probe.mjs:83`, `slides-production.test.mjs:13`, `slides-shared.test.mjs:7`, `slides.e2e.mjs:9`, `solo-delete-collab-undo.test.mjs:4`, `solo-no-collab-banner.test.mjs:4`, `unauthenticated-owner-hidden.test.mjs:4` (all under `tests/`) | Browser launch fails | Read `process.env.CHROME_PATH` first, as the 25 files below do. |
| W5 | `process.env.CHROME_PATH \|\| '/Applications/…'` (25 files: every `board-history-*` UI test, `board-rail-ui`, `chunked-scenes`, `deleted-project-sync`, `five-chunk-scene`, `image-formats`, `image-persistence`, `metadata-assets`, `projects.e2e`, `scene-generation-reset-e2e`, `scene-read-security`, `security-e2e`, `tombstone-compaction-e2e`, `undo-session-lifecycle`) | e.g. `tests/projects.e2e.mjs:75` | Works once `CHROME_PATH` is set | Set `$env:CHROME_PATH = 'C:\Program Files\Google\Chrome\Application\chrome.exe'`. |
| W6 | Undo and select-all sent as `keyboard.down('Meta')` (15 files) | e.g. `tests/collab-undo-resurrect.test.mjs:195`, `tests/undo-session-lifecycle.test.mjs:71` | Excalidraw maps Ctrl/Cmd by platform, so Meta+Z does nothing on Windows Chrome and the undo assertions fail. | Pick `Control` on win32. |
| W7 | Regression timeout kills the process group with `process.kill(-child.pid)` | `tests/run-regression-tests.mjs:185,194` | Negative PIDs are unsupported on Windows. The error is swallowed, so a hung suite is never killed. | Use `taskkill /T /F /PID`. |
| W8 | `package.json` scripts use POSIX quoting and inline env vars. pnpm runs scripts through `cmd.exe` on Windows (no `.npmrc` `script-shell`). | Single-quoted `emulators:exec` commands: `package.json:38,41,44,50,53,54,62,66`. `VAR=… node`: `package.json:55,57,68` | Broken arguments, or `'E2E_REGRESSION_FILES' is not recognized` | Use double quotes or `cross-env`, or set `script-shell` to Git Bash. |
| W9 | `python3` | `package.json:39`; `tests/image-deployment-status.py:68` | Store alias only | Use `py -3`. |
| W10 | `which firebase` | `tests/image-rules-status.mjs:7` | No `which` in cmd or PowerShell | Use `where`. |
| W11 | `/tmp/...` failure screenshot | `tests/fonts.test.mjs:474` | Writes to `D:\tmp` or fails | Use `os.tmpdir()`. |
| W12 | `run-all-tests` reads `apps/whiteboard/.env.development` unconditionally | `tests/run-all-tests.mjs:56` | A fresh clone without the git-ignored file crashes before stage 1 (all platforms). | Make the read optional. |

## 3. Every pnpm script

"Emulators" names the Firebase project and config each script needs. "Chrome" means Puppeteer launches Chrome. "R" means the script goes through `tests/run-regression-tests.mjs` (demo-regression emulators plus Vite on port 15190).

### Root `package.json`

| Script | What it runs | Emulators? | Chrome? | Area |
| --- | --- | --- | --- | --- |
| `dev` | `pnpm dev:whiteboard` | no | no | app |
| `dev:all` | whiteboard `vite` and mcp `tsx watch` in parallel | no | no | app/MCP |
| `dev:whiteboard` | `vite --host 127.0.0.1` | no | no | app |
| `dev:mcp` | `tsx watch src/index.ts` | no | no | MCP |
| `build` | `pnpm -r build` | no | no | all |
| `check` | `pnpm -r check` (`tsc --noEmit` / `tsc -b`) | no | no | all |
| `lint` / `lint:fix` | `eslint .` | no | no | all |
| `format` / `format:check` | `prettier --write/--check .` | no | no | all |
| `test` | `tests/run-all-tests.mjs` (see §4) | yes (3 projects) | yes | all |
| `test:collab` | `pnpm dlx tsx tests/collab-edge-cases.test.ts` (downloads tsx) | no | no | collaboration |
| `test:mcp` | `pnpm dlx tsx tests/mcp-tools-suite.test.ts` | no | no | MCP |
| `test:scenes` | local tsx: `scene-codec`, `import-scene`, `storage-scene-merge`, `scene-deletion-ledger` | no | no | scenes |
| `test:history:model` | tsx `board-history-model.test.ts` | no | no | history |
| `test:history:local` | `board-history-local.test.mjs` (Vite on port 0) | no | yes | history |
| `test:scene-maintenance:planner` | functions build, then `node --test scene-maintenance-planner` | no | no | maintenance |
| `test:scene-maintenance:dry-run` | functions build, then Firestore-only emulator, `regression.firebase.json` | demo-regression | no | maintenance |
| `test:scene-maintenance:gc` | same emulator: `gc`, `reachability-oracle`, `chaos` | demo-regression | no | maintenance |
| `test:scenes:backend` | functions build, `node --test scene-generation-transition`, then auth/firestore/database emulators: `scene-backend`, `scene-rtdb-cleanup`, `scene-rtdb-maintenance-fence` | demo-regression | no | scenes |
| `test:history:backend` | functions build, then firestore/database/storage emulators via `board-history.firebase.json` | demo-regression | no | history |
| `test:slides` | `pnpm dlx tsx slides-model.test.ts` then `run-slides-tests.mjs` (Vite on 5189, mode `e2e`) | no | yes | slides |
| `test:slides:prod` | `vite build --mode e2e` then `slides-production.test.mjs` (preview on 5198) | no | yes | slides |
| `test:slides:notes` | functions build, then emulators via `image-persistence.firebase.json`: `slide-notes-access` | demo-image-persistence | no | slides/notes |
| `test:images` | `image-persistence.test.mjs`, local mode (Vite on 15179) | no | yes | images |
| `test:images:cloud` | functions build, then emulators: `image-persistence --cloud` | demo-image-persistence | yes | images |
| `test:images:formats` | `image-formats.test.mjs`, local (15181) | no | yes | images |
| `test:images:formats:cloud` | emulators: `image-formats --cloud` | demo-image-persistence | yes | images |
| `test:images:formats:dev` | `image-formats --live=development` | **live dev project** | yes | images |
| `test:images:formats:prod-bundle` | `image-formats --production-bundle` (local, production Excalidraw build) | no | yes | images |
| `check:images:deployment` | `python3 tests/image-deployment-status.py` | **live dev and prod** (read-only, `gcloud`) | no | images/ops |
| `test:sync:deleted-project` | emulators: `deleted-project-sync` | demo-image-persistence | yes | sync |
| `test:e2e:projects` | `run-projects-e2e.mjs` → `projects.e2e.mjs` | demo-projects | yes | projects/sharing |
| `test:e2e:metadata` | whiteboard build, then `metadata-assets.test.mjs` (`vite preview`) | no | yes | app shell |
| `test:e2e:regression` | R, all 42 default suites | demo-regression | yes | all browser |
| `test:e2e:history` | R `--history`: the 10 `board-history-*` suites except legacy | demo-regression | yes | history |
| `test:e2e:history:legacy` | R `--legacy-functions`: `board-history-legacy-ui` against `functions/lib` and rules from `4cd058e` | demo-regression | yes | history |
| `test:e2e:history:divergence` (`:lost-reply`) | R `board-history-divergence-ui` (20-minute timeout) | demo-regression | yes | history |
| `test:e2e:board-info` | R `board-rail-ui` | demo-regression | yes | board UI |
| `test:e2e:scenes` | R with `E2E_REGRESSION_FILES` = chunked-scenes, scene-read-security, undo-session-lifecycle | demo-regression | yes | scenes |
| `test:e2e:undo-session` / `:tombstone-compaction` / `:scene-generation-reset` / `:scenes:five-chunks` | R, single suite | demo-regression | yes | scenes |
| `test:e2e:collab` / `:chaos` / `:visual` | R `e2e-collab-suite` / `collab-chaos-live` / `e2e-visual-screenshots` | demo-regression | yes | collaboration |
| `test:network` / `test:repro` / `test:inactive` / `test:zoom` / `test:solo` / `test:undo` / `test:collab:undo` / `test:flash` / `test:owner` / `test:solo:undo` / `test:collab:ops` / `test:dropdown` / `test:mcp:e2e` | R, one older regression suite each (see §6) | demo-regression | yes | collaboration/UI/MCP |

### Package scripts

| Package | Scripts |
| --- | --- |
| `apps/whiteboard` | `dev` (`vite --host 127.0.0.1`), `build` (`tsc -b && vite build`), `preview`, `check` (`tsc -b`) |
| `packages/mcp` | `dev` (`tsx watch src/index.ts`), `start` (`node dist/index.js`), `build`, `check`; bin `agentic-whiteboard-mcp` |
| `packages/storage` | `build`, `check`; exports `./src/index.ts` directly, with no build step needed by consumers |
| `functions` | `build`, `check`, `backfill:access` (`node lib/backfill-board-access.js`, a one-off that writes access mirrors using whatever Admin credentials are active; see `docs/plans/resilient-collab-deployment-order.md`). `engines.node` is `"22"`. |

## 4. Orchestrators

### `tests/run-all-tests.mjs` (`pnpm test`)

The script runs sequential stages. Each stage logs to `.system_generated/all-tests/<stage>.log`, and results are appended to `results.json` (`:14-38`). Set `E2E_TEST_STAGES=a,b` to run a subset (`:12`). The script never stops early except when `build` fails (`:63`), and exits non-zero if any stage fails (`:132-137`).

```mermaid
flowchart TD
  A[pnpm test] --> B[build: pnpm build<br/>VITE_FIREBASE_* from .env.development :56-63]
  B -->|fail| X[exit 1]
  B --> C[typecheck: pnpm check] --> D[lint: pnpm lint]
  D --> U[unit via tsx: collab-edge-cases, collab-load-simulation,<br/>scene-signature, remote-scene-autosave, slides-model,<br/>scene-codec, history-model; node: history-local*;<br/>board-loading]
  U --> S1[slides-browser: run-slides-tests.mjs<br/>Vite :5189 → slides.e2e.mjs*]
  S1 --> S2[slides-production: pnpm test:slides:prod*]
  S2 --> M[mcp-tools + image-access-policy]
  M --> RT[mkdtemp runtime/functions:<br/>copy functions/lib, symlink node_modules,<br/>.env.demo-* with us-central1 + AppCheck off :85-97]
  RT --> P[projects-e2e: run-projects-e2e.mjs<br/>firebase emulators:exec demo-projects<br/>→ projects.e2e.mjs* Vite :15186]
  P --> IL[images-local-persistence*, images-local-formats*,<br/>images-production-bundle-formats*]
  IL --> IC[images-cloud: firebase emulators:exec demo-image-persistence<br/>→ node run-all-tests.mjs --image-cloud]
  IC --> IC2[re-entry :40-47: image-persistence --cloud*,<br/>image-formats --cloud*, presentation-access,<br/>slide-notes-access, deleted-project-sync*]
  IC2 --> RR[older-browser-regression:<br/>run-regression-tests.mjs]
  RR --> RR1[build functions + mcp; runtime copy;<br/>firebase emulators:exec demo-regression<br/>→ re-run self --inside-emulators]
  RR1 --> RR2[install RTDB rules via REST; Vite :15190;<br/>42 suites sequentially, 300 s timeout each*]
  RR2 --> Z[summary: N/M stages passed]
```

`*` marks stages that need Chrome. Not run by `pnpm test`: `scene-backend`, `scene-rtdb-*`, `scene-generation-transition`, all `scene-maintenance-*`, `board-history-backend`, `board-history-legacy-ui`, `metadata-assets`, `fonts`, `import-scene`, `storage-scene-merge`, `scene-deletion-ledger`, every security probe and every live script.

### `tests/run-regression-tests.mjs`

- **Selection** (`:54-62`): `--test=<file>`, `E2E_REGRESSION_FILES` (a JSON array), `--history`, or the default of all 43 entries minus `board-history-legacy-ui`. Unknown names throw, except `sharing-flow-audit` and `scene-backend`.
- **Outer phase** (`:69-122`):
  - builds functions and mcp, then copies `functions/lib` into a temp runtime, or extracts it from git ref `4cd058e…` with `--legacy-functions` (`:56,77-85`);
  - writes `.env.demo-regression`. Compaction is on only for the tombstone suite (`:88-91`);
  - rewrites rule paths to absolute and runs `firebase emulators:exec … 'node tests/run-regression-tests.mjs --inside-emulators'`.
- **Inner phase** (`:123-220`):
  - guards on `GCLOUD_PROJECT=demo-regression`;
  - sets emulator `VITE_*` variables (`:126-143`) and PUTs `database.rules.json` into the RTDB emulator (`:144-150`);
  - starts Vite on 127.0.0.1:15190 with HMR off. For `chunked-scenes` only, the entry is swapped to `tests/chunked-scenes-bootstrap.ts` (`:155-171`);
  - spawns each suite detached with `E2E_BASE_URL` and `E2E_ARTIFACT_DIR`. The timeout is 300 s, or 1,200 s for divergence (`:191-198`). Results go to `.system_generated/regression/results.json`.

### `tests/run-projects-e2e.mjs`

- Temporarily writes `functions/.env.demo-projects` **into the repo**, restoring or deleting it in `finally` (`:7,9-14,28-31,46-50`).
- Builds functions, then runs `firebase emulators:exec … --project demo-projects 'node tests/projects.e2e.mjs'`. `--config=` lets `run-all-tests` pass its isolated copy.

### `tests/run-slides-tests.mjs`

Starts Vite in `e2e` mode on 127.0.0.1:5189 and runs `tests/slides.e2e.mjs`. No Firebase is involved.

## 5. Emulator topology

| Config | Project ID used | Auth | Firestore (ws) | RTDB | Storage | Functions | Hub / logging | Eventarc / tasks | Used by |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `firebase.json` | `.firebaserc` default = **`open-excalidraw-dev-2`** | 9099 | 8080 | 9000 | 9199 | — (not emulated) | default; UI on 4000 | — | Manual `firebase emulators:start` and deploys. Not used by tests. |
| `regression.firebase.json` | demo-regression | 49099 | 48080 (49500) | 49000 | 49199 | 45001 | 44400 / 44500 | 49299 / 49499 | `run-regression-tests`, `test:scenes:backend`, `test:scene-maintenance:*` |
| `board-history.firebase.json` | demo-regression | — | 48181 (49601) | 49091 | 49391 | — (handlers imported in-process) | 44491 / 44591 | — | `test:history:backend` |
| `projects.firebase.json` | demo-projects | 29099 | 28080 (29500 under `run-all`) | 29000 | 29199 | 25001 | 24400 / 24500 | 29299 / 29499 | `run-projects-e2e` |
| `image-persistence.firebase.json` | demo-image-persistence | 9099 | 8080 (19500 under `run-all`) | 9000 | 9199 | 5001 | default 4400/4500 | — | `test:images:cloud`, `test:images:formats:cloud`, `test:sync:deleted-project`, `test:slides:notes`, and the `run-all` `images-cloud` stage |
| `security-audit.firebase.json` | demo-whiteboard-security | 19099 | 18080 | 19000 | 19199 | — | 14400 / 14500 | — | Manual: `security-audit-repro.mjs` (`docs/security-audit-2026-10-02.md:164`) |
| `security-e2e.firebase.json` | demo-whiteboard-security | 19099 | 18080 | 19000 | 19199 | 15001 | 14400 / 14500 | — | Manual: `security-e2e.mjs` and `security-dev-server.mjs` (Vite on 15174) |

- Every test config uses a `demo-*` project ID, so the Firebase CLI refuses to reach real services. Several tests also refuse to start unless `GCLOUD_PROJECT` and an `*_EMULATOR_HOST` variable match (e.g. `tests/scene-backend.test.mjs:5-6`).
- `image-persistence.firebase.json` reuses the default ports from `firebase.json`, so it collides with a developer's running `firebase emulators:start`.
- Vite ports used by tests: 15190 (regression), 15186 (projects; also `image-formats --cloud --production-bundle`), 15179 (images), 15181–15187 (formats), 15188 (deleted-project), 5189 (slides), 5198 (slides prod), 5199 (fonts), 5190 (sidebar probe), 15173/15174 (security), 0 (history-local, metadata).

## 6. Test catalogue

Type: **unit** = pure Node, no network. **emulator** = Firebase emulators, no browser. **browser-e2e** = Puppeteer and Chrome (emulators where the runner says so). **live** = touches the real dev or prod project. **probe** = exploratory or security reproduction, not a pass/fail product test. Runner codes: **A** = direct `run-all-tests` stage, **R** = `run-regression-tests` list, **S** = own `pnpm` script only, **O** = not wired to any script.

### Unit

| File | Runner | Area | What it asserts |
| --- | --- | --- | --- |
| `collab-edge-cases.test.ts` | A, S | collaboration | 18 cases: deterministic anonymous profiles, delta patch apply/merge, the >256 KB payload rejection, presence cleanup, the 10-editor spectator cap, RTDB delta compaction, and LWW ordering. Cases 2–3 assert locally re-implemented undo and reconcile functions, not production code (`:60-130`). |
| `collab-load-simulation.test.ts` | A | collaboration | An in-memory 10-client bus at 30 Hz presence and element deltas. It checks that the stores stay consistent. It is a throughput smoke test only. |
| `scene-signature.test.ts` | A | scenes | The scene signature changes with `versionNonce` and ignores the `updated` metadata. |
| `remote-scene-autosave.test.ts` | A | scenes/autosave | Transpiles production callbacks with TypeScript and checks that remote renders never count as local edits or new history, and that the pending debounce survives. |
| `slides-model.test.ts` | A, S | slides | Rational order keys, commands, replication, compaction, subscriptions, and preview-cache limits and isolation |
| `scene-codec.test.ts` | A, S | chunked scenes | `packScene`/`assembleScene` round trip, pagination, manifest digest, canonical stringify, and seeded random scenes |
| `board-history-model.test.ts` | A, S | history | `mergeHistoryPages` dedupe and order; `groupHistory` labels |
| `board-loading.test.ts` | A | workspace | `resolveBoardSharing` maps Firestore timeouts and errors to `unavailable` instead of denying |
| `mcp-tools-suite.test.ts` | A, S | MCP | Architecture templates, horizontal/vertical/grid auto-layout, group/ungroup, and element search (pure functions from `mcp-operations`). Imports `ws` without using it. |
| `import-scene.test.ts` | S | scenes | Replacing a 2,000-element scene and the deletion ledger beats stale LWW versions |
| `storage-scene-merge.test.ts` | S | storage | `mergeBoardScenes` honours compacted deletion-ledger entries over stale local copies |
| `scene-deletion-ledger.test.ts` | S | functions | `observeSceneTombstones` and `compactFencedTombstones` timing and fencing |
| `image-access-policy.test.mjs` | A | images/policy | `canAccessAsset`/`isAssetParentActive` across owner, invitee, public link and deleted parents (from `functions/lib`) |
| `scene-maintenance-planner.test.mjs` | S | maintenance | The planner deletes only old, upload-owned, unreferenced chunks; fails closed on an unverified census; protects active uploads and pins; runs every classified fixture |
| `scene-generation-transition.test.mjs` | S | maintenance | The generation-reset state machine: token-fenced, monotonic and idempotent; never rolls Firestore back |

### Emulator (no browser)

| File | Runner | Area | What it asserts |
| --- | --- | --- | --- |
| `scene-backend.test.mjs` | S (`test:scenes:backend`) | chunked scenes | Callable commit and read integrity: permission-denied for unshared users, failed-precondition on stale heads, reader pins on named roots, idempotent fencing retries |
| `scene-rtdb-cleanup.test.mjs` | S | RTDB | Cold transaction caches; exact captured-record cleanup |
| `scene-rtdb-maintenance-fence.test.mjs` | S | RTDB rules | A closed maintenance gate admits no new sessions or scene writes; monotonic admission epochs |
| `scene-maintenance-dry-run.test.mjs` | S | maintenance | The dry-run CLI (`scripts/scene-maintenance-dry-run.mjs`) persists a valid report and authorizes no deletion |
| `scene-maintenance-gc.test.mjs` | S | maintenance | The fenced collector removes only quarantined orphans, preserves orphans that became reachable again, and advances the fence before reopening |
| `scene-maintenance-reachability-oracle.test.mjs` | S | maintenance | An independent reachability oracle proves the collector reclaims only eligible orphans |
| `scene-maintenance-chaos.test.mjs` | S | maintenance | Closed admission rejects uploads and pins; quarantine survives a worker crash; receipts stay idempotent |
| `board-history-backend.test.mjs` | S | history | About 25 durable-state scenarios: baseline/migration, notes, restore branching, worker death before or after publication, image retention, and pagination past 500 saves (`docs/decisions/007-board-version-history-and-restore.md:807`) |
| `presentation-access.test.mjs` | A (image-cloud) | sharing/slides | Presentation permissions, notes, project inheritance, revision conflicts and deletion, via callables and Auth REST |
| `slide-notes-access.test.mjs` | A (image-cloud), S | slides/notes | Speaker notes are editor-only; revisions, idempotency, conflicts, length limits, revocation, inheritance and deletion |

### Browser E2E

| File | Runner | Area | What it asserts |
| --- | --- | --- | --- |
| `board-history-local.test.mjs` | A, S | history | Real IndexedDB history store: atomic rollback, concurrent writers, lineage, fences, ACKs, GC (no Firebase) |
| `slides.e2e.mjs` | A (via `run-slides`) | slides | Native Slide/Frame drawing, the Library/Slides exclusivity, preview cache and warm-up, one-step undo, duplication, numbering, presenter |
| `slides-production.test.mjs` | A, S | slides | Production bundle: Slide toolbar, thumbnails, private local notes, windowed Presenter, Escape, reload, missing-chunk recovery |
| `projects.e2e.mjs` | A (via `run-projects`) | projects/sharing | About 35 scenarios: create through the UI, sharing/invite request audits, inheritance, restricted/custom access, archive, Presentation role, ZIP download, soft delete, account switch. Asserts that no live Google hosts are contacted (`:118`). |
| `image-persistence.test.mjs` | A (local and `--cloud`), S | images | Drag persistence with zero re-uploads; private/shared round trips; Firestore holds no bytes; tombstones and soft delete deny reads; restore reuses bytes |
| `image-formats.test.mjs` | A (local, prod bundle, `--cloud`), S | images | All nine formats: upload, render (canvas pixels), reload, move, stored MIME type |
| `deleted-project-sync.test.mjs` | A (image-cloud), S | sync | A deleted parent blocks sync without dropping the tombstone; pending bytes survive reload; restore resumes |
| `metadata-assets.test.mjs` | S | app shell | Built bundle: icons and share-metadata assets return HTTP 200 with the right type and size on home and nested routes |
| `board-history-ui.test.mjs` | R | history | Local restore, complete preview, current version disabled, lineage, reload and undo through the real UI |
| `board-history-cloud-ui.test.mjs` | R | history | Cloud note, rename, preview and restore; guest editor progress; a viewer stays read-only and skips protected notes |
| `board-history-timeline-ui.test.mjs` | R | history | The complete eligible timeline matches an oracle; pagination, previews and restore lineage |
| `board-history-sync-status-ui.test.mjs` | R | history/status | The real `SyncStatusDropdown` component against the native outbox (fixture entry) |
| `board-history-outbox-ui.test.mjs` | R | history | Three offline saves, rename CAS conflict, a lost HTTP receipt deduplicated after reload, failed-request recovery |
| `board-history-rollout-ui.test.mjs` | R | history | Legacy captures hydrate before lineage binding; each publishes exactly once |
| `board-history-chaos-ui.test.mjs` | R | history | Injected network faults (CDP Fetch) checked against UI and canonical oracles |
| `board-history-rules.test.mjs` | R | rules | Untrusted authenticated wire requests against real rules: staging isolation, maintenance epochs, restore fences |
| `board-history-image-ui.test.mjs` | R | history/images | Historical image lease after removal, read-only asset preview, restore and cold-reload decoding |
| `board-history-legacy-ui.test.mjs` | R (`--legacy-functions`) | history | The current client against the pinned old functions and rules: sync works and the incomplete protocol fails closed |
| `board-history-divergence-ui.test.mjs` | R (or **live** with `E2E_FIREBASE_TARGET=development`) | history/collaboration | Three sessions diverge offline across 5+ chunks, then converge; checked against independent chunk, RTDB, canvas and history oracles |
| `board-rail-ui.test.mjs` | R | board UI | Owner and viewer rail controls, keyboard popovers, legacy history availability |
| `chunked-scenes.test.mjs` | R | chunked scenes | ADR 006 browser integration with traced subscriptions and an independent durable oracle (largest suite, 1,151 lines) |
| `five-chunk-scene.test.mjs` | R | chunked scenes | Exact five-chunk save, edit and cold render with an independent hash oracle |
| `scene-read-security.test.mjs` | R | security | Pinned callable scene reads; legacy direct Firestore reads denied |
| `undo-session-lifecycle.test.mjs` | R | undo | Undo works in the active tab; board switch or disconnect ends the session; reconnect refreshes before accepting edits |
| `tombstone-compaction-e2e.test.mjs` | R | maintenance | Undo restores the deleted element while the tab is open; the abandoned-room trigger compacts; replay from a stale epoch is rejected |
| `scene-generation-reset-e2e.test.mjs` | R | maintenance/history | Browser restore publishes generation 2; defers during an active collaboration session and resumes idempotently |
| `sharing-flow-audit.test.mjs` | R (explicitly allowed) | sharing | Request-count audit of share, Copy and Presentation flows; viewer UI contrast |
| `export-retry.test.mjs` | R | export/images | Export retry keeps restored local image bytes and rechecks access |
| `slides-shared.test.mjs` | R | slides | Shared viewer slide updates, remote reorder without camera movement, cloud notes, live read-only notes and controls |
| `board-behavior-contract.test.mjs` | R | contract | The five user-confirmed behaviours from 2026-10-04 (`docs/features/board-behavior-contract-2026-10-04.md`) |
| `e2e-collab-suite.mjs` | R | collaboration | Host plus incognito guest: avatars, live edits, presence (host identity is hard-coded) |
| `collab-chaos-live.test.mjs` | R | collaboration | Concurrent creates converge, same-element LWW, three rapid reloads, partition recovery (reads the RTDB emulator over REST) |
| `network-lifecycle.test.mjs` | R | collaboration | A solo board registers in the lobby without a scene subscription; WebSocket and HTTP traffic per step |
| `repro-user-str.mjs` | R | collaboration | Local owner board, then share as editor, then an incognito guest collaborates |
| `inactive-tab-presence-cursor.test.mjs` | R | presence | Auto-upgrade to live collaboration; inactive tab hides the ghost cursor |
| `board-auto-zoom-center.test.mjs` | R | editor | Large diagrams load with zoom < 1 and centred with padding; small diagrams are not over-zoomed |
| `solo-no-collab-banner.test.mjs` | R | collaboration UI | A solo user never sees "Connecting to live collaboration", including after reload |
| `incognito-undo-beforeunload.test.mjs` | R | undo | Guest Cmd+Z does not trigger a `beforeunload` dialog |
| `collab-undo-resurrect.test.mjs` | R | undo | Delete then undo in collaboration restores the element on both peers |
| `delete-all-reload-flash.test.mjs` | R | persistence | Deleting everything then reloading shows no flash of old content; IndexedDB is empty |
| `unauthenticated-owner-hidden.test.mjs` | R | sharing UI | A signed-out guest sees no "Owner" label and no raw UID |
| `solo-delete-collab-undo.test.mjs` | R | undo | Solo delete-all, then an incognito open, then owner undo propagates |
| `collab-undo-further-ops.test.mjs` | R | undo | No automatic undo when drawing after a collaborative undo |
| `mcp-live-e2e.test.mjs` | R | MCP | A real stdio MCP server and browser adapter: add, arrow, `get_canvas`, `find_elements`, `auto_layout`, selection |
| `mcp-slides-e2e.test.mjs` | R | MCP/slides | MCP slideshow tools: creation, scene and note conflicts, ordering, cached image replies, Present sharing, zero-mutation reads |
| `create-board-modal-dropdown-scroll.test.mjs` | R | workspace UI | The project dropdown scrolls with the mouse wheel and selection works |
| `e2e-smoke-test-and-screenshots.mjs` | R | smoke | Screenshots only. **No assertions**; fails only on an exception. |
| `e2e-non-anonymous-test.mjs` | R | smoke | Screenshots only. **No assertions.** |
| `browser-collab-verify.mjs` | R | smoke | Two-tab mount and movement. **No assertions.** |
| `e2e-visual-screenshots.mjs` | R | visual | 14 screenshots of lazy collaboration states with 3 assertions |
| `fonts.test.mjs` | **O** | fonts | Search lists 20 families, idle background loading, offline and failed-download fallbacks, export embeds fonts, production preview |
| `sidebar-customization-probe.mjs` | O, probe | research | Native sidebar API exploration (supports `docs/research/excalidraw-sidebar-customization-2026-10-08.md`) |

### Live and ops scripts (real Firebase projects)

| File | Runner | Area | What it does |
| --- | --- | --- | --- |
| `image-formats.test.mjs --live=development` | S (`test:images:formats:dev`) | images | Writes test boards and images to `open-excalidraw-dev-2` (`:9-12`) |
| `image-persistence.test.mjs --live=development\|production` | O (flag only) | images | **Accepts `production`** and loads `.env.production` (`:11-21`) |
| `board-history-divergence-ui.test.mjs` with `E2E_FIREBASE_TARGET=development` | O (env only) | history | Attaches to a pre-launched signed-in browser and checks a hard-coded personal account email (`:7-8,21,333`) |
| `helpers/dev-firebase-inspector.mjs` | helper | history | Read-only REST against `open-excalidraw-dev-2` with a `gcloud` token (`:3,14`) |
| `image-deployment-status.py` | S (`check:images:deployment`) | ops | Read-only buckets/CORS/billing/gateway audit of dev **and prod** (`:32`) |
| `image-live-board-audit.py` | O | ops | Read-only board/image audit of dev or prod |
| `image-token-migration.py` | O | ops | Revokes download tokens on dev or prod **when `--apply` is passed** (`:16,56,67`) |
| `image-rules-status.mjs` | O | ops | Reads the deployed rules of both projects through the Firebase CLI internals |

### Security probes (emulator-only, historical)

| File | Runner | Asserts |
| --- | --- | --- |
| `security-audit-repro.mjs` | O | **Vulnerable** behaviour from the 2026-10-02 audit (`:1-2`). At least finding 1 has since been fixed (`firestore.rules:58-59` splits `get` and `list`), so this would now fail. |
| `security-e2e.mjs` | O | "PASS means the vulnerability reproduced" (`:1`) |
| `security-local-repro.mjs` | O | IndexedDB account activation and logout paths (Vite on 15173 with Firebase off) |
| `security-mcp-repro.mjs` | O | MCP bridge abuse through synthetic WebSocket adapters on port 18787 |
| `security-dev-server.mjs` | O | Helper: Vite on 15174 with `tests/security-bootstrap.ts` |

### `apps/whiteboard/tests` fixtures

| File | Guard | Used by |
| --- | --- | --- |
| `regression-fixture.ts` | localhost and demo emulators only | 40+ regression suites: registered owners, anonymous guests, owned projects, sharing callable |
| `history-fixture.ts` | `VITE_USE_FIREBASE_EMULATOR` and a `demo-*` project | 11 history and collaboration suites |
| `dev-history-fixture.ts` | **only** `open-excalidraw-dev-2` on localhost | live divergence run |
| `chunked-scene-fixture.ts`, `chunked-scenes-bootstrap.ts` | emulator only | `chunked-scenes`, `scene-read-security`; bootstrap swapped in by `run-regression-tests.mjs:155-169` |
| `frame-reload-fixture.ts`, `fonts-fixture.ts` | none (re-exports Excalidraw APIs) | slides, contract, chunk, fonts suites |
| `history-sync-status-fixture.tsx` | none | renders `SyncStatusDropdown` in isolation |
| `image-cloud-fixture.ts`, `image-formats-fixture.ts` | — | image and deleted-project suites |
| `deleted-project-sync-fixture.ts`, `emulator-document-fixture.ts` | `demo-image-persistence` emulator | deleted-project sync |
| `projects-bootstrap.ts`, `security-bootstrap.ts` | test entry points | `projects.e2e`, `security-dev-server` |

## 7. Lint, format, typecheck

- **ESLint 10** flat config (`eslint.config.js`): `@eslint/js` recommended, `typescript-eslint` recommended, then `eslint-config-prettier`. It turns off `no-explicit-any` and `no-undef`, and makes `no-unused-vars` a warning with a `^_` escape (`:20-26`). It ignores `dist`, `build`, `node_modules`, `.system_generated`, `.agents` and `.claude` (`:7-14`). Tests **are** linted.
- **Prettier 3** (`.prettierrc`): no semicolons, single quotes, width 120, trailing commas, LF. `.prettierignore` skips the lockfile, build output and agent folders. `.editorconfig` sets 2-space indentation, LF and a final newline, and keeps trailing whitespace in `.md` files. Many tests (e.g. `tests/run-regression-tests.mjs:57`, single lines over 300 characters) are not Prettier-formatted. `format:check` is not part of `pnpm test`.
- **TypeScript 5.9** (root) and 5.8 (packages). `strict` in all four tsconfigs. Every `include` is `["src"]`, so **neither `tests/*.ts` nor `apps/whiteboard/tests/*` is type-checked**. They only run through `tsx` (type-stripping) or Vite.
- **No pre-commit hooks** (no husky or lint-staged).

## 8. CI

There is none: no `.github/`, no other CI config, and no deploy pipeline in the repo. Validation evidence is recorded by hand in docs: `docs/features/full-regression-report-2026-10-04.md`, the `*-results-*.json` files, and the implementation logs. Deploys are manual `firebase deploy` runs, recorded in `docs/handoffs/scene-maintenance-implementation-log.md:169-181`.

## 9. Workspace, agent and git tooling

- **`pnpm-workspace.yaml`**: packages `apps/*`, `functions` and `packages/*`. It applies `patchedDependencies` to `@excalidraw/excalidraw@0.18.1` (atomic Slide creation and frame-label hooks; see `docs/slideshow.md`).
- **`.worktreeinclude`**: copies the four git-ignored Firebase env files (dev and prod, web and functions) into new Codex-managed worktrees. Project history shows heavy use of agent worktrees (`docs/plans/board-history-implementation-log.md:5`).
- **Vendored agent skill**: `skills-lock.json` pins one skill, `vercel-react-best-practices`, from `vercel-labs/agent-skills` with a content hash. Its files (SKILL.md, AGENTS.md and 70+ rule files covering React performance) live in `.agents/skills/`. `.claude/skills/vercel-react-best-practices` is a **git symlink** (mode 120000) to `../../.agents/skills/...`. With `core.symlinks=false` on this Windows checkout it is a 48-byte text file, so Claude Code here does not see the skill. Both folders are excluded from lint and format.
- **`.gitignore`**: env files except `*.example` and `functions/.env.demo-image-persistence`, `.system_generated/`, `.worktrees/`, `scratch/`, `*.excalidraw.json`.
- **Git history**: 49 commits from 2026-09-22 (`v1`) to 2026-10-23 (`#16`). Commits #1–#16 are squash-merged PRs from `codex/*` branches. Earlier commits are direct conventional-commit messages. There are no tags or releases.

## 10. Observed risks

| # | Risk | Evidence |
| --- | --- | --- |
| R1 | **Not runnable on Windows**: shell-less spawn, dir symlinks, raw-path `import()`, macOS Chrome, Meta key, POSIX scripts | §2 rows W1–W12 |
| R2 | **No CI.** `pnpm test` is only run by hand; lint warnings rose from 4 to 20 unnoticed. | §8; lint output 2026-11-21 |
| R3 | **`pnpm test` misses most backend integrity suites**: scene backend, RTDB fence, maintenance GC/chaos/oracle, history backend, legacy history | `tests/run-all-tests.mjs:63-130` vs `package.json:51-66` |
| R4 | **A test can write to production.** `image-persistence.test.mjs --live=production` loads `.env.production` and uploads. | `tests/image-persistence.test.mjs:11-21` |
| R5 | **Live mutating ops tools live in `tests/`**: `image-token-migration.py --apply` changes production object metadata; `backfill:access` writes access mirrors | `tests/image-token-migration.py:16,56`; `functions/package.json` |
| R6 | **Personal data in tests**: a real account email gates the live divergence run; the real owner name is the fixture host identity | `tests/board-history-divergence-ui.test.mjs:333`; `tests/e2e-collab-suite.mjs:34,95,241` |
| R7 | **Production secrets copied into every worktree**: `.worktreeinclude` replicates the prod web and functions env files | `.worktreeinclude:4-5` |
| R8 | **Runner mutates the repo**: `run-projects-e2e` writes `functions/.env.demo-projects` into the source tree. A crash between write and `finally` leaves it behind. | `tests/run-projects-e2e.mjs:7,28-31,46-50` |
| R9 | **Fixed sleeps and polling** in the older suites (4–15 `sleep`/`setTimeout` waits each, e.g. `e2e-visual-screenshots.mjs`, `network-lifecycle.test.mjs:174,204`). `network-lifecycle` flaked once on a tab-teardown race. | `docs/features/full-regression-report-2026-10-04.md:13` |
| R10 | **Assertion-free "tests"** count as passes | `e2e-smoke-test-and-screenshots.mjs`, `e2e-non-anonymous-test.mjs`, `browser-collab-verify.mjs` |
| R11 | **Tautological unit cases**: undo and LWW reconcile are re-implemented inside the test | `tests/collab-edge-cases.test.ts:60-130` |
| R12 | **Stale security probes** assert vulnerabilities that have since been fixed and are unwired | `tests/security-audit-repro.mjs:1-2`; `firestore.rules:58-59` |
| R13 | **Stale README**: "19 older browser suites" (the list now has 42), the macOS Chrome note, and a macOS MCP path with the old repo name | `README.md:32,34,45`; `tests/run-regression-tests.mjs:9-53` |
| R14 | **Orphaned test**: `fonts.test.mjs` (480 lines) is not in any script or runner | `package.json` |
| R15 | **Network-dependent scripts**: `pnpm dlx tsx` downloads tsx on every run | `package.json:18,34,48` |
| R16 | **Port collisions**: `image-persistence.firebase.json` uses the default emulator ports; projects and formats-prod-cloud share Vite port 15186 | §5 |
| R17 | **Hung suites are never killed on Windows** because the group kill fails silently | `tests/run-regression-tests.mjs:192-196` |
| R18 | **Pinned legacy snapshot**: `--legacy-functions` depends on commit `4cd058e` staying reachable in git | `tests/run-regression-tests.mjs:56,79` |
| R19 | **Untyped test code**: no tsconfig covers `tests/` or `apps/whiteboard/tests/` | §7 |
