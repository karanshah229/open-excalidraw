# Core rework: final report

Branch `rework/simple-core`, 2026-11-27. Nothing is pushed or deployed. Every change ran against local emulators with `demo-*` project IDs only.

The scenes, history and collaboration core is replaced. The UI and features are kept. The new core ("v2", [ADR 008](../decisions/008-simple-board-core.md)) is the only one left in the client and the server. A single edit now saves in about 0.5 s with no Cloud Function calls; before, it took 3.5 s and 22 calls. The code is about 6,000 production lines smaller (35.7k → 30.2k), and the security rules are 41 % smaller.

## Before and after

Old core = commit `aa5fa0b` ([baseline](metrics/baseline-2026-11-22.md)); new core = `325241b` ([final](metrics/final-2026-11-27.md)). Runtime numbers are medians of 3 runs on the emulators, after a warm-up pass.

| Measure | Old core | New core | Change |
|---|---|---|---|
| Single edit → saved | 3,474 ms | 535 ms | 6.5× faster |
| Cloud Function calls per edit | 22 | 0 | — |
| New Firestore documents per edit | 26 | 0 | — |
| Upload per edit | 12.2 KB | 2.0 KB | 6× less |
| 50-edit burst → saved | 4,062 ms | 442 ms | 9× faster |
| New board → first edit saved | 10.7 s | 0.86 s | 12× faster |
| Cold open (300 elements) | 1,924 ms | 932 ms | 2× faster |
| Cold open download | 224 KB | 37 KB | 6× less |
| 2k-element save → saved | 15.7 s | 1.3 s | 12× faster |
| 5k-element save → saved | 18.8 s | 1.3 s | 14× faster |
| 5k-element save upload | 9.9 MB | 0.93 MB | 11× less |
| 5k-element cold open | 3,635 ms | 2,691 ms | 1.4× faster |
| History: preview a version | 589 ms | 182 ms | 3× faster |
| History: restore | 1,085 ms | 316 ms | 3.4× faster |
| Production source lines | 35,699 | 30,198 | −15 % |
| Cloud Functions exported | 41 | 16 | −25 |
| Security rules (all three files) | 62.3 KB | 36.7 KB | −41 % |
| Functions with complexity > 20 | 81 | 35 | −57 % |
| Highest function complexity | 213 | 64 | — |
| `any` in source | 254 | 165 | −35 % |
| Initial page load (gzip) | 879 KB | 873 KB | flat |

Two numbers are not comparable:
- **Live collaboration latency.** The new run reports a negative latency (−39 ms), a clock-offset artifact between the two browser contexts. Live edits still go through the RTDB room as before; the bytes per edit rose from 2.2 KB to 3.7 KB because each record now carries the full element for last-writer-wins merging.
- **Lockfile packages** went from 835 to 1,173 because of test tooling (the emulator and browser test dependencies), not the app bundle. The bundle still has 160 third-party packages.

All 7 round-trip correctness checks pass in both runs.

## What changed for users

- **Faster saves and opens**, as above. The "Saving…" indicator clears in about half a second.
- **No collaboration freeze.** The canvas no longer locks while a second person joins.
- **No conflict dialog.** Edits from several people merge element by element; the newer change to an element wins. The conflict-draft buttons are gone; "Keep local version" remains for the rare invalid-scene case.
- **History restore is a new version.** Restoring no longer hides later versions; they stay in the list. Versions are kept 30 days; named versions never expire.
- **Viewers of a board whose migration fails** see the "could not load" screen instead of a stale copy.
- **Sharing changes apply live**: role changes, revoked links, and project delete or restore no longer need a reload.
- **Local-only boards** open even when Firebase is not configured.

## Bugs found and fixed during the rework

| Bug | Effect | Fix |
|---|---|---|
| Shared element objects (aliasing) | Last frame of a slow drag never saved | `a68dfa1` |
| Stale board name for non-owners | Old name after reload | `aefbc8e` |
| CAS race reported as permission-denied | Collaborator stuck as "blocked" until reload | `fe2e2b0` |
| Own commit replayed as a remote change | Next edit could be swallowed | `d70c5b5` |
| Rename from an owner's second device refused | Rename silently failed | `69bfa2c` |
| Hidden tabs never end the remote-apply pause | Background tab dropped every later edit while showing "synced" | `ca0c937` |
| Local-only boards needed Firebase | "Could not load board" | `4e903c4` |
| Access changes needed a reload (B72/B73) | Revoked users kept editing until reload | `4e903c4` |
| Owner locked out when share settings time out (B70) | Owner could not open their own board | `4e903c4` |
| Export of unmigrated or empty boards failed | Account export failed | `4e903c4` |
| Missing image exported silently (B80) | Export silently lost an image | `4e903c4` |
| Leaving during a local-only save | A reload right after an edit could drop it | `1c857c7` |
| Security #11: token URLs outlive revocation | Removed readers kept downloading images | `cbee537` |
| Security #13: forged session join time; viewer sessions counted as editors | A viewer could push owner and editors into spectator mode | `cbee537`, `4e903c4` |

