# CI and test baseline (phase 0d)

The test suites now start and run on Windows and are wired for Linux CI. This page records the baseline pass/fail of every suite against the **unchanged product code at `da85ed7`** (code identical to `fcddd8b`), measured on this Windows 11 machine on 2026-11-22.

**Bottom line:** 79 suites were run on this machine against the pristine code. **69 pass, 7 fail every time, and 3 are flaky** (failed in the full run, passed on an isolated rerun). The only suites not run are the live-project scripts, the security probes and one long variant (section 4.6). `pnpm test` as a whole exits 1 because of these baseline failures. The runner fixes work: every runner starts on Windows, and emulators, Vite, Chrome and the junction-based runtime copies all come up.

| Group | Pass | Fail | Flaky |
| --- | --- | --- | --- |
| Static checks (build, check, lint) | 3 | 0 | 0 |
| Unit (15) | 14 | 1 | 0 |
| Browser, no emulators (8) | 6 | 2 | 0 |
| Emulator backend (4 scripts) | 4 | 0 | 0 |
| Emulator + browser `pnpm test` stages (6) | 5 | 1 | 0 |
| Regression runner (42 default + legacy) | 37 | 3 | 3 |
| **Total (79)** | **69** | **7** | **3** |

**The 7 consistent failures:** `collab-load-simulation`, `slides-production`, `fonts`, `projects-e2e`, `undo-session-lifecycle`, `network-lifecycle`, `board-history-legacy-ui`. **Flaky:** `board-history-timeline-ui`, `chunked-scenes`, `collab-chaos-live`.

## 1. What changed and why

No test assertion was changed. Every edit is in a runner, a helper, a script entry, or a mechanical platform line.

