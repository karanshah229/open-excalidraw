# Old board core vs new board core: the evidence

**In short:** measured on the same machine with the same scripts, the final new board core (`e9166e5`) passed every collaboration check the old core failed (old: 12 of 20 runs failed; new: 0 of 20). It saves 7–14× faster, shows a 300-element board 2.3× sooner, and its board code is 15 % smaller and 56 % less complex. The gaps round 1 left open are closed: SonarQube finds 0 bugs and 0 vulnerabilities in the default profile, no function is above cognitive complexity 15, and closing the Share dialog is as fast as on the old core again. It is not better everywhere:

- Lighthouse's mobile board page blocks the main thread longer (TBT 1,356 vs 1,157 ms).
- Creating a board reached the canvas later in the final timing run (988 vs 754 ms), on a busy machine.
- The workspace page loads more JavaScript (unused JavaScript 1.02 MB vs 555 KB) and is ready 66 ms later.

Details, sources and caveats follow.

| Question                                                     | Old core (`aa5fa0b`)        | Round 1 (`e42fbc2`)                   | Final (`e9166e5`) | Section                                                            |
| ------------------------------------------------------------ | --------------------------- | ------------------------------------- | ----------------- | ------------------------------------------------------------------ |
| Two-tab collaboration, 10 runs: failed                       | 8                           | 0                                     | 0                 | [1](#1-stability-does-everyone-see-the-same-board-and-is-it-saved) |
| Three people editing at once, 10 runs: failed                | 4                           | 0                                     | 0                 | [1](#1-stability-does-everyone-see-the-same-board-and-is-it-saved) |
| Draw one shape → saved                                       | 3.4 s / 6.7 s               | 0.47 s                                | 0.47 s            | [3](#3-speed)                                                      |
| Cloud Function calls / new database documents per edit       | 22 / 26 · 13 / 30           | 0 / 0                                 | 0 / 0             | [3](#3-speed)                                                      |
| Open a 300-element board until every element shows           | 1.59 s / 1.66 s             | 0.71 s                                | 0.71 s            | [3](#3-speed)                                                      |
| Save 5,000 elements + 5 images                               | 13.6 s / 36.3 s, 9.9 MB     | 0.65 s, 0.9 MB                        | 0.92 s, 0.9 MB    | [3](#3-speed)                                                      |
| New board: click "Create" → canvas ready                     | 522 / 754 ms                | **849 ms**                            | **988 ms**        | [3](#3-speed)                                                      |
| Board page INP (slowest interaction)                         | 64 / 56 ms                  | **656 ms** (closing the Share dialog) | 56 ms             | [3](#3-speed)                                                      |
| Lighthouse score, board page, desktop / mobile               | 74 / 63 · 75 / 64           | 84 / **57**                           | 89 / 72           | [3](#3-speed)                                                      |
| Lighthouse Total Blocking Time, board page, mobile           | 1,260 / 1,157 ms            | 736 ms                                | **1,356 ms**      | [3](#3-speed)                                                      |
| Board-core code: lines / cognitive complexity                | 16,159 / 5,198              | 11,889 / 2,912                        | 13,768 / 2,309    | [2](#2-code-quality-and-complexity-sonarqube)                      |
| Functions above cognitive complexity 15: board core / whole  | 55 / 81                     | 29 / 56                               | 0 / 0             | [2](#2-code-quality-and-complexity-sonarqube)                      |
| SonarQube bugs / vulnerabilities, board core, default profile | 9 / 10                     | **11** / 3                            | 0 / 0             | [2](#2-code-quality-and-complexity-sonarqube)                      |
| SonarQube ratings (maintainability / reliability / security) | A / D / C                   | A / D / C                             | A / A / A         | [2](#2-code-quality-and-complexity-sonarqube)                      |

Bold marks where the new core is worse. The old core was measured again on each day; where two old-core values are shown, the first is from 2026-11-28 (paired with round 1) and the second from 2026-11-29 (paired with the final). Ratings are for the default profile; the extended profile gives A / B / A (section 2).

## What was compared

- **Old core:** commit `aa5fa0b`, the app as it was before the rework (with the first security fixes).
- **Round 1:** commit `e42fbc2` (2026-11-28), the first measured end of the rework. The previous version of this report covered it.
- **Final:** commit `e9166e5` (2026-11-29), after three more rounds of work on the gaps round 1 found.
- **Where:** one Windows 11 laptop (AMD Ryzen 7 7735HS, 16 threads, 31 GB RAM), Node 22.17, Chrome 158. Both cores run side by side only on the local Firebase emulators, because the old core's backend no longer exists on the dev project. The new core was also measured on the real dev Firebase project for real-network numbers.
- **How:** both commits are extracted with `git archive` into separate folders and measured by the same scripts. Nothing in the measuring code knows which core it is looking at; it drives the app through its user interface like a person would.

The work between round 1 and the final commit, in the order it was measured:

| Round   | Measured commit | Date       | What changed                                                                                                                                                                                                        |
| ------- | --------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Round 1 | `e42fbc2`       | 2026-11-28 | Baseline for this report's middle column.                                                                                                                                                                           |
| Round 2 | `6b8d2b4`       | 2026-11-28 | Board-core and whole-app complexity and Sonar cleanup (`08fba71`, `caa06c2`, `95fbb76`); Share-dialog INP fixed, static first paint, canvas thumbnails on the workspace (`afb0297`).                                  |
| Round 3 | `9b37e95`       | 2026-11-29 | A new board's canvas opens at once (`cf53fcb`, `85b4b2c`); workspace backend requests 17 → 11 (`42ace49`).                                                                                                          |
| Final   | `e9166e5`       | 2026-11-29 | Last board-core and whole-app Sonar items (`8594144`, `d0fa98a`); test-code Sonar cleanup (`56bc029`); Excalidraw library read on first use (`9cd3ac3`); editor smoke test fixed (`e9166e5`).                          |

Every number below comes from a JSON file in [`metrics/`](metrics/). The file and the JSON path are named under each table. [`metrics/proof-summary-final-2026-11-29.json`](metrics/proof-summary-final-2026-11-29.json) lists every old-vs-final comparison row with its source, and [`metrics/proof-summary-2026-11-28.json`](metrics/proof-summary-2026-11-28.json) does the same for round 1. `node scripts/proof/report-tables.mjs docs/rework/metrics/proof-summary-final-2026-11-29.json` prints every row as a table straight from the file. Round 2 and 3 summaries (`proof-summary-r2-2026-11-28.json`, `proof-summary-r3-2026-11-29.json`) are kept for the history.

Delta saves ([delta-saves-design.md](delta-saves-design.md)) phases 0–2 were added after the measured commit (`71b2001`, `2099a25`, `8f8d028`) and are not part of these measurements.

```mermaid
flowchart LR
  A[aa5fa0b old core] --> S[git archive snapshots]
  B[e9166e5 final new core] --> S
  R[e42fbc2 round 1] -. earlier files .-> S
  S --> Q[SonarQube 26.11 + TypeScript counter]
  S --> E[Firebase emulators + headless Chrome]
  E --> V[Web Vitals + Lighthouse]
  E --> T[Scenario timings]
  E --> X[Stability runs]
  W[working tree] --> D[Real dev Firebase] --> V2[Web Vitals + Lighthouse, real network]
  Q & V & T & X & V2 --> J[JSON in docs/rework/metrics/proof-*]
```

## 1. Stability: does everyone see the same board, and is it saved?

Two repeatable checks ran 10 times each on each core, on the emulators, each time on a new board ([`scripts/proof/stability.mjs`](../../scripts/proof/stability.mjs)):

- **Two-tab collaboration ("s7").** The owner shares the board ("anyone with the link can edit"). A second person opens it in a separate, signed-out browser. The owner draws 23 shapes. Pass: both tabs end with the same shapes, and a fresh browser opening the board loads exactly those shapes.
- **Three people at once.** The owner and two signed-out guests each draw 15 shapes at the same time, with random pauses. Pass: all 45 shapes are in all three tabs, the tabs agree, and a fresh browser loads the same 46 elements (45 plus the owner's first shape).

| Check (10 runs each)                                               | Old core                                  | Round 1     | Final       |
| ------------------------------------------------------------------ | ----------------------------------------- | ----------- | ----------- |
| Two-tab collaboration: runs failed                                 | 8 of 10 (7 failed, 1 crashed)             | 0 of 10     | 0 of 10     |
| Shapes that appeared in the guest's tab and then disappeared again | 9 across 7 runs (1–2 per run)             | 0           | 0           |
| Three people at once: runs failed                                  | 4 of 10                                   | 0 of 10     | 0 of 10     |
| Shapes missing in some tab at the end                              | 0                                         | 0           | 0           |
| Fresh browser loaded fewer shapes than the tabs showed             | 4 runs (it loaded 2, 40, 42 and 43 of 46) | 0 runs      | 0 runs      |

Sources: [`proof-stability-old-2026-11-28.json`](metrics/proof-stability-old-2026-11-28.json), [`proof-stability-new-2026-11-28.json`](metrics/proof-stability-new-2026-11-28.json) and [`proof-stability-new-final-2026-11-29.json`](metrics/proof-stability-new-final-2026-11-29.json), fields `s7.summary`, `s7.runs[].onlyInOwnerTab`, `converge.summary` and `converge.runs[].roundTrip`.

What the old core's failures look like to a user:

- **Two tabs:** the guest sees a shape the owner drew, and a moment later it is gone from the guest's screen. The owner's saved board is complete, so nothing is lost on the server; the guest is simply looking at a wrong picture until they reload. This is the same defect the original baseline recorded in 4 of 5 runs ([baseline-metrics.md](baseline-metrics.md), section 3.C). The one crash was the guest's tab never finishing loading the shared board within 2 minutes.
- **Three people:** all three people see all 46 shapes, but someone who opens the board fresh right afterwards first sees all of them and, a second later, only some of them (2 to 43 of 46). The check that opens the fresh browser is the same for both cores.

**Machine load.** The old-core run and round 1's new-core run overlapped another project's Android build: median CPU use was 77 % and 100 % (`machineLoad` in each file). The final new-core run had a quiet machine (median CPU 17 %). The new core passed every run both under heavy load and on a quiet machine; these checks count failures, not milliseconds.

### Bugs found and fixed, and test results

|                                                      | Old core                                                                                                            | Round 1 (`e42fbc2`)                                                                                                                                                                                         | Final (`e9166e5`)                                                                                          |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Bugs fixed over the old core's lifetime (bug ledger) | 94 entries, 31 of them in collaboration and 25 in scenes and saving                                                 | —                                                                                                                                                                                                           | —                                                                                                          |
| Bugs found and fixed in the new core before release  | —                                                                                                                   | 20 fix commits (each can hold several fixes), listed by phase in [`proof-evidence-2026-11-28.json`](metrics/proof-evidence-2026-11-28.json)                                                                 | one test bug since round 1 (below)                                                                         |
| Test suites on this machine                          | 79 run: 69 pass, 7 fail every time, 3 flaky (old-core baseline, [ci-and-test-baseline.md](ci-and-test-baseline.md)) | all green: unit 9/9, emulator end-to-end 23/23, client 77, wire 27, client-on-emulators 8/8, backend 92 + all phases; on real dev Firebase: end-to-end 24/24, security 777/777, server 142/142               | on real dev Firebase: browser end-to-end 25/25, security matrix 777/777, server 142/142; editor smoke 10/10 |

The two bug counts measure different things and are not a rate: the old core's 94 ledger entries were found by users and developers over its life; the new core's fixes were found by tests, a manual feature walk, stress runs and real-Firebase testing before release. Real-Firebase testing mattered: it found problems the emulators hide, for example that Cloud Storage rules may read only two Firestore documents (every board opened "View only" until `e625b70`), a way to claim someone else's project id (`e625b70`, `877d46e`), and on 2026-11-28 a lost save race that left editors permanently "blocked" under contention (`bcc55d6`) and a rules change that silently froze other people's live updates (reverted in `c25f1d6`).

**Bug found in the final round (test code, not the app).** A Sonar refactor in `caa06c2` wrapped a predicate in `tests/editor/browser-smoke.mjs` as `(message) => predicate(message)`, which dropped the index argument. The last MCP-bridge wait uses that index, so the step could never pass (9 of 10 steps). `e9166e5` passes the index again and makes a failed wait list what the bridge received; the smoke test now passes 10 of 10.

The real-dev suite results come from the run log `.system_generated/final/test-dev.log` (kept locally, not in git).

## 2. Code quality and complexity (SonarQube)

SonarQube Community Build 26.11 (official zip, run locally) analysed all three commits with identical settings. Two scopes are reported, defined once in [`scripts/proof/scopes.mjs`](../../scripts/proof/scopes.mjs) and applied to every commit:

- **Whole app:** all production TypeScript/JavaScript under `apps/whiteboard/src`, `functions/src`, `packages/storage/src` and `packages/mcp/src`. Tests, generated code (`functions/lib`, `dist`), `node_modules` and `.d.ts` files are excluded.
- **Board core:** the code that loads, saves, merges, syncs live, keeps versions of and shares board content, client and server: the editor route and `features/editor`, `features/board-core`, scenes, history, collaboration, assets, the sharing and workspace scene-sync files, and the Cloud Functions `board-*`, `scene-*` and `v2/*`. The same patterns are applied to every commit, so the old core's scene/history/collaboration modules and v1 functions are in the old scope, and their replacements are in the new one.
- **Tests** were scanned as a third project and are reported separately below.

Two profiles were run. The server's default profile, "Sonar way core" (199 rules), focuses on bugs and vulnerabilities and has no complexity rule. "Sonar way extended" (252 TypeScript rules) is the closest to the classic "Sonar way" and includes the cognitive-complexity rule (S3776). Size and complexity are the same in both; the tables give the extended profile, with the default profile's bug, vulnerability and rating rows added.

### Board core

| Measure                                                   | Old core         | Round 1        | Final        | Final vs old |
| --------------------------------------------------------- | ---------------- | -------------- | ------------ | ------------ |
| Lines of code                                             | 16,159           | 11,889         | 13,768       | −15 %        |
| Cyclomatic complexity, total                              | 6,477            | 4,035          | 4,492        | −31 %        |
| Cognitive complexity, total                               | 5,198            | 2,912          | 2,309        | −56 %        |
| Functions above cognitive complexity 15                   | 55               | 29             | 0            | −100 %       |
| Duplicated lines                                          | 1.2 %            | 0.5 %          | 0.4 %        | −67 %        |
| Code smells                                               | 89               | 61             | 4            | −96 %        |
| Technical debt (SonarQube estimate)                       | 1,735 min (29 h) | 605 min (10 h) | 20 min       | −99 %        |
| Vulnerabilities                                           | 10               | 3              | 0            | −100 %       |
| Bugs, extended profile                                    | 10               | **12**         | 1            | −90 %        |
| Bugs, default profile                                     | 9                | **11**         | 0            | −100 %       |
| Security hotspots                                         | 0                | 0              | 0            | same         |
| Ratings, extended (maintainability / reliability / security) | A / D / C     | A / D / C      | A / B / A    | better       |
| Ratings, default profile                                  | A / D / C        | A / D / C      | A / A / A    | better       |

### Whole app

| Measure                                                   | Old core         | Round 1          | Final        | Final vs old |
| --------------------------------------------------------- | ---------------- | ---------------- | ------------ | ------------ |
| Lines of code                                             | 28,197           | 24,382           | 27,009       | −4 %         |
| Cyclomatic complexity, total                              | 9,970            | 7,653            | 8,209        | −18 %        |
| Cognitive complexity, total                               | 7,734            | 5,478            | 4,298        | −44 %        |
| Functions above cognitive complexity 15                   | 81               | 56               | 0            | −100 %       |
| Duplicated lines                                          | 1.7 %            | 1.2 %            | 0.9 %        | −47 %        |
| Code smells                                               | 156              | 135              | 13           | −92 %        |
| Technical debt                                            | 2,476 min (41 h) | 1,344 min (22 h) | 65 min       | −97 %        |
| Vulnerabilities                                           | 13               | 7                | 0            | −100 %       |
| Bugs, extended profile                                    | 12               | **14**           | 1            | −92 %        |
| Bugs, default profile                                     | 11               | **13**           | 0            | −100 %       |
| Ratings, extended (maintainability / reliability / security) | A / D / C     | A / D / C        | A / B / A    | better       |
| Ratings, default profile                                  | A / D / C        | A / D / C        | A / A / A    | better       |

Sources: [`proof-sonar-old-2026-11-28.json`](metrics/proof-sonar-old-2026-11-28.json), [`proof-sonar-new-2026-11-28.json`](metrics/proof-sonar-new-2026-11-28.json) and [`proof-sonar-new-final-2026-11-29.json`](metrics/proof-sonar-new-final-2026-11-29.json), `projects.proof-<old|new|new-final>-<core|whole>[-ext].measures` (exported from the SonarQube Web API; issue counts by rule are under `issues.facets.rules` in the same files). Also in the summary files, groups `sonar-extended-*` and `sonar-default-*`.

What sits behind the numbers:

- **Bugs.** Round 1's bugs (mostly S2871, `sort()` without a compare function, and S9383, unhandled promises) are gone. The one bug left in the extended profile is S1082: the clickable board name in the board header has a mouse handler without a keyboard handler. The default profile does not report it.
- **Ratings.** Security went from C to A because the vulnerabilities (mostly S2245, `Math.random()`) are gone. Reliability is B in the extended profile because of the S1082 finding and A in the default profile. In SonarQube's newer MQR rating, which also counts code smells with a reliability impact, reliability is C (old core D).
- **Size since round 1.** The board core grew by about 1,900 lines after round 1 while its cognitive complexity fell by another fifth: large modules were split (`95fbb76`) and the performance work added new paths (`cf53fcb`, `afb0297`). It is still 15 % smaller than the old core.
- **More, smaller files.** The board core has 119 files instead of 45. The old core kept most of its logic in a few very large files (the editor route alone was 3,770 lines). File count is not counted as better or worse.

**Whole-app findings left on purpose** (extended profile, 14 issues, from `issues.facets.rules` of `proof-new-final-whole-ext`). They were left because fixing them would change behaviour or the user interface (`d0fa98a`):

| Rule  | Count | What it is                                                                 |
| ----- | ----- | -------------------------------------------------------------------------- |
| S9379 | 4     | `autoFocus` in dialogs                                                     |
| S7758 | 3     | `charCodeAt` instead of `codePointAt` in hashing and encoding code         |
| S6847 | 2     | handlers on non-interactive elements                                       |
| S6772 | 1     | JSX spacing in `project-actions`                                           |
| S1082 | 1     | the clickable board name in the board header (mouse without keyboard)      |
| S6848 | 1     | the same board-header element                                              |
| S6825 | 1     | `aria-hidden` on the drawing canvas                                        |
| S7503 | 1     | an `async` function without `await` (MCP connect)                          |

The board core holds 5 of them (S7758 ×3, S1082, S6848). The default profile reports 6 in the whole app (S9379 ×4, S6825, S6848) and 1 in the board core (S6848).

### Cross-check with a second tool

The measuring scripts also count size and complexity with the TypeScript compiler, independently of SonarQube ([`scripts/proof/code-metrics.mjs`](../../scripts/proof/code-metrics.mjs)):

| Board core                                 | Old core | Round 1 | Final  |
| ------------------------------------------ | -------- | ------- | ------ |
| Code lines                                 | 16,101   | 11,832  | 13,714 |
| Cyclomatic complexity, total               | 6,594    | 4,119   | 4,572  |
| Complexity of the most complex function    | 213      | 69      | 24     |
| Functions with complexity above 20         | 59       | 20      | 2      |
| Functions with complexity above 50         | 16       | 1       | 0      |
| Complexity of 95 % of functions is at most | 19       | 11      | 8      |

Sources: [`proof-code-old-2026-11-28.json`](metrics/proof-code-old-2026-11-28.json), [`proof-code-new-2026-11-28.json`](metrics/proof-code-new-2026-11-28.json) and [`proof-code-new-final-2026-11-29.json`](metrics/proof-code-new-final-2026-11-29.json), field `core`. The two tools agree within 2 %. For the whole app, the most complex function fell from 213 to 35 and functions above 20 from 81 to 4 (field `whole`).

### Tests

| Test code (extended profile)            | Old core | Round 1 | Final  |
| --------------------------------------- | -------- | ------- | ------ |
| Lines of code                           | 24,918   | 29,608  | 30,658 |
| Bugs                                    | 80       | **321** | 5      |
| Vulnerabilities                         | 25       | **48**  | 8      |
| Code smells                             | 457      | 358     | 363    |
| Functions above cognitive complexity 15 | 3        | **12**  | **10** |

Source: `projects.proof-<old|new|new-final>-tests-ext` in the three Sonar files. Tests are not shipped.

The test cleanup in `56bc029` took the bugs and vulnerabilities down without changing what the tests check. What is left, and why:

- **5 bugs**, all S9383 (a promise not awaited or handled), from `tests/v2-client/lazy-library.test.ts`, which `9cd3ac3` added after the cleanup. They were fixed after this scan.
- **8 vulnerabilities**, kept on purpose: tools started by name from `PATH` (S4036 ×4), plain `http` addresses used as test inputs (S5332 ×2), and SHA-1 (S4790 ×2), which the Excalidraw file format requires.
- **Code smells:** 282 of the 363 are S6859 (imports by absolute path; the old tests had 425). The 5 S8786 findings (regular expressions that can backtrack) are the old email regexes kept verbatim as the reference a fuzz test compares against.
- **Complexity:** 10 test functions are above cognitive complexity 15, mostly in the real-dev test helpers under `tests/v2-dev/` (`cognitiveHotspots` in the same project).

## 3. Speed

Each repeat uses a brand-new browser profile, so nothing is cached. Numbers are medians. A check before each run waited for the machine to be idle (CPU below 25 % for 10 s), and the CPU use during each run is recorded as `machineLoad` and `machineCpuBusyPct` in each file.

The Web Vitals and Lighthouse runs for the final pair had a quiet machine (median CPU 12 % for both cores). The scenario timings did not: other work started on the machine during them, and run-to-run spread is large today. Read section 3's first table with that in mind.

### Saving and opening (measure harness, emulators, 7 repeats)

The harness from the original baseline ([baseline-metrics.md](baseline-metrics.md)) was run on both cores on each day. Round 1 used 3 repeats; the final runs used 7.

| Scenario                                   | Old core 11-28       | Round 1           | Old core 11-29        | Final              | Final vs old 11-29 |
| ------------------------------------------ | -------------------- | ----------------- | --------------------- | ------------------ | ------------------ |
| Draw one shape → "Synced"                  | 3,407 ms             | 474 ms            | 6,677 ms              | 473 ms             | 14× faster         |
| Cloud Function calls per small edit        | 22                   | 0                 | 13                    | 0                  | —                  |
| Firestore documents created per small edit | 26                   | 0                 | 30                    | 0                  | —                  |
| Upload per small edit                      | 12 KB                | 2 KB              | 13 KB                 | 2 KB               | 7× less            |
| 50 edits in 10 s, last edit → "Synced"     | 3,230 ms             | 1,088 ms          | 5,995 ms              | 1,111 ms           | 5× faster          |
| New board, first shape → "Synced"          | 9,481 ms             | 505 ms            | 9,647 ms              | 545 ms             | 18× faster         |
| New board: click "Create" → canvas ready   | 522 ms               | **849 ms**        | 754 ms                | **988 ms**         | **31 % slower**    |
| Open a 300-element board, cold             | 1,504 ms             | 653 ms            | 1,655 ms              | 1,184 ms           | 29 % faster        |
| Reload it (warm)                           | 963 ms               | 431 ms            | 1,107 ms              | 868 ms             | 22 % faster        |
| Save 5,000 elements + 5 images             | 13.6 s               | 654 ms            | 36.3 s                | 917 ms             | 40× faster         |
| Upload for that save                       | 9.90 MB              | 931 KB            | 9.90 MB               | 931 KB             | 11× less           |
| Open the 5,000-element board, cold         | 2,929 ms             | 1,872 ms          | 7,542 ms              | 7,444 ms           | 1 % faster         |
| History: open / preview newest / restore   | 178 / 595 / 1,051 ms | 73 / 178 / 257 ms | 357 / 794 / 1,418 ms  | 216 / 349 / 512 ms | 1.7–2.8× faster    |
| Initial page load (JavaScript + CSS, gzip) | 879 KB               | 877 KB            | 879 KB                | **936 KB**         | **+57 KB**         |

Sources: round 1: [`proof-old-2026-11-28.json`](metrics/proof-old-2026-11-28.json) and [`proof-new-2026-11-28.json`](metrics/proof-new-2026-11-28.json); final: [`proof-old-final2-2026-11-29.json`](metrics/proof-old-final2-2026-11-29.json) and [`proof-new-final2-2026-11-29.json`](metrics/proof-new-final2-2026-11-29.json); `runtime.results.*.median` and `static.bundle.totals.initialLoad.gzip`. Every row is also in the summary files, group `scenarios`. All round-trip correctness checks pass on the new core. On the old core the two-tab check failed on both days: on 11-28 the guest tab was missing 1 of 64 shapes, and on 11-29 it timed out after 180 s (`runtime.results.s7_collab.correctness`).

**How much to trust these timings.** The final pair above is a rerun. The first final pass ([`proof-old-final-2026-11-29.json`](metrics/proof-old-final-2026-11-29.json), [`proof-new-final-2026-11-29.json`](metrics/proof-new-final-2026-11-29.json)) overlapped test runs of other work on the machine during the new-core half, so both cores were measured again back to back after an idle check. The rerun was not quiet either: CPU use during its scenarios was 25–96 % for the old core and 36–86 % for the new one, against 12–24 % in round 1 (`runtime.results.*.machineCpuBusyPct`).

| Same scenario, different runs     | Round 1 (11-28) old → new | Round 3 (11-29) old → new | Final first pass old → new | Final rerun old → new |
| --------------------------------- | ------------------------- | ------------------------- | -------------------------- | --------------------- |
| Create → canvas ready             | 522 → 849 ms              | 568 → 464 ms              | 549 → 517 ms               | 754 → **988 ms**      |
| Open 300 elements, cold           | 1,504 → 653 ms            | 1,465 → 643 ms            | 1,482 → 1,220 ms           | 1,655 → 1,184 ms      |
| Draw one shape → "Synced"         | 3,407 → 474 ms            | 3,573 → 481 ms            | 3,678 → 476 ms             | 6,677 → 473 ms        |
| CPU busy during those scenarios   | 12–24 %                   | 10–25 %                   | 13–51 %                    | 25–89 %               |

Sources: `proof-<old|new>-2026-11-28.json`, `proof-<old|new>-r3-2026-11-29.json`, `proof-<old|new>-final-2026-11-29.json`, `proof-<old|new>-final2-2026-11-29.json`, `runtime.results.<s1_create|s2_open|s3_single_edit>.median` and `.machineCpuBusyPct`.

What this shows:

- **Saving does not depend on machine state; opening and creating do.** The new core's single-edit save is 473–481 ms in every run. The old core's ranges from 3.4 to 6.7 s, so the "14× faster" in the rerun is inflated by load on the old-core side; round 1's 7× is the conservative figure. The same applies to the 5,000-element save (13.6 to 36.3 s on the old core).
- **Cold open moved with the machine, not the code.** Round 3 opened the 300-element board in 584–721 ms per run, the final runs in about 1,180–1,220 ms. A same-day bisect under load measured round 3's own commit `9b37e95` as slow as the later commits, so the difference is machine state, not a code change. The Web Vitals runs below, on a quiet machine, show the board ready in 713 ms, the same as round 1.
- **Create → canvas is worse in the rerun** (988 vs 754 ms), better in round 3 and the first final pass. `cf53fcb` made a new board's canvas open before the server has created it; it is listed as worse in section 4 because the headline run says so.
- **Opening the 5,000-element board** took about 7.5 s on both cores in the rerun, against 1.9 s (new) and 2.9 s (old) in round 1, again with the machine busy (`s5_large` CPU 94 % old, 78 % new).

### Web Vitals with real interactions (emulators, 7 repeats per page)

The [web-vitals](https://github.com/GoogleChrome/web-vitals) library was injected into each page before any app code ran. After the page loaded, the script used the app with real mouse and keyboard input: on the board, it drew three shapes, selected, typed text, and opened and closed the Share and History dialogs; on the workspace, it typed in the search box and opened the "New board" dialog. The board has 301 elements.

| Board page                                            | Old core 11-28  | Round 1         | Old core 11-29  | Final               | Final vs old 11-29 |
| ----------------------------------------------------- | --------------- | --------------- | --------------- | ------------------- | ------------------ |
| Ready (all 301 elements on screen)                    | 1,590 ms        | 714 ms          | 1,656 ms        | 713 ms              | 2.3× faster        |
| LCP                                                   | 1,608 ms        | 732 ms          | 1,668 ms        | 724 ms              | 2.3× faster        |
| FCP (first paint of anything)                         | 172 ms          | **264 ms**      | 164 ms          | 72 ms               | −56 %              |
| Total Blocking Time during load                       | 164 ms          | 134 ms          | 159 ms          | 129 ms              | −19 %              |
| Data downloaded from the backend during load          | 232 KB          | 28 KB           | 232 KB          | 31 KB               | 7× less            |
| JS heap after interactions (after garbage collection) | 25.1 MB         | 21.6 MB         | 24.6 MB         | 15.1 MB             | −39 %              |
| INP over all interactions                             | 64 ms           | **656 ms**      | 56 ms           | 56 ms               | same               |
| Slowest Share-dialog interaction                      | 48 ms           | **656 ms**      | 48 ms           | 48 ms               | same               |
| Slowest History-dialog interaction                    | 32 ms           | **88 ms**       | 32 ms           | **40 ms**           | **+8 ms**          |
| Slowest draw / select / type interaction              | 32 / 40 / 64 ms | 32 / 32 / 40 ms | 32 / 40 / 48 ms | **48 / 48 / 56 ms** | **+8 to +16 ms**   |
| TTFB (local server)                                   | 3 ms            | 2 ms            | 2 ms            | **4 ms**            | **+2 ms**          |
| CLS                                                   | 0.000           | 0.000           | 0.000           | 0.000               | same               |

| Workspace page                      | Old core 11-28 | Round 1        | Old core 11-29 | Final          | Final vs old 11-29 |
| ----------------------------------- | -------------- | -------------- | -------------- | -------------- | ------------------ |
| Ready                               | 352 ms         | 324 ms         | 334 ms         | **400 ms**     | **+66 ms**         |
| LCP                                 | 384 ms         | 344 ms         | 360 ms         | 232 ms         | −36 %              |
| FCP                                 | 196 ms         | 176 ms         | 192 ms         | 72 ms          | −63 %              |
| INP                                 | 32 ms          | **40 ms**      | 32 ms          | 32 ms          | same               |
| CLS                                 | 0.069          | 0.069          | 0.069          | 0              | −100 %             |
| DOM nodes after load                | 278            | **2,508**      | 278            | 266            | −4 %               |
| Backend requests during load        | 13             | **19**         | 13             | 11             | −15 %              |
| Backend data during load            | 9 KB           | **31 KB**      | 9 KB           | **17 KB**      | **+8 KB**          |
| App assets downloaded               | 891 KB         | 885 KB         | 891 KB         | **945 KB**     | **+6 %**           |
| JS heap after load                  | 8.4 MB         | **9.5 MB**     | 8.4 MB         | 7.3 MB         | −13 %              |
| TTFB (local server)                 | 3 ms           | 3 ms           | 3 ms           | **4 ms**       | **+1 ms**          |

Sources: [`proof-vitals-old-2026-11-28.json`](metrics/proof-vitals-old-2026-11-28.json), [`proof-vitals-new-2026-11-28.json`](metrics/proof-vitals-new-2026-11-28.json), [`proof-vitals-old-final-2026-11-29.json`](metrics/proof-vitals-old-final-2026-11-29.json) and [`proof-vitals-new-final-2026-11-29.json`](metrics/proof-vitals-new-final-2026-11-29.json), `vitals.<board|workspace>.median.*.median`; every repeat is under `vitals.*.runs`. Also in the summary files, groups `vitals-board` and `vitals-workspace`.

**The INP fix.** In round 1, pressing Escape to close the Share dialog took 656–664 ms in every run, because closing it re-rendered the whole editor. `afb0297` memoizes the canvas component on the fields it shows and runs the dialog close as a React transition. Closing Share now takes 48 ms, and the board's INP is 56 ms, the same as the old core's.

**First paint and the workspace.** `afb0297` also makes `index.html` paint a static loader (and the workspace header for returning users) before any app code runs, which is why FCP fell to 72 ms on both pages. The workspace thumbnails became one canvas each (2,508 → 266 DOM nodes), and the list waits for the first server copy, so its layout no longer shifts (CLS 0).

### Lighthouse (emulators, 5 runs per page and preset)

Lighthouse 13.6 measured the cold load of each page in a fresh browser profile, with the user already signed in. "Desktop" uses no throttling; "mobile" simulates a mid-range phone on a slow 4G connection.

| Page, preset: measure            | Old core 11-28 | Round 1      | Old core 11-29 | Final        |
| -------------------------------- | -------------- | ------------ | -------------- | ------------ |
| Workspace, desktop: score        | 96             | 97           | 96             | 100          |
| Workspace, desktop: FCP / LCP    | 595 / 1,320 ms | **751** / 1,230 ms | 595 / 1,322 ms | 254 / 256 ms |
| Workspace, desktop: TBT          | 0 ms           | **6 ms**     | 0 ms           | 0 ms         |
| Board, desktop: score            | 74             | 84           | 75             | 89           |
| Board, desktop: FCP / LCP        | 570 / 2,343 ms | **749** / 1,700 ms | 591 / 2,442 ms | 250 / 1,388 ms |
| Board, desktop: TBT              | 308 ms         | 237 ms       | 291 ms         | 206 ms       |
| Board, desktop: time to interactive | 2,473 ms    | **2,703 ms** | 2,496 ms       | **2,693 ms** |
| Workspace, mobile: score         | 61             | 61           | 70             | 96           |
| Workspace, mobile: FCP / LCP     | 2,822 / 8,252 ms | **3,842** / 7,569 ms | 2,794 / 8,174 ms | 914 / 914 ms |
| Workspace, mobile: TBT           | 385 ms         | 241 ms       | 106 ms         | **219 ms**   |
| Board, mobile: score             | 63             | **57**       | 64             | 72           |
| Board, mobile: FCP (= LCP)       | 2,717 ms       | **3,846 ms** | 2,793 ms       | 910 ms       |
| Board, mobile: TBT               | 1,260 ms       | 736 ms       | 1,157 ms       | **1,356 ms** |
| Board, mobile: time to interactive | 13.2 s       | **14.8 s**   | 12.5 s         | **14.4 s**   |
| Workspace, both presets: unused JavaScript | 555 KB | 532 KB    | 555 KB         | **1.02 MB**  |

Source: `lighthouse.<page>-<preset>.median` in the same four files (summary groups `lighthouse-*`); full Lighthouse reports are kept locally under `.system_generated/proof/lhr/` (not in git).

What this shows:

- **Every score is up**, and first paint is now 2–3× earlier than on the old core instead of later. The static loader is what Lighthouse paints first, and on the mobile board page its LCP is that same element, because a drawing canvas does not count for LCP. Board LCP is therefore a weak measure for this app; the "Ready" time in the Web Vitals table is the one that matters.
- **Board mobile TBT is still worse than the old core.** Reading the Excalidraw library on every board open was one long main-thread task (`9cd3ac3` explains it: once first paint moved earlier, Lighthouse counted that task as blocking). Reading it on first use cut board mobile TBT to 794 ms in that change's own measurement ([`proof-vitals-trackr-final-2026-11-29.json`](metrics/proof-vitals-trackr-final-2026-11-29.json), measured on the working tree before the commit), from 1,323 ms in round 3. The final same-day pair did not reproduce that: 1,356 ms (runs 905–1,516 ms) vs the old core's 1,157 ms. The JS heap drop the same change brought does show (board heap after load 18.3 MB in round 1, 12.7 MB final; `vitals.board.median.jsHeapUsedAfterGcMbLoad`).
- **The workspace loads more JavaScript.** Its unused JavaScript doubled because the workspace thumbnail renderer loads Excalidraw, and its total byte weight is 9 % higher. On the board page the new core transfers 22 % fewer bytes.

### New core on real Firebase (dev project, real network)

The old core cannot run on the dev project any more, so this table has the new core only. It used the same scripts against the dev Firebase project, a `coretest-` test user, and 5 Web Vitals repeats and 3 Lighthouse runs per page and preset.

| Measure (median)                         | Workspace, round 1          | Workspace, final            | Board, round 1                       | Board, final                 |
| ---------------------------------------- | --------------------------- | --------------------------- | ------------------------------------ | ---------------------------- |
| Ready                                    | 1,922 ms                    | 3,680 ms                    | 2,559 ms                             | 4,539 ms                     |
| FCP / LCP                                | 176 / 844 ms                | 192 / 260 ms                | 200 / 2,568 ms                       | 184 / 4,492 ms               |
| Total Blocking Time during load          | 0 ms                        | 121 ms                      | 70 ms                                | 537 ms                       |
| INP                                      | 48 ms                       | 72 ms                       | 672 ms (Share dialog)                | 112 ms                       |
| Backend requests / data during load      | 7 / 2 KB                    | 7 / 2 KB                    | 24 / 14 KB                           | 24 / 14 KB                   |
| JS heap after interactions               | 10.4 MB                     | 8.3 MB                      | 21.6 MB                              | 15.9 MB                      |
| Lighthouse desktop: score, LCP, TBT, CLS | 91, 1,732 ms, 0 ms, 0.076   | 100, 268 ms, 3 ms, 0        | 85, 2,207 ms, 139 ms, 0.000          | 73, 2,410 ms, 347 ms, 0.000  |
| Lighthouse mobile: score, LCP, TBT, CLS  | 57, 8,663 ms, 144 ms, 0.140 | 74, 3,920 ms, 403 ms, 0     | 60, 3,845 ms, 573 ms, 0.000          | 71, 909 ms, 1,064 ms, 0      |
| Machine CPU busy, median / max           | 7 % / 34 %                  | 24 % / 100 %                | 7 % / 34 %                           | 24 % / 100 %                 |

Sources: [`proof-vitals-new-dev-2026-11-28.json`](metrics/proof-vitals-new-dev-2026-11-28.json) and [`proof-vitals-new-final-dev-2026-11-29.json`](metrics/proof-vitals-new-final-dev-2026-11-29.json), `vitals.*.median`, `lighthouse.*.median` and `machineLoad`.

The final real-dev run happened while other work was running on the machine (median CPU 24 %, peaks at 100 %; round 1 had 7 %). Script time during the board load tripled (`scriptDurationSLoad` 0.35 → 1.18 s) while the data fetched stayed the same, so the slower "Ready" times and higher blocking times reflect the busy machine more than the network. The script builds this run from the working tree, and the file records it as `71b2001` (the first delta-saves commit) with uncommitted changes, so it is not exactly `e9166e5`.

What does carry over: the Share-dialog INP is gone on real Firebase too (672 → 112 ms; the Share dialog's slowest close is 48 ms), and the workspace no longer shifts its layout while the board list arrives (CLS 0.076 → 0 on desktop and 0.140 → 0 on mobile).

## 4. Where the new core is not better, and other caveats

**Not better, or worse:**

- **Board mobile Lighthouse TBT** is 1,356 ms vs the old core's 1,157 ms in the same-day pair, and mobile time to interactive is 14.4 vs 12.5 s. `9cd3ac3` reduced it in its own measurement (794 ms), but the final pair did not reproduce that.
- **Creating a board** reached the canvas later in the headline timing run (988 vs 754 ms). It was faster in round 3 (464 vs 568 ms) and in the first final pass (517 vs 549 ms); run-to-run spread is large on this machine today.
- **The workspace page** loads twice the unused JavaScript (1.02 MB vs 555 KB) and 6 % more app assets, because the thumbnail renderer loads Excalidraw. It is ready 66 ms later (400 vs 334 ms) and downloads 8 KB more backend data on load. Its mobile Lighthouse TBT is 219 vs 106 ms.
- **Initial page load** (JavaScript and CSS, gzip) is 57 KB larger: 936 vs 879 KB.
- **Some board interactions** are a few milliseconds slower: draw, select and type 8–16 ms, History dialog 8 ms. INP is the same (56 ms).
- **TTFB** is 1–2 ms higher on the local server (4 ms vs 2–3 ms).
- **SonarQube leftovers.** The whole app keeps 14 extended-profile findings left on purpose (section 2), including the one extended-profile bug (S1082). Test code keeps 5 bugs (fixed after the scan), 8 vulnerabilities kept for the reasons in section 2, and 10 functions above cognitive complexity 15 (old tests: 3).
- **Known limits of the new core on real Firebase**, from round 1's testing ([`proof-evidence-2026-11-28.json`](metrics/proof-evidence-2026-11-28.json), `newCore.knownLimits`): cold open of a board 3.2–4.3 s under load against a 2.5 s target; about 21 saves per minute per board with 10 people editing heavily, limited by one scene upload per save; opening a 50,000-element board still blocks the screen for about 3 s at a time. Delta saves ([delta-saves-design.md](delta-saves-design.md)) target the first two and came after the measured commit.

**About the measurements:**

- **Emulators, not production.** Side-by-side numbers come from the local Firebase emulators, which have no network delay and run every Cloud Function on the laptop. They compare the two cores fairly but are not production latencies; the real-dev table shows the new core on real Firebase. The old core can no longer run against real Firebase.
- **One machine, and it was busy for part of the final round.** The Web Vitals, Lighthouse and stability runs for the final commit had a quiet machine. The scenario timings and the real-dev run did not (section 3), so their medians move more between runs than the differences some rows show.
- **The old core was measured on each day.** Its numbers differ between days (for example board mobile Lighthouse score 63 vs 64, workspace mobile 61 vs 70, Cloud Function calls per edit 22 vs 13). Each new-core value is compared with the old-core value from the same day.
- **Test build.** The measured app is the minified production build with one flag forced on (`import.meta.env.DEV`) so the scripts can read the scene; about five code branches differ from the shipped build, the same for both cores.
- **Lighthouse warnings.** Every Lighthouse run warns that the page "loaded too slowly to finish": Firestore keeps a connection open, so the network never goes quiet. The metrics are still computed from the trace; this affects both cores the same way.
- **Generated content.** Boards are filled with simple generated shapes, not real drawings.
- **Collaboration latency** ("edit visible in the other tab") is not compared: the new core sends a shape to other people while it is still being drawn, so the old definition (from mouse release) gives negative numbers.
- **Old-core numbers from earlier reports** ([final-report.md](final-report.md), 2026-11-22/27) differ slightly from this report's because the machine was busier then.
- **Other files in [`metrics/`](metrics/).** `proof-*-r2-*` and `proof-*-r3-*` are rounds 2 and 3; `proof-*-final-*` (without `2`) is the first final scenario pass described in section 3; `proof-vitals-trackr-*` are the Lighthouse runs behind `9cd3ac3`; `proof-*-new-head-*` are from a phase-1 run on an intermediate commit (`bf120a0`). None of them feed the final tables except where named.

## How to reproduce

Everything runs from the repository root on Windows or Linux with Node 22, pnpm, Chrome and Java 21+ (for the emulators). The measuring scripts never check out a commit; they extract it with `git archive`. The old core's SonarQube, code-metric and stability results are reused from round 1 (`--old-static old`); everything else was measured again.

```powershell
node scripts/proof/setup-tools.mjs                       # Lighthouse, web-vitals, SonarQube and scanner (SHA-256 checked)
node scripts/proof/sonar.mjs start
node scripts/proof/sonar.mjs scan --label old --ref aa5fa0b
node scripts/proof/sonar.mjs scan --label new-final --ref e9166e5
node scripts/proof/sonar.mjs export --label old; node scripts/proof/sonar.mjs export --label new-final
node scripts/proof/sonar.mjs stop
node scripts/proof/code-metrics.mjs --label old --ref aa5fa0b
node scripts/proof/code-metrics.mjs --label new-final --ref e9166e5
node scripts/proof/stability.mjs --label old --ref aa5fa0b --s7-runs 10 --converge-runs 10
node scripts/proof/stability.mjs --label new-final --ref e9166e5 --s7-runs 10 --converge-runs 10
bash scripts/proof/phase2-timing.sh e9166e5 -final 7     # Web Vitals, Lighthouse, scenarios (7 repeats), real-dev vitals, one after another
node scripts/measure/run.mjs --label proof-old-final2 --ref aa5fa0b --repeats 7    # scenario rerun, both cores back to back
node scripts/measure/run.mjs --label proof-new-final2 --ref e9166e5 --repeats 7
node scripts/proof/summarize.mjs --old old-final --old-static old --new new-final --new-dev new-final-dev --old-measure docs/rework/metrics/proof-old-final2-2026-11-29.json --new-measure docs/rework/metrics/proof-new-final2-2026-11-29.json --out proof-summary-final
node scripts/proof/report-tables.mjs docs/rework/metrics/proof-summary-final-2026-11-29.json
```

| Tool                      | Version                   | Source                                                   |
| ------------------------- | ------------------------- | -------------------------------------------------------- |
| SonarQube Community Build | 26.11.0.134175            | `binaries.sonarsource.com` zip (915 MB), SHA-256 checked |
| SonarScanner CLI          | 8.3.1.16489               | `binaries.sonarsource.com` zip (10 MB), SHA-256 checked  |
| SonarJS analyser          | 14.3.0                    | bundled with SonarQube                                   |
| Lighthouse                | 13.6.0                    | npm                                                      |
| web-vitals                | 5.3.0 (attribution build) | npm                                                      |
| Chrome                    | 158                       | installed browser, headless                              |
| Firebase emulators        | firebase-tools 15.37      | repository dev dependency                                |

The real-dev runs use only `coretest-` test users and the boards they create, served from a local port the dev bucket allows; nothing is deployed and production is never touched.