Security fixes C1–C5 from the first audit are in `2a59f2b` ([security-fixes.md](security-fixes.md)); C4 and C5 protected v1 code that no longer exists.

## Test status

| Suite | Result |
|---|---|
| Type-check (app and tests), lint | clean |
| Unit | 8/9; `collab-load-simulation` is a known Windows timing flake (it passed 9/9 in one run) |
| v2 client and wire unit tests | 40 and 23 pass |
| v2 end-to-end (real browsers, emulators) | 20/20, no page errors |
| Regression browser suites | 27/27 |
| Projects end-to-end | 37/37 |
| Local-only, images, slides stages | all pass |
| v2 backend (rules, triggers, migration) | 47 + all phases |
| Security fixes; security probes | 13 + 12; all findings fixed |

CI ([ci.yml](../../.github/workflows/ci.yml)) runs the same suites on Linux. It has not run yet because nothing is pushed.

## Deploy order

Each step keeps the previous clients working, so the rollout can pause between steps.

1. **From commit `aefbc8e` (the pre-deletion point):** hosting, functions, then the share-view backfill, then Firestore and RTDB rules and indexes. This is the C1–C5 order in [security-fixes.md](security-fixes.md#deploy-order). It ships the v2 functions next to v1, so old clients keep working.
2. **Migrate every board:** `node scripts/v2/migrate-all.mjs --project <id>` as a dry run, then with `--apply`. Confirm no `boardScenes/{id}` is left without a `sceneHeads/{id}`.
3. **Hosting from the final commit.** The v2-only client goes live.
4. **Functions, rules and indexes from the final commit.** This removes the v1 callables, triggers and rules, and adds:
   - the two token-revocation triggers (`revokeBoardTokensOnAccessChange`, `revokeProjectTokensOnAccessChange`);
   - the RTDB rule that sets session join time from the server clock;
   - a TTL policy on the `receipts` collection group, and deletion of the v1 composite indexes.
5. **Revoke old download tokens once.** Tokens leaked before step 4 stay valid until that board's sharing next narrows. Run `revokeBoardDownloadTokens` over existing boards; this needs a small operator script, which does not exist yet.
6. **Later: purge v1 data** (`boardScenes/**`, `*/assets/*`, RTDB `boards/`, `presence/`, `activeSessions/`, `system/`), then delete the migration code.

The production token revocation relies on Firebase's documented `setMetadata` behaviour, which the emulator does not model; check one board by hand after step 4.

## Open items

**Worth doing next**
- Operator script for the one-off token revocation (deploy step 5).
- `tests/image-token-migration.py --apply` writes to live projects and has no production guard. It was left untouched.
- `tests/fonts.test.mjs` passes but is in no runner or CI job.
- Phase 3b: trim `packages/storage` (the upload outbox and `skipOutbox`).

**Known limits**
- An editor who reconnects gets a new join time, so in a room at the 10-editor cap they can lose their slot to a spectator (v1 kept the original join time).
- Speaker notes edited by someone else reach an open notes editor only through the 15 s poll.
- Versions created before the rework have no notes snapshot.
- Opening a shared board costs 2–5 extra small Firestore reads (the live-access listeners).
- `collab-load-simulation` is flaky on Windows.

**Cleanup the code docs noted** ([risk-register.md](../codebase/risk-register.md)): `createProjectBoard` still writes an unused empty `scene`/`sceneId`; the functions `.env` files still set two unused keys; `firestore.indexes.json` keeps exemptions for v1-only fields; named versions have no UI; export has unused local/cloud variants.

**For you**
- Delete the scratch folders `D:\v2cj` and `D:\v2j` (made by the first measurement runs).

Progress log with every step and commit: [PROGRESS.md](PROGRESS.md).