| Change | Files | Why |
| --- | --- | --- |
| New shared helper `tests/helpers/platform.mjs` | new | One place for OS differences: `chromePath()` (honours `CHROME_PATH`, then the mac/win/linux default install), `modifierKey()` / `undoShortcut()` (`Meta` on macOS, `Control` elsewhere, matching Excalidraw's `navigator.platform` check), `importFile()` (`pathToFileURL` for `import()` of absolute paths), `linkDir()` (`junction` on Windows), `spawnTool()` (starts `firebase` as `node firebase-tools/lib/bin/firebase.js`, `pnpm` via `npm_execpath`, else `cmd.exe` with quoted args on Windows), `killTree()` (`taskkill /T /F` on Windows, process-group kill on POSIX), `tempPath()` |
| New `tests/helpers/run-with-env.mjs` | new | Cross-platform replacement for `VAR=x cmd` in `package.json` |
| Runners use the helpers | `tests/run-all-tests.mjs`, `run-regression-tests.mjs`, `run-projects-e2e.mjs`, `run-slides-tests.mjs` | Fixes W1 (spawn without shell), W2 (dir symlink), W3 (raw `D:\` import), W7 (timeout never killed the suite on Windows; regression children are no longer `detached` on Windows), W12 (`.env.development` now optional) |
| `run-all-tests.mjs` build stage | runner | Without `.env.development`, the build child gets inert `VITE_FIREBASE_*` demo values (`demo-ci`). Only the build child sees them, as before |
| `run-all-tests.mjs` `E2E_TEST_STAGES` | runner | Pre-existing bug: the `--image-cloud` re-entry inherited the filter, so `E2E_TEST_STAGES=images-cloud` ran **zero** cloud tests and reported pass. The re-entry now ignores the filter |
| `run-regression-tests.mjs` selection | runner | `--test=a.mjs,b.mjs` comma list (replaces the POSIX-only `E2E_REGRESSION_FILES='[...]'` script; the env var still works) and `--skip-history` (used by CI to avoid running the history suites twice) |
| New `tests/run-unit-tests.mjs` (`pnpm test:unit`) | new | Runs all 15 pure unit suites with per-suite logs in `.system_generated/unit/` |
| 52 browser test files: Chrome path, `Meta` key, `import(require.resolve('vite'))` | `tests/*.mjs` except `tests/security-*` | Mechanical: `'/Applications/Google Chrome.app/…'` and `process.env.CHROME_PATH \|\| '…'` → `chromePath()`; `keyboard.down/up('Meta')` → `modifierKey()`; `await import(require.resolve('vite'))` → `await importFile(…)`. `fonts.test.mjs` failure screenshot `/tmp/…` → `tempPath(…)` (W11; it was masking the real error) |
| Root `package.json` | scripts | Single-quoted `firebase emulators:exec '…'` → double quotes (works in `sh` and `cmd.exe`); `VAR=x node …` → `run-with-env.mjs`; `pnpm dlx tsx` → the workspace's local tsx (no download); added `test:unit`, `check:tests`, `measure`, `test:security-fixes` |
| Production guards | `tests/image-persistence.test.mjs`, `tests/image-token-migration.py` | `--live=production` and `--apply` now refuse to run unless `ALLOW_PRODUCTION_WRITES=I_UNDERSTAND`. `pnpm test` and CI never invoke either. Neither was run |
| `tsconfig.tests.json` + `tests/helpers/vite-env.d.ts` (`pnpm check:tests`) | new | Strict type-check of `tests/**/*.ts`. **10 errors** at baseline, all real fixture drift in the tests (missing `connectionEpoch` / `sceneGeneration` on presence fixtures in `collab-edge-cases` and `collab-load-simulation`; `ws` types not resolvable from `mcp-tools-suite`). CI runs it as non-blocking |
| `.github/workflows/ci.yml` | new | See section 3 |

Not changed (outside this task's ownership or deliberately left): `tests/security-*.mjs` (still macOS Chrome path), `tests/image-rules-status.mjs` (`which firebase`, W10), `check:images:deployment` (`python3`, W9; a live read-only ops script), `run-projects-e2e.mjs` still writes `functions/.env.demo-projects` into the repo temporarily (restored in `finally`).

## 2. Running tests on Windows

Two machine-level requirements came up that are not code problems:

1. **Java 21+.** `firebase-tools` 15 refuses Java 17 (`firebase-tools no longer supports Java version before 21`). Android Studio's bundled JBR (Java 25) works.
2. **Firestore emulator unix-socket error.** On this machine Java cannot create unix-domain sockets under `C:\Users\…\AppData\Local\Temp`, so every NIO `Selector.open()` fails and the Firestore emulator dies at start with `java.net.SocketException: Invalid argument: connect` (`UnixDomainSockets.connect0`). A 10-line Java check reproduces it outside Firebase; the same check passes with a temp directory on `D:`. **Point `TMP`/`TEMP` at a directory on `D:` that no other emulator user shares.** The Storage emulator keeps blobs in `<os.tmpdir()>/firebase/storage/blobs`, and on Windows `os.tmpdir()` reads `TMP`/`TEMP`, never `TMPDIR`. Two emulator sessions sharing one temp directory delete each other's blobs, and uploads then fail with `ENOENT`.
   - **Do not use `JAVA_TOOL_OPTIONS=-Djdk.net.unixdomain.tmpdir=…`** (the earlier workaround). Java prints `Picked up JAVA_TOOL_OPTIONS: …` on stderr, and the Storage emulator treats any stderr from its rules runtime as `Unexpected rules runtime error`, answering **HTTP 500** to uploads. That silently broke storage-touching suites in the first baseline run (for example `board-history-rules`, Admin SDK upload → 500).

```powershell
$env:JAVA_HOME = 'C:\Program Files\Android\Android Studio\jbr'
$env:PATH = "$env:JAVA_HOME\bin;$env:PATH"
Remove-Item Env:JAVA_TOOL_OPTIONS -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force .system_generated\tmp-local | Out-Null
$env:TMP = $env:TEMP = "$PWD\.system_generated\tmp-local"   # one directory per concurrent user
# Chrome is found automatically at C:\Program Files\Google\Chrome\Application\chrome.exe;
# set $env:CHROME_PATH to override.

pnpm build; pnpm check; pnpm lint
pnpm test:unit                 # 15 pure unit suites
pnpm test                      # the full orchestrated run (about 50 minutes here)
pnpm test:scenes:backend       # and the other emulator suites, one at a time
```

Emulator suites must run one at a time: they share fixed ports from the existing `*.firebase.json` files.

### How the baseline was measured

Other agents were editing app source, rules and `functions/src` at the same time, and Vite reloads the page mid-test when a source file changes (this happened once: `image-formats` failed on `jfif` right after `page reload src/features/sharing/sharing-service.ts`). To measure the current code rather than a moving target, the baseline ran in a pristine export of `HEAD`:

```bash
git archive HEAD | tar -x -C .system_generated/bt     # read-only; no checkout
# overlay this task's runner/helper/test-file edits and package.json + pnpm-lock.yaml
cd .system_generated/bt && pnpm install --offline --frozen-lockfile && pnpm test
```

The export has no `apps/whiteboard/.env.development`, so it also exercises the CI path (placeholder build values). Results in the main working tree matched for every suite that was run in both, except the `image-formats` reload above.

## 3. CI (`.github/workflows/ci.yml`)

Runs on every push and pull request, on `ubuntu-latest`, with Node 22, pnpm from `packageManager`, the pnpm store cached by `actions/setup-node`, and the Firebase emulator jars cached under `~/.cache/firebase/emulators`. Logs under `.system_generated/**` (and `*-debug.log`) are uploaded as artifacts when a job fails.

| Job | Timeout | Runs |
| --- | --- | --- |
| `static-and-unit` | 30 min | `pnpm build` (placeholder `VITE_FIREBASE_*`), `pnpm check`, `pnpm lint`, `pnpm test:unit`, `pnpm check:tests` (non-blocking) |
| `emulator-backend` | 45 min | Java 21 + Chrome; `test:scenes:backend`, `test:history:backend`, `test:scene-maintenance:dry-run`, `test:scene-maintenance:gc`, `board-history-rules` via the regression runner |
| `browser-e2e` (matrix, `fail-fast: false`) | 30–120 min | `regression` (`--skip-history`), `history` (`test:e2e:history`), `projects`, `slides` (`test:slides` + `test:slides:prod`), `local-and-images` (`run-all-tests` stages `history-local`, local/prod-bundle image suites, `images-cloud`) |

Notes:

- **Java 21, not 17**, for the reason above.
- Chrome comes from `browser-actions/setup-chrome@v1`; its path is passed as `CHROME_PATH`. Ubuntu 24.04 runners block Chrome's user-namespace sandbox, so the jobs set `kernel.apparmor_restrict_unprivileged_userns=0` instead of changing the tests' launch flags.
- Excalidraw picks Ctrl or Cmd from `navigator.platform`, so on Linux the undo tests now press `Control`, as on Windows.
- The workflow has not run on GitHub yet (nothing is pushed). Expect the known baseline failures below to make CI red until they are fixed or explicitly quarantined.

## 4. Baseline results

Legend: **pass**; **FAIL** (failed every time it ran, first error shown); **flaky** (failed in the full run, passed on an isolated rerun). Durations are from the full run on this machine. A full `pnpm test` takes about 50 minutes here: about 30 of them are the 42-suite regression stage, and 7 to 11 are `images-cloud`.

### 4.1 Static checks and unit tests

| Suite | Result | Duration | First error / note |
| --- | --- | --- | --- |
| `pnpm build` | pass | 47 s | With placeholder `VITE_FIREBASE_*` (no `.env.development`) |
| `pnpm check` | pass | 31 s | |
| `pnpm lint` | pass | 13 s | 0 errors, 20 warnings (all pre-existing) |
| `pnpm check:tests` (new, informational) | 10 errors | 5 s | Fixture type drift in `collab-edge-cases`, `collab-load-simulation`, `mcp-tools-suite` |
| `board-history-model`, `board-loading`, `collab-edge-cases`, `import-scene`, `mcp-tools-suite`, `remote-scene-autosave`, `scene-codec`, `scene-deletion-ledger`, `scene-signature`, `slides-model`, `storage-scene-merge` (tsx) | pass (11) | 1–3 s each | |
| `image-access-policy`, `scene-maintenance-planner`, `scene-generation-transition` (node) | pass (3) | about 1 s each | |
| `collab-load-simulation` | **FAIL** | 4 s | `AssertionError: Handled high-volume presence traffic successfully`. About 440 presence updates in 2 s against a fixed `> 500` threshold. The rate is driven by `setInterval`, so Windows' coarser timer resolution is the likely cause (3 of 3 runs) |

### 4.2 Browser suites without emulators

| Suite | Result | Duration | First error / note |
| --- | --- | --- | --- |
| `board-history-local` | pass | 4 s | 85 assertions |
| `slides-browser` (`run-slides-tests` → `slides.e2e`) | pass | 49 s | Includes the one-step undo check (now sent as `Control`) |
| `slides-production` | **FAIL** | 20 s | `AssertionError: Persistent failure reloads only once` (`4 !== 2`, `tests/slides-production.test.mjs:237`); 4 of 4 runs |
| `images-local-persistence` | pass | 11 s | |
| `images-local-formats` | pass | 53 s | One failure in the main working tree (`jfif`) came from a mid-test Vite reload when another agent edited `sharing-service.ts`. Passes in the pristine tree |
| `images-production-bundle-formats` | pass | 72 s | |
| `fonts` (not in `pnpm test`) | **FAIL** | 37 s | `TimeoutError: Waiting failed: 30000ms` in `waitForSave()` (`fonts.test.mjs:328`, called from `:376`): the header never shows "Synced locally"; 3 of 3 runs |
| `metadata-assets` (not in `pnpm test`) | pass | 3 s | |

### 4.3 Emulator suites (backend)

| Suite | Result | Duration |
| --- | --- | --- |
| `test:scenes:backend` (transition, scene-backend, rtdb-cleanup, maintenance-fence) | pass | 70 s |
| `test:history:backend` | pass | 79 s |
| `test:scene-maintenance:dry-run` | pass | 17 s |
| `test:scene-maintenance:gc` (gc, reachability oracle, chaos) | pass | 24 s |

### 4.4 Emulator and browser stages of `pnpm test`

| Suite | Result | Duration | First error / note |
| --- | --- | --- | --- |
| `projects-e2e` | **FAIL** | 124 s | `Error: Timed out: image asset reference committed through the scene gateway`; 4 of 4 runs, with no storage errors in the emulator log |
| `images-cloud-persistence` | pass | 103 s | |
| `images-cloud-formats` | pass | 252 s | |
| `presentation-access` | pass | 7 s | |
| `slide-notes-access` | pass | 2 s | |
| `deleted-project-sync` | pass | 23 s | |

### 4.5 Regression runner (`run-regression-tests.mjs`)

| Suite | Result | Duration | First error / note |
| --- | --- | --- | --- |
| `board-history-divergence-ui` | pass | 387 s | |
| `board-rail-ui` | pass | 17 s | |
| `board-history-ui` | pass | 12 s | Undo now sent as `Control` |
| `board-history-cloud-ui` | pass | 82 s | |
| `board-history-timeline-ui` | flaky | 83 s | Full run: `AssertionError: Opening history previews the latest version by default`. Passed on rerun (106 s) |
| `board-history-sync-status-ui` | pass | 10 s | |
| `board-history-outbox-ui` | pass | 45 s | |
| `board-history-rollout-ui` | pass | 11 s | |
| `board-history-chaos-ui` | pass | 76 s | |
| `board-history-rules` | pass | 16 s | Failed (Storage 500) only while `JAVA_TOOL_OPTIONS` was set; see section 2 |
| `board-history-image-ui` | pass | 26 s | |
| `chunked-scenes` | flaky | 86 s | Full run: `AssertionError: A loaded, untouched board must not issue further board/history calls while idle`. Passed on rerun (213 s) |
| `undo-session-lifecycle` | **FAIL** | 46 s | `TimeoutError: Navigation timeout of 30000 ms exceeded` at `peer.goto` (`:117`), after both undo checks passed; 2 of 2 runs |
| `tombstone-compaction-e2e` | pass | 59 s | |
| `scene-read-security` | pass | 51 s | |
| `five-chunk-scene` | pass | 46 s | |
| `scene-generation-reset-e2e` | pass | 40 s | |
| `sharing-flow-audit` | pass | 23 s | |
| `export-retry` | pass | 11 s | |
| `presentation-access` | pass | 3 s | |
| `slides-shared` | pass | 37 s | |
| `board-behavior-contract` | pass | 68 s | |
| `e2e-collab-suite` | pass | 30 s | |
| `collab-chaos-live` | flaky | 18 s | Full run: `Error: RTDB rejected complete element host-box`. Passed on rerun (24 s) |
| `network-lifecycle` | **FAIL** | 16 s | `AssertionError: Step 2 Failed: Expected an API call updating board state`; 2 of 2 runs |
| `repro-user-str` | pass | 14 s | |
| `inactive-tab-presence-cursor` | pass | 30 s | |
| `board-auto-zoom-center` | pass | 8 s | |
| `solo-no-collab-banner` | pass | 21 s | |
| `incognito-undo-beforeunload` | pass | 23 s | |
| `collab-undo-resurrect` | pass | 25 s | |
| `delete-all-reload-flash` | pass | 7 s | |
| `unauthenticated-owner-hidden` | pass | 15 s | |
| `solo-delete-collab-undo` | pass | 19 s | |
| `collab-undo-further-ops` | pass | 20 s | |
| `mcp-live-e2e` | pass | 14 s | |
| `mcp-slides-e2e` | pass | 29 s | |
| `create-board-modal-dropdown-scroll` | pass | 8 s | |
| `e2e-smoke-test-and-screenshots` | pass | 18 s | |
| `e2e-non-anonymous-test` | pass | 15 s | |
| `browser-collab-verify` | pass | 13 s | |
| `e2e-visual-screenshots` | pass | 51 s | |
| `board-history-legacy-ui` (`--legacy-functions`; not in the default set) | **FAIL** | 62 s | `Error [FunctionsError]: FirebaseError: internal` from a callable against the `4cd058e` functions snapshot. In the export, `git ls-tree` needed `GIT_DIR`/`GIT_WORK_TREE` pointed at the real repo |

The `test:e2e:scenes`, `test:e2e:undo-session`, `test:e2e:history` and other single-suite scripts are subsets of this table.

### 4.6 Not run

| Suite | Reason |
| --- | --- |
| `tests/security-*.mjs` | Owned by the security-fixes agent. They still hard-code the macOS Chrome path |
| `image-persistence --live=*`, `image-formats --live=development`, `image-token-migration.py`, `image-deployment-status.py`, `image-live-board-audit.py`, `image-rules-status.mjs` | They touch the live dev or production projects. Never run here |
| `sidebar-customization-probe.mjs` | Manual probe, not wired to any script |
| `test:e2e:history:divergence:lost-reply` | 20-minute variant of a passing suite; skipped for time |

### 4.7 Run history

All attempts and their logs are under `.system_generated/baseline/` (git-ignored).

| Run | Environment | Outcome |
| --- | --- | --- |
| Main tree, ad hoc | `JAVA_TOOL_OPTIONS` workaround, shared working tree | Superseded: other agents' edits leaked in through Vite reloads and `functions` builds |
| Pristine run 1 | `JAVA_TOOL_OPTIONS` | Storage 500s made `board-history-rules`, `-divergence-ui` and `-timeline-ui` fail spuriously; aborted |
| Pristine run 3 | `TMP`/`TEMP` shared with another agent | Storage blobs deleted mid-run (`ENOENT …/firebase/storage/blobs`), so 3 cloud image suites failed spuriously. Stages before `images-cloud` kept |
| Pristine run 4 + batch | Unique `TMP`/`TEMP` (`.system_generated/tmp-ci`) | The results above |
