# Core rework: progress log

Goal: keep the product surface (UI, workspace, sharing UI, slides, presenter view, fonts, MCP tools) and replace the over-built sync/storage core with a simpler design on Firebase. Background: [../codebase/README.md](../codebase/README.md) and [../codebase/risk-register.md](../codebase/risk-register.md).

Branch: `rework/simple-core` (local only, not pushed). Nothing is deployed to any Firebase project; all new backend work is verified on local emulators.

## Phases

| Phase | Scope | Status |
|---|---|---|
| 0a | Bug-fix archaeology: catalogue every bug fix and the special handling it introduced, so the new core keeps the behaviour | done — [bug-ledger.md](bug-ledger.md): 94 fixes, 52-item contract |
| 0b | Baseline measurements of the current approach (static + runtime), with a re-runnable harness | done — [baseline-metrics.md](baseline-metrics.md); re-run with `node scripts/measure/run.mjs --label <name> --ref <commit>` |
| 0c | Fix critical security holes C1–C5 | done — `2a59f2b`, [security-fixes.md](security-fixes.md) (deploy order: hosting → functions → backfill → rules) |
| 0d | CI and Windows-safe test runners | done — `f810f5d`, [ci-and-test-baseline.md](ci-and-test-baseline.md): 69/79 suites pass on unchanged code (7 fail, 3 flaky); CI workflow added (not yet run on GitHub) |
| 1 | Split `BoardEditor` behind a board-session seam, then fix H1, H2, M1, M2 | done — `fc3513b`, BoardEditor 3,770 → 158 lines, [phase1-editor-split.md](phase1-editor-split.md) |
| 2 | New core: scenes, history, collaboration (simple design) + migration | wired behind `VITE_BOARD_CORE=v2` (`67ee536`, `a68dfa1`); E2E 14/14 ([v2-integration.md](v2-integration.md)); closing parity gaps before Phase 3 |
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
| v2 backend | `v2-backend.firebase.json` | 9500–9599 |
| v2 client | `v2-client.firebase.json` | 9600–9699 |
| Phase 1 editor split | `phase1.firebase.json` | 9700–9799 |
| v2 backend integration | new configs | 9800–9899 |
| v2 editor wiring, parity gaps | `v2.firebase.json`, Vite 5190 (v2) / 5191 (v1) | 9900–9999 |

- **Firebase CLI:** `pnpm exec firebase …` (installed as a workspace dev dependency). firebase-tools 15 needs **Java 21+**: set `JAVA_HOME="C:/Program Files/Android/Android Studio/jbr"`, put its `bin` first on PATH, **do not** set `JAVA_TOOL_OPTIONS` (it breaks the Storage emulator), and set `TMP`/`TEMP` to a short directory on D: **private to each agent**, e.g. `.system_generated\tmp-<agent>` (the emulator's unix socket fails under `C:\Users\…\AppData\Local\Temp`, and the Storage emulator keeps blobs under TMP, so concurrent emulators sharing TMP delete each other's files).
- **Chrome:** `C:\Program Files\Google\Chrome\Application\chrome.exe`, via `puppeteer-core`, headless.
- **Never touch production** (`open-excalidraw-b2ab4`) or the dev project (`open-excalidraw-dev-2`). No deploys. Emulators use `demo-*` project IDs only.

## Log

| Date | Event |
|---|---|
| 2026-11-22 | Branch created; codebase docs committed (`f569844`); `firebase-tools` added as a dev dependency |
| 2026-11-22 | Phase 0 agents launched (ledger, baseline, security, CI). [ADR 008](../decisions/008-simple-board-core.md) drafted: the target design for scenes, history, collaboration and the `BoardSession` seam |
| 2026-11-22 | Bug ledger + ADR 008 committed (`da85ed7`). Security fixes C1–C5 committed (`2a59f2b`). Phase 1 (editor split) and Phase 2 backend/client agents launched |
| 2026-11-22 | v2 backend committed (`515f573`): checkpoint trigger, daily cleanup, lazy migration, rules fragments; 29 emulator tests + functions-emulator checks pass. Not yet exported or deployed. Integration TODO: export from `functions/src/index.ts`, merge rules fragments, add a rollout gate so legacy write callables refuse boards that already have a v2 head, operator script for `migrateAllBoardsToV2` |
| 2026-11-22 | v2 client committed (`e135f98`): 33 unit + 8 emulator suites green against assembled v2 rules. v2 backend integration agent launched (merge rules, export functions, rollout gate, operator migration script) |
| 2026-11-22 | Baseline measured on `aa5fa0b`: single edit = 22 callables, 26 new Firestore docs, 3.5 s to Synced; 5k-element save 18.8 s / 10.4 MB up. Found a live old-core bug: an anonymous guest's live view drops 1–2 owner elements until reload (4/5 runs) |
| 2026-11-22 | Phase 1 committed (`fc3513b`): editor split + H1/H2/M1/M2 fixed with regression tests; browser smoke 10/10. v2 editor-wiring agent launched (flag `VITE_BOARD_CORE`) |
| 2026-11-22 | v2 backend integration committed (`8d81e1c`): rules merged, v2 exported, rollout gate. CI/runners committed (`f810f5d`). Remaining: v2 editor wiring + E2E + v2 metrics, then Phase 3 |
| 2026-11-22 | v2 wired into the editor behind `VITE_BOARD_CORE` (`67ee536`): lazy migration, scene-reader facade, rollout-gate notice in v1. v2 metrics: single edit 0.49 s / 0 callables (v1 3.5 s / 22); 5k-element save 1.1 s / 0.93 MB (v1 18.8 s / 9.9 MB) |
| 2026-11-22 | Orchestrator's own check in three tabs (owner ×2 + anonymous guest, real mouse) found a v2 data-loss bug: the final frame of a slow gesture was never saved or broadcast because session state aliased Excalidraw's in-place-mutated element objects. Fixed (`a68dfa1`) with a unit test and an E2E `gesture` scenario that both fail without the fix; E2E 14/14 |
| 2026-11-22 | Parity-gap agent launched (speaker notes, history-preview notes, editor rename, spectator cap, v1 local-draft import, `createProjectBoard`, harness timing, root scripts); Phase 3 deletion inventory in progress |
| 2026-11-22 | Parity gaps closed and committed (`aefbc8e`, the pre-deletion deploy point): E2E 19/19 (orchestrator fixed a stale board name for non-owner editors after reload), v2-backend 42 + trigger phase, v2-client 37, v2-wire 23. Phase 3 client-deletion agent launched (plan steps 1–3) |
| 2026-11-22 | Phase 3 client committed (`69bfa2c`): v2 is the only client core; 31 v1 client modules deleted (about 10k client + 2.9k test lines); E2E 19/19 without the v1 Vite. Orchestrator fixed two pre-existing v2 bugs found while verifying: a head CAS race the rules report as permission-denied blocked a collaborator until reload (`fe2e2b0`, with a unit test), and cloud-synced boards marked `cloudScenePending` refused an owner's rename on a second device. Phase 3 server + rules agent launched (plan steps 4–5) |
| 2026-11-22 | Phase 3 server + rules committed (`eb8c8c1`): v1 backend deleted (about 7.7k src + 6.6k lib lines; rules 97 KB → 36 KB), migration path kept with notes copied, 14 functions exported. Orchestrator found that `fe2e2b0` exposed a timing bug: the store replayed its own commit to the editor as a remote head, which could swallow the next edit; fixed in `d70c5b5`. All suites green (v2-backend 42 + trigger, E2E 19/19, security-fixes 13 + 12). Tests/runners/CI agent launched (plan step 6) |
| 2026-11-22 | Phase 3 tests/runners/CI committed (`d698374`): v1-only suites deleted, behaviour suites ported to v2 observables (B55/B56/B60/B62 kept), CI runs the v2 suites with `check:tests` blocking. Orchestrator re-ran unit 9/9 and E2E 19/19. The ported suites found 9 product issues. Orchestrator fixed the worst (`ca0c937`): hidden tabs run no animation frames, so a background tab that received one peer update swallowed every later edit while showing "synced"; collab-chaos-live 3/3 now. Agents launched for the client bugs (local-only without Firebase, live access changes B72/B73, owner fallback B70, export of unmigrated boards, B80) and the rules findings (#11 Storage token URLs outlive revocation, #13 forged room `joinedAt`) |
| 2026-11-22 | Security #11/#13 committed (`cbee537`): download-token revocation triggers on boardShares/projectShares; room `joinedAt` must equal `now`, optional `canEdit` accepted as true only from writers. Orchestrator re-ran v2-backend 47 + all phases, security-fixes 13 + 12. **Paused at the user's request**: the client bug-fix agent and the docs agent were stopped mid-task (state below) |

## Paused state (2026-11-22)

Last commit: `cbee537`. Nothing pushed or deployed. No test servers left running.

**Uncommitted, unverified work in the working tree** (client bug-fix agent, stopped while its v2-wire E2E run was in progress; 28 files, +481/−219). Backup: `.system_generated/wip-client-bugfixes.patch` (`git apply` it if the tree is lost). Scope it was working on:
1. Local-only boards cannot open without Firebase (`services.ts`, `use-board-session.ts`); `tests/helpers/known-product-gaps.mjs` is deleted in the tree so the local suites run again.
2. B72/B73: access changes not applied live (`use-board-persistence.ts`, `board-access.ts`); skips removed in contract, projects and deleted-project-sync tests.
3. B70: owner gets "Could not load board" when the share-policy read times out (`board-access.ts`, `slides-shared` test).
4. Export of a board with no head and no local record (`export-boards.ts`, `scene-reader*.ts`).
5. B80: missing cloud image exported silently (`export-retry` test).
6. `saveShareConfig` copies a local scene into the policy payload (`sharing-service.ts`).
7. Live-room `canEdit` ranking (`format.ts`, `live-room.ts`, `firebase-room-transport.ts`): only `canEdit: true` sessions count toward `MAX_LIVE_EDITORS`, so a viewer's 10 sessions cannot demote editors. Pairs with the `cbee537` rule.

**To resume:**
1. Review the diff and finish the items above (none was confirmed done). Then run `pnpm check`, `pnpm check:tests`, `pnpm lint`, `pnpm test:unit`, `node tests/v2-wire/run-e2e.mjs`, `node tests/run-regression-tests.mjs`, `pnpm test:e2e:projects`, the local suites (`E2E_TEST_STAGES=images-local-persistence,images-local-formats,images-production-bundle-formats node tests/run-all-tests.mjs`, slides), and `pnpm test:security-probes`. The probes were changed in `cbee537` to expect #11/#13 FIXED and have not been run.
2. Docs (Phase 3 step 7): the docs agent made no changes before it was stopped. Do the whole step: `docs/codebase/*` v1 sections, `v2-integration.md`, `v2-backend.md` (add revocation triggers), `v2-client.md`, `security-fixes.md` (#11/#13 fixed), `phase1-editor-split.md`, `bug-ledger.md`, `ci-and-test-baseline.md`, ADR 008, historical banners on old guides, then `node scripts/generate-code-index.mjs`.
3. Re-measure with `node scripts/measure/run.mjs` and compare against the `aa5fa0b` baseline. A check run from step 6 is in `docs/rework/metrics/phase3-step6-check-2026-11-22.*`, untracked.
4. Final report. Deploy order is in `phase3-plan.md`. Add the two revocation functions, the RTDB rules deploy, and a one-off token revocation over existing boards (tokens leaked before deploy stay valid until the board's next access narrowing).

Other open items: v2 spectator reconnect; notes from others reach an open notes editor only via the 15 s poll; pre-change versions have no notes snapshot; Phase 3b storage trim (outbox, `skipOutbox`); unused export local/cloud variants; `VITE_MCP_BRIDGE_URL`/`TOKEN` typing and README; `workspace-home` canManage owner-only; cleanup of `.system_generated/bt` and `tmp-*`; the user to delete `D:\v2cj` and `D:\v2j`.
