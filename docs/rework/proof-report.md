# Old board core vs new board core: the evidence

**In short:** measured on 2026-12-06 on the same machine with the same scripts, the new board core with delta saves (`697056d`; code quality measured at `bdf9275`) passed every collaboration check the old core failed (old: 12 of 20 runs failed; new: 0 of 20). It saves a single edit 7.7× faster (460 ms vs 3.5 s) and 5,000 elements 19× faster (0.62 s vs 12.1 s), and it shows a 300-element board 2.6× sooner (603 vs 1,587 ms). Its board code is 7 % smaller and 50 % less complex, SonarQube finds 0 bugs, 0 vulnerabilities and 0 code smells in it in both profiles, and no function in the app is above cognitive complexity 15.

This round ran on a quiet machine. Two gaps the 11-29 round showed are closed: board mobile Lighthouse TBT is now lower than the old core's (678 vs 860 ms), and creating a board reaches the canvas sooner (462 vs 592 ms). It is not better everywhere:

- Lighthouse's board page is interactive later: 14.6 vs 12.2 s on mobile and 2,682 vs 2,400 ms on desktop, where it also blocks the main thread longer (TBT 220 vs 198 ms).
- The workspace page loads more JavaScript (unused JavaScript 1.02 MB vs 555 KB), blocks longer on mobile (TBT 98 vs 53 ms), downloads 30 vs 9 KB of backend data during load, and is ready 17 ms later.
- The initial page load is 62 KB larger: 942 vs 879 KB (gzip).

Details, sources and caveats follow.

| Question                                                      | Old core (`aa5fa0b`)        | Round 1 (`e42fbc2`)                   | 12-06 (`697056d`, static `bdf9275`) | Section                                                            |
| ------------------------------------------------------------- | --------------------------- | ------------------------------------- | ----------------------------------- | ------------------------------------------------------------------ |
| Two-tab collaboration, 10 runs: failed                        | 8                           | 0                                     | 0                                   | [1](#1-stability-does-everyone-see-the-same-board-and-is-it-saved) |
| Three people editing at once, 10 runs: failed                 | 4                           | 0                                     | 0                                   | [1](#1-stability-does-everyone-see-the-same-board-and-is-it-saved) |
| Draw one shape → saved                                        | 3.4 s / 3.5 s               | 0.47 s                                | 0.46 s                              | [3](#3-speed)                                                      |
| Cloud Function calls / new database documents per edit        | 22 / 26 · 13 / 30           | 0 / 0                                 | 0 / 1                               | [3](#3-speed)                                                      |
| Open a 300-element board until every element shows            | 1.59 s / 1.59 s             | 0.71 s                                | 0.60 s                              | [3](#3-speed)                                                      |
| Save 5,000 elements + 5 images                                | 13.6 s / 12.1 s, 9.9 MB     | 0.65 s, 0.9 MB                        | 0.62 s, 0.9 MB                      | [3](#3-speed)                                                      |
| New board: click "Create" → canvas ready                      | 522 / 592 ms                | **849 ms**                            | 462 ms                              | [3](#3-speed)                                                      |
| Board page INP (slowest interaction)                          | 64 / 656 ms                 | **656 ms** (closing the Share dialog) | 40 ms                               | [3](#3-speed)                                                      |
| Lighthouse score, board page, desktop / mobile                | 74 / 63 · 81 / 67           | 84 / **57**                           | 87 / 79                             | [3](#3-speed)                                                      |
| Lighthouse Total Blocking Time, board page, mobile            | 1,260 / 860 ms              | 736 ms                                | 678 ms                              | [3](#3-speed)                                                      |
| Lighthouse time to interactive, board page, mobile            | 13.2 / 12.2 s               | **14.8 s**                            | **14.6 s**                          | [3](#3-speed)                                                      |
| Board-core code: lines / cognitive complexity                 | 16,159 / 5,198              | 11,889 / 2,912                        | 15,107 / 2,613                      | [2](#2-code-quality-and-complexity-sonarqube)                      |
| Functions above cognitive complexity 15: board core / whole   | 55 / 81                     | 29 / 56                               | 0 / 0                               | [2](#2-code-quality-and-complexity-sonarqube)                      |
| SonarQube bugs / vulnerabilities, board core, default profile | 9 / 10                      | **11** / 3                            | 0 / 0                               | [2](#2-code-quality-and-complexity-sonarqube)                      |
| SonarQube ratings (maintainability / reliability / security)  | A / D / C                   | A / D / C                             | A / A / A                           | [2](#2-code-quality-and-complexity-sonarqube)                      |

Bold marks where the new core is worse. The old core was measured again on each day; where two old-core values are shown, the first is from 2026-11-28 (paired with round 1) and the second from 2026-12-06 (paired with the 12-06 column). The old core's 656 ms INP on 12-06 comes from its own slow Share-dialog close, which it showed in 5 of 7 runs that day and in fewer runs on earlier days (section 3). Ratings are for the default profile; the extended profile also gives A / A / A (section 2). The previous version of this report compared the old core with the 11-29 "final" commit `e9166e5`; its files are kept (see the end of section 4).

## What was compared

- **Old core:** commit `aa5fa0b`, the app as it was before the rework (with the first security fixes).
- **Round 1:** commit `e42fbc2` (2026-11-28), the first measured end of the rework.
- **Final (11-29):** commit `e9166e5` (2026-11-29), after three more rounds of work on the gaps round 1 found. The previous version of this report covered it.
- **12-06:** the current new core, with delta saves on by default. The timing runs (Web Vitals, Lighthouse, scenarios, stability and the real-dev runs) measured `697056d`. SonarQube (both profiles) and the code metrics measured `bdf9275`, the next commit, rescanned after the last Sonar fixes. The two differ only in the board-header name (now a keyboard-reachable button), the base64 helpers (`codePointAt` instead of `charCodeAt`) and the MCP bridge's `connect` no longer being `async`. This is the same kind of split as the old core's, whose static results come from round 1 (`--old-static old`).
- **Where:** one Windows 11 laptop (AMD Ryzen 7 7735HS, 16 threads, 31 GB RAM), Node 22.17, Chrome 158. Both cores run side by side only on the local Firebase emulators, because the old core's backend no longer exists on the dev project. The new core was also measured on the real dev Firebase project for real-network numbers.
- **How:** both commits are extracted with `git archive` into separate folders and measured by the same scripts. Nothing in the measuring code knows which core it is looking at; it drives the app through its user interface like a person would.

The work after round 1, in the order it was measured:

| Round   | Measured commit                          | Date       | What changed                                                                                                                                                                                                                                                                                                                                                    |
| ------- | ---------------------------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Round 1 | `e42fbc2`                                | 2026-11-28 | Baseline for this report's middle column.                                                                                                                                                                                                                                                                                                                       |
| Round 2 | `6b8d2b4`                                | 2026-11-28 | Board-core and whole-app complexity and Sonar cleanup (`08fba71`, `caa06c2`, `95fbb76`); Share-dialog INP fixed, static first paint, canvas thumbnails on the workspace (`afb0297`).                                                                                                                                                                              |
| Round 3 | `9b37e95`                                | 2026-11-29 | A new board's canvas opens at once (`cf53fcb`, `85b4b2c`); workspace backend requests 17 → 11 (`42ace49`).                                                                                                                                                                                                                                                      |
| Final   | `e9166e5`                                | 2026-11-29 | Last board-core and whole-app Sonar items (`8594144`, `d0fa98a`); test-code Sonar cleanup (`56bc029`); Excalidraw library read on first use (`9cd3ac3`); editor smoke test fixed (`e9166e5`).                                                                                                                                                                      |
| 12-06   | `697056d` (timing), `bdf9275` (static)   | 2026-12-06 | Delta saves ([delta-saves-design.md](delta-saves-design.md)): each save is a small per-edit delta and the server compacts deltas into a new base; heads are format 3 (`71b2001` through `fb7a59a`, on by default in `789aaf2`). Reopening a board no longer re-versions every element (`b30c663`). Delta folds split below cognitive complexity 15 (`ff509f7`). Last core Sonar issues fixed (`bdf9275`). |

Every number below comes from a JSON file in [`metrics/`](metrics/). The file and the JSON path are named under each table. [`metrics/proof-summary-delta-2026-12-06.json`](metrics/proof-summary-delta-2026-12-06.json) lists every old-vs-12-06 comparison row with its source (291 rows), and `node scripts/proof/report-tables.mjs docs/rework/metrics/proof-summary-delta-2026-12-06.json` prints every row as a table straight from the file. Four rows are missing (`missing` in the file): Lighthouse "DOM size" for each page and preset, because the Lighthouse 13.6 results have no DOM-size audit value; the 11-29 summary missed the same four. The Web Vitals DOM-node counts in section 3 cover this. The summaries of round 1 ([`proof-summary-2026-11-28.json`](metrics/proof-summary-2026-11-28.json)), rounds 2 and 3 and the 11-29 final ([`proof-summary-final-2026-11-29.json`](metrics/proof-summary-final-2026-11-29.json)) are kept for the history.

```mermaid
flowchart LR
  A[aa5fa0b old core] --> S[git archive snapshots]
  B[697056d new core, timing] --> S
  C[bdf9275 new core, static] --> S
  R[e42fbc2 round 1, e9166e5 final] -. earlier files .-> S
  S --> Q[SonarQube 26.11 + TypeScript counter]
  S --> E[Firebase emulators + headless Chrome]
  E --> V[Web Vitals + Lighthouse]
  E --> T[Scenario timings]
  E --> X[Stability runs]
  W[working tree at 697056d] --> D[Real dev Firebase] --> V2[Web Vitals + Lighthouse, real network]
  D --> ST[Size, concurrency and rapid-edit stress]
  Q & V & T & X & V2 --> J[JSON in docs/rework/metrics/proof-*]
```

## 1. Stability: does everyone see the same board, and is it saved?

Two repeatable checks ran 10 times each on each core, on the emulators, each time on a new board ([`scripts/proof/stability.mjs`](../../scripts/proof/stability.mjs)):

- **Two-tab collaboration ("s7").** The owner shares the board ("anyone with the link can edit"). A second person opens it in a separate, signed-out browser. The owner draws 23 shapes. Pass: both tabs end with the same shapes, and a fresh browser opening the board loads exactly those shapes.
- **Three people at once.** The owner and two signed-out guests each draw 15 shapes at the same time, with random pauses. Pass: all 45 shapes are in all three tabs, the tabs agree, and a fresh browser loads the same 46 elements (45 plus the owner's first shape).

| Check (10 runs each)                                               | Old core                                  | Round 1     | 12-06       |
| ------------------------------------------------------------------ | ----------------------------------------- | ----------- | ----------- |
| Two-tab collaboration: runs failed                                 | 8 of 10 (7 failed, 1 crashed)             | 0 of 10     | 0 of 10     |
| Shapes that appeared in the guest's tab and then disappeared again | 9 across 7 runs (1–2 per run)             | 0           | 0           |
| Three people at once: runs failed                                  | 4 of 10                                   | 0 of 10     | 0 of 10     |
| Shapes missing in some tab at the end                              | 0                                         | 0           | 0           |
| Fresh browser loaded fewer shapes than the tabs showed             | 4 runs (it loaded 2, 40, 42 and 43 of 46) | 0 runs      | 0 runs      |

Sources: [`proof-stability-old-2026-11-28.json`](metrics/proof-stability-old-2026-11-28.json), [`proof-stability-new-2026-11-28.json`](metrics/proof-stability-new-2026-11-28.json) and [`proof-stability-new-delta-2026-12-06.json`](metrics/proof-stability-new-delta-2026-12-06.json), fields `s7.summary`, `s7.runs[].onlyInOwnerTab`, `converge.summary` and `converge.runs[].roundTrip`. The 11-29 final also failed 0 of 20 ([`proof-stability-new-final-2026-11-29.json`](metrics/proof-stability-new-final-2026-11-29.json)).

What the old core's failures look like to a user:

- **Two tabs:** the guest sees a shape the owner drew, and a moment later it is gone from the guest's screen. The owner's saved board is complete, so nothing is lost on the server; the guest is simply looking at a wrong picture until they reload. This is the same defect the original baseline recorded in 4 of 5 runs ([baseline-metrics.md](baseline-metrics.md), section 3.C). The one crash was the guest's tab never finishing loading the shared board within 2 minutes.
- **Three people:** all three people see all 46 shapes, but someone who opens the board fresh right afterwards first sees all of them and, a second later, only some of them (2 to 43 of 46). The check that opens the fresh browser is the same for both cores.

**Machine load.** The old-core run and round 1's new-core run overlapped another project's Android build: median CPU use was 77 % and 100 % (`machineLoad` in each file). The 12-06 new-core run had a quiet machine (median CPU 16 %, peak 43 %). The new core passed every run both under heavy load and on a quiet machine; these checks count failures, not milliseconds.

### Bugs found and fixed, and test results

|                                                      | Old core                                                                                                            | Round 1 (`e42fbc2`)                                                                                                                                                                                         | 12-06 (`697056d`, `bdf9275`)                                                                                                          |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Bugs fixed over the old core's lifetime (bug ledger) | 94 entries, 31 of them in collaboration and 25 in scenes and saving                                                 | —                                                                                                                                                                                                           | —                                                                                                                                     |
| Bugs found and fixed in the new core before release  | —                                                                                                                   | 20 fix commits (each can hold several fixes), listed by phase in [`proof-evidence-2026-11-28.json`](metrics/proof-evidence-2026-11-28.json)                                                                 | since round 1: one test bug (11-29) and two app bugs behind one symptom (reopening re-versioned every element, `b30c663`), below                     |
| Test suites on this machine                          | 79 run: 69 pass, 7 fail every time, 3 flaky (old-core baseline, [ci-and-test-baseline.md](ci-and-test-baseline.md)) | all green: unit 9/9, emulator end-to-end 23/23, client 77, wire 27, client-on-emulators 8/8, backend 92 + all phases; on real dev Firebase: end-to-end 24/24, security 777/777, server 142/142               | on real dev Firebase: browser end-to-end 25/25 and security matrix 975/975 at `bdf9275`, server 142/142 at `697056d`                  |

The two bug counts measure different things and are not a rate: the old core's 94 ledger entries were found by users and developers over its life; the new core's fixes were found by tests, a manual feature walk, stress runs and real-Firebase testing before release. Real-Firebase testing mattered: it found problems the emulators hide, for example that Cloud Storage rules may read only two Firestore documents (every board opened "View only" until `e625b70`), a way to claim someone else's project id (`e625b70`, `877d46e`), and on 2026-11-28 a lost save race that left editors permanently "blocked" under contention (`bcc55d6`) and a rules change that silently froze other people's live updates (reverted in `c25f1d6`).

**Bug found in the 11-29 round (test code, not the app).** A Sonar refactor in `caa06c2` wrapped a predicate in `tests/editor/browser-smoke.mjs` as `(message) => predicate(message)`, which dropped the index argument. The last MCP-bridge wait uses that index, so the step could never pass (9 of 10 steps). `e9166e5` passes the index again and makes a failed wait list what the bridge received; the smoke test then passed 10 of 10.

**Bugs fixed in the 12-06 round (app).** The dev stress run on 2026-11-30 found that reopening a board re-versioned almost every element (4,999 of 5,001 at 5,000 elements): the page froze for seconds and then saved the whole board again. Two causes, both fixed in `b30c663`: the base-plus-deltas fold put elements out of their fractional-index order, and a load guard took Excalidraw's own normalisation for a change (commit message of `b30c663`).

The real-dev suite results come from the run logs `.system_generated/deploy-p7/testdev.log` (end-to-end and security) and `.system_generated/deploy-p6/testdev.log` (server), kept locally, not in git.

## 2. Code quality and complexity (SonarQube)

SonarQube Community Build 26.11 (official zip, run locally) analysed the old core, round 1 and `bdf9275` with identical settings. Two scopes are reported, defined once in [`scripts/proof/scopes.mjs`](../../scripts/proof/scopes.mjs) and applied to every commit:

- **Whole app:** all production TypeScript/JavaScript under `apps/whiteboard/src`, `functions/src`, `packages/storage/src` and `packages/mcp/src`. Tests, generated code (`functions/lib`, `dist`), `node_modules` and `.d.ts` files are excluded.
- **Board core:** the code that loads, saves, merges, syncs live, keeps versions of and shares board content, client and server: the editor route and `features/editor`, `features/board-core`, scenes, history, collaboration, assets, the sharing and workspace scene-sync files, and the Cloud Functions `board-*`, `scene-*` and `v2/*`. The same patterns are applied to every commit, so the old core's scene/history/collaboration modules and v1 functions are in the old scope, and their replacements are in the new one.
- **Tests** were scanned as a third project and are reported separately below.

Two profiles were run. The server's default profile, "Sonar way core" (199 rules), focuses on bugs and vulnerabilities and has no complexity rule. "Sonar way extended" (252 TypeScript rules) is the closest to the classic "Sonar way" and includes the cognitive-complexity rule (S3776). Size and complexity are the same in both; the tables give the extended profile, with the default profile's bug, vulnerability and rating rows added.

### Board core

| Measure                                                      | Old core         | Round 1        | 12-06 (`bdf9275`) | 12-06 vs old |
| ------------------------------------------------------------ | ---------------- | -------------- | ----------------- | ------------ |
| Lines of code                                                | 16,159           | 11,889         | 15,107            | −7 %         |
| Cyclomatic complexity, total                                 | 6,477            | 4,035          | 5,013             | −23 %        |
| Cognitive complexity, total                                  | 5,198            | 2,912          | 2,613             | −50 %        |
| Functions above cognitive complexity 15                      | 55               | 29             | 0                 | −100 %       |
| Duplicated lines                                             | 1.2 %            | 0.5 %          | 0.7 %             | −42 %        |
| Code smells                                                  | 89               | 61             | 0                 | −100 %       |
| Technical debt (SonarQube estimate)                          | 1,735 min (29 h) | 605 min (10 h) | 0 min             | −100 %       |
| Vulnerabilities                                              | 10               | 3              | 0                 | −100 %       |
| Bugs, extended profile                                       | 10               | **12**         | 0                 | −100 %       |
| Bugs, default profile                                        | 9                | **11**         | 0                 | −100 %       |
| Security hotspots                                            | 0                | 0              | 0                 | same         |
| Ratings, extended (maintainability / reliability / security) | A / D / C        | A / D / C      | A / A / A         | better       |
| Ratings, default profile                                     | A / D / C        | A / D / C      | A / A / A         | better       |

### Whole app

| Measure                                                      | Old core         | Round 1          | 12-06 (`bdf9275`) | 12-06 vs old |
| ------------------------------------------------------------ | ---------------- | ---------------- | ----------------- | ------------ |
| Lines of code                                                | 28,197           | 24,382           | **28,350**        | **+1 %**     |
| Cyclomatic complexity, total                                 | 9,970            | 7,653            | 8,732             | −12 %        |
| Cognitive complexity, total                                  | 7,734            | 5,478            | 4,604             | −41 %        |
| Functions above cognitive complexity 15                      | 81               | 56               | 0                 | −100 %       |
| Duplicated lines                                             | 1.7 %            | 1.2 %            | 1.0 %             | −41 %        |
| Code smells                                                  | 156              | 135              | 8                 | −95 %        |
| Technical debt                                               | 2,476 min (41 h) | 1,344 min (22 h) | 40 min            | −98 %        |
| Vulnerabilities                                              | 13               | 7                | 0                 | −100 %       |
| Bugs, extended profile                                       | 12               | **14**           | 0                 | −100 %       |
| Bugs, default profile                                        | 11               | **13**           | 0                 | −100 %       |
| Ratings, extended (maintainability / reliability / security) | A / D / C        | A / D / C        | A / A / A         | better       |
| Ratings, default profile                                     | A / D / C        | A / D / C        | A / A / A         | better       |

Sources: [`proof-sonar-old-2026-11-28.json`](metrics/proof-sonar-old-2026-11-28.json), [`proof-sonar-new-2026-11-28.json`](metrics/proof-sonar-new-2026-11-28.json) and [`proof-sonar-new-delta-2026-12-06.json`](metrics/proof-sonar-new-delta-2026-12-06.json), `projects.proof-<old|new|new-delta>-<core|whole>[-ext].measures` (exported from the SonarQube Web API; issue counts by rule are under `issues.facets.rules` in the same files). Also in the summary files, groups `sonar-extended-*` and `sonar-default-*`.

What sits behind the numbers:

- **Bugs.** Round 1's bugs (mostly S2871, `sort()` without a compare function, and S9383, unhandled promises) are gone. The last one, S1082 in the 11-29 scan (the clickable board name in the board header had a mouse handler without a keyboard handler), is fixed in `bdf9275`: the name is now a button.
- **Ratings.** Security went from C to A because the vulnerabilities (mostly S2245, `Math.random()`) are gone. Reliability is A in both profiles for both scopes (11-29: B in the extended profile). In SonarQube's newer MQR rating, which also counts code smells with a reliability impact, reliability is A for the board core and C for the whole app (old core D for both).
- **Size since 11-29.** Delta saves added code: the board core grew from 13,768 to 15,107 lines and its cognitive complexity from 2,309 to 2,613 ([`proof-sonar-new-final-2026-11-29.json`](metrics/proof-sonar-new-final-2026-11-29.json)). It is still 7 % smaller than the old core, but the whole app is now 1 % larger (28,350 vs 28,197 lines).
- **More, smaller files.** The board core has 124 files instead of 45. The old core kept most of its logic in a few very large files (the editor route alone was 3,770 lines). File count is not counted as better or worse.

**Whole-app findings left on purpose** (extended profile, 8 issues, from `issues.facets.rules` of `proof-new-delta-whole-ext`). They were left because fixing them would change behaviour or the user interface (`d0fa98a`):

| Rule  | Count | What it is                                     |
| ----- | ----- | ---------------------------------------------- |
| S9379 | 4     | `autoFocus` in dialogs                         |
| S6847 | 2     | handlers on non-interactive elements           |
| S6825 | 1     | `aria-hidden` on the drawing canvas            |
| S6772 | 1     | JSX spacing in `project-actions`               |

The board core holds none of them. The default profile reports 5 in the whole app (S9379 ×4, S6825) and none in the board core. Since 11-29, the board-header findings (S1082, S6848), the `charCodeAt` findings (S7758 ×3) and the `async` MCP connect (S7503) are fixed. One line is marked `// NOSONAR (S7758)` on purpose: the anonymous-avatar hash in `features/collaboration/anonymous-user.ts` keeps UTF-16 code units, because code points would give users with non-ASCII ids a different avatar than before.

### Cross-check with a second tool

The measuring scripts also count size and complexity with the TypeScript compiler, independently of SonarQube ([`scripts/proof/code-metrics.mjs`](../../scripts/proof/code-metrics.mjs)):

| Board core                                 | Old core | Round 1 | 12-06 (`bdf9275`) |
| ------------------------------------------ | -------- | ------- | ----------------- |
| Code lines                                 | 16,101   | 11,832  | 15,053            |
| Cyclomatic complexity, total               | 6,594    | 4,119   | 5,104             |
| Complexity of the most complex function    | 213      | 69      | 24                |
| Functions with complexity above 20         | 59       | 20      | 2                 |
| Functions with complexity above 50         | 16       | 1       | 0                 |
| Complexity of 95 % of functions is at most | 19       | 11      | 7                 |

Sources: [`proof-code-old-2026-11-28.json`](metrics/proof-code-old-2026-11-28.json), [`proof-code-new-2026-11-28.json`](metrics/proof-code-new-2026-11-28.json) and [`proof-code-new-delta-2026-12-06.json`](metrics/proof-code-new-delta-2026-12-06.json), field `core`. The two tools agree within 2 %. For the whole app, the most complex function fell from 213 to 35 and functions above 20 from 81 to 4 (field `whole`).

### Tests

| Test code (extended profile)            | Old core | Round 1 | 12-06 (`bdf9275`) |
| --------------------------------------- | -------- | ------- | ----------------- |
| Lines of code                           | 24,918   | 29,608  | 34,059            |
| Bugs                                    | 80       | **321** | 10                |
| Vulnerabilities                         | 25       | **48**  | 8                 |
| Code smells                             | 457      | 358     | 370               |
| Functions above cognitive complexity 15 | 3        | **12**  | **10**            |

Source: `projects.proof-<old|new|new-delta>-tests-ext` in the three Sonar files. Tests are not shipped. The 11-29 scan had 30,658 lines, 5 bugs, 8 vulnerabilities, 363 code smells and 10 complex functions; the tests grew by about 3,400 lines since then.

The test cleanup in `56bc029` took the bugs and vulnerabilities down without changing what the tests check. What is left, and why:

- **10 bugs**, all S2871 (`sort()` without a compare function). The 5 S9383 bugs of the 11-29 scan are gone.
- **8 vulnerabilities**, kept on purpose: tools started by name from `PATH` (S4036 ×4), plain `http` addresses used as test inputs (S5332 ×2), and SHA-1 (S4790 ×2), which the Excalidraw file format requires.
- **Code smells:** 284 of the 370 are S6859 (imports by absolute path; the old tests had 425). The 5 S8786 findings (regular expressions that can backtrack) are the old email regexes kept verbatim as the reference a fuzz test compares against.
- **Complexity:** 10 test functions are above cognitive complexity 15, 6 of them in the real-dev test helpers under `tests/v2-dev/` (`issues.cognitiveHotspots` in the same project).

## 3. Speed

Each repeat uses a brand-new browser profile, so nothing is cached. Numbers are medians. A check before each run waited for the machine to be idle (CPU below 25 % for 10 s), and the CPU use during each run is recorded as `machineLoad` and `machineCpuBusyPct` in each file.

Every 12-06 timing run had a quiet machine at full CPU speed. The idle check read 8–21 % before each of the five timing steps (`.system_generated/proof-p2-delta-idle-gate.log`, kept locally). During the runs, median CPU was 7–8 % for Web Vitals and Lighthouse (both cores), 9–20 % per scenario (both cores), and 7 % for the real-dev run.

### Saving and opening (measure harness, emulators, 7 repeats)

The harness from the original baseline ([baseline-metrics.md](baseline-metrics.md)) was run on both cores on each day. Round 1 used 3 repeats; the 11-29 and 12-06 runs used 7.

| Scenario                                   | Old core 11-28       | Round 1           | Old core 12-06       | 12-06             | 12-06 vs old 12-06 |
| ------------------------------------------ | -------------------- | ----------------- | -------------------- | ----------------- | ------------------ |
| Draw one shape → "Synced"                  | 3,407 ms             | 474 ms            | 3,519 ms             | 460 ms            | 7.7× faster        |
| Cloud Function calls per small edit        | 22                   | 0                 | 13                   | 0                 | —                  |
| Firestore documents created per small edit | 26                   | 0                 | 30                   | 1                 | 30× fewer          |
| Upload per small edit                      | 12 KB                | 2 KB              | 13 KB                | 0.9 KB            | 14× less           |
| 50 edits in 10 s, last edit → "Synced"     | 3,230 ms             | 1,088 ms          | 3,391 ms             | 1,087 ms          | 3.1× faster        |
| New board, first shape → "Synced"          | 9,481 ms             | 505 ms            | 9,482 ms             | 489 ms            | 19× faster         |
| New board: click "Create" → canvas ready   | 522 ms               | **849 ms**        | 592 ms               | 462 ms            | 22 % faster        |
| Open a 300-element board, cold             | 1,504 ms             | 653 ms            | 1,536 ms             | 650 ms            | 58 % faster        |
| Reload it (warm)                           | 963 ms               | 431 ms            | 1,051 ms             | 469 ms            | 55 % faster        |
| Save 5,000 elements + 5 images             | 13.6 s               | 654 ms            | 12.1 s               | 623 ms            | 19× faster         |
| Upload for that save                       | 9.90 MB              | 931 KB            | 9.90 MB              | 969 KB            | 10× less           |
| Open the 5,000-element board, cold         | 2,929 ms             | 1,872 ms          | 3,157 ms             | 1,636 ms          | 48 % faster        |
| History: open / preview newest / restore   | 178 / 595 / 1,051 ms | 73 / 178 / 257 ms | 160 / 608 / 1,036 ms | 74 / 174 / 294 ms | 2.2–3.5× faster    |
| Initial page load (JavaScript + CSS, gzip) | 879 KB               | 877 KB            | 879 KB               | **942 KB**        | **+62 KB**         |

Sources: round 1: [`proof-old-2026-11-28.json`](metrics/proof-old-2026-11-28.json) and [`proof-new-2026-11-28.json`](metrics/proof-new-2026-11-28.json); 12-06: [`proof-old-delta-2026-12-06.json`](metrics/proof-old-delta-2026-12-06.json) and [`proof-new-delta-2026-12-06.json`](metrics/proof-new-delta-2026-12-06.json); `runtime.results.*.median`, `runtime.results.s8_storage_growth.singleEdit_perSave.firestoreDocsCreated` and `static.bundle.totals.initialLoad.gzip`. Every row is also in the summary files, group `scenarios`. All round-trip correctness checks pass on the new core. On the old core the two-tab check failed on both days: on 11-28 the guest tab was missing 1 of 64 shapes, and on 12-06 1 of 144, a shape it had shown and then lost (`runtime.results.s7_collab.roundTrip`).

**The one new document per edit is the delta.** With delta saves, a small edit writes one small delta document (727 bytes in `sceneHeads/deltas`; `runtime.results.s3_single_edit.median.storage.firestore`) instead of a new scene object; the server folds deltas into a new base at compaction. Round 1 wrote no document per edit but uploaded a whole scene object each time (2 KB here, more on bigger boards).

**Harness change for the history scenario.** With delta saves, cloud versions are written only at compactions, so a board with a few small edits can list no cloud version to restore. Scenario S6 now forces one compaction (by leaving an old, empty delta, not timed) when a delta-saving board lists no cloud version (`2a5a047`, [`scripts/measure/runtime/scenarios/s6-history.mjs`](../../scripts/measure/runtime/scenarios/s6-history.mjs)). The old core saves full scenes and lists versions on its own, so its runs are unaffected.

**How much to trust these timings.** The 12-06 pair had a quiet machine: CPU use during the scenarios was 9–20 % for the old core and 9–19 % for the new one, similar to round 1 (12–24 %). The 11-29 final rerun did not ([`proof-old-final2-2026-11-29.json`](metrics/proof-old-final2-2026-11-29.json), [`proof-new-final2-2026-11-29.json`](metrics/proof-new-final2-2026-11-29.json); 25–96 %).

| Same scenario, different runs     | Round 1 (11-28) old → new | Round 3 (11-29) old → new | Final rerun (11-29) old → new | 12-06 old → new  |
| --------------------------------- | ------------------------- | ------------------------- | ----------------------------- | ---------------- |
| Create → canvas ready             | 522 → 849 ms              | 568 → 464 ms              | 754 → **988 ms**              | 592 → 462 ms     |
| Open 300 elements, cold           | 1,504 → 653 ms            | 1,465 → 643 ms            | 1,655 → 1,184 ms              | 1,536 → 650 ms   |
| Draw one shape → "Synced"         | 3,407 → 474 ms            | 3,573 → 481 ms            | 6,677 → 473 ms                | 3,519 → 460 ms   |
| CPU busy during those scenarios   | 12–24 %                   | 10–25 %                   | 25–89 %                       | 11–20 %          |

Sources: `proof-<old|new>-2026-11-28.json`, `proof-<old|new>-r3-2026-11-29.json`, `proof-<old|new>-final2-2026-11-29.json`, `proof-<old|new>-delta-2026-12-06.json`, `runtime.results.<s1_create|s2_open|s3_single_edit>.median` and `.machineCpuBusyPct`.

What this shows:

- **Saving does not depend on machine state; opening and creating do.** The new core's single-edit save is 460–481 ms in every run. The old core's ranges from 3.4 to 6.7 s; on the quiet 12-06 machine it is 3.5 s, so 7–8× is the fair figure and the 11-29 rerun's 14× was inflated by load. The same applies to the 5,000-element save (12.1 to 36.3 s on the old core).
- **Cold open on a quiet machine is about 650 ms**, the same as in rounds 1 and 3. The 11-29 rerun's 1,184 ms came from the busy machine, as that version of this report suspected.
- **Creating a board is faster than on the old core again** (462 vs 592 ms). The 11-29 rerun's 988 ms was the only run where it was slower.
- **Opening the 5,000-element board** took 1.6 s (new) vs 3.2 s (old); on the busy 11-29 machine both took about 7.5 s.

### Web Vitals with real interactions (emulators, 7 repeats per page)

The [web-vitals](https://github.com/GoogleChrome/web-vitals) library was injected into each page before any app code ran. After the page loaded, the script used the app with real mouse and keyboard input: on the board, it drew three shapes, selected, typed text, and opened and closed the Share and History dialogs; on the workspace, it typed in the search box and opened the "New board" dialog. The board has 301 elements.

| Board page                                            | Old core 11-28  | Round 1         | Old core 12-06  | 12-06           | 12-06 vs old 12-06 |
| ----------------------------------------------------- | --------------- | --------------- | --------------- | --------------- | ------------------ |
| Ready (all 301 elements on screen)                    | 1,590 ms        | 714 ms          | 1,587 ms        | 603 ms          | 2.6× faster        |
| LCP                                                   | 1,608 ms        | 732 ms          | 1,604 ms        | 612 ms          | 2.6× faster        |
| FCP (first paint of anything)                         | 172 ms          | **264 ms**      | 164 ms          | 60 ms           | −63 %              |
| Total Blocking Time during load                       | 164 ms          | 134 ms          | 147 ms          | 90 ms           | −39 %              |
| Data downloaded from the backend during load          | 232 KB          | 28 KB           | 232 KB          | 61 KB           | 3.8× less          |
| JS heap after interactions (after garbage collection) | 25.1 MB         | 21.6 MB         | 25.1 MB         | 15.2 MB         | −39 %              |
| INP over all interactions                             | 64 ms           | **656 ms**      | 656 ms          | 40 ms           | −94 %              |
| Slowest Share-dialog interaction                      | 48 ms           | **656 ms**      | 656 ms          | 32 ms           | −95 %              |
| Slowest History-dialog interaction                    | 32 ms           | **88 ms**       | 32 ms           | 32 ms           | same               |
| Slowest draw / select / type interaction              | 32 / 40 / 64 ms | 32 / 32 / 40 ms | 32 / 40 / 48 ms | 32 / 32 / 40 ms | same / −8 / −8 ms  |
| TTFB (local server)                                   | 3 ms            | 2 ms            | 3 ms            | 3 ms            | same               |
| CLS                                                   | 0.000           | 0.000           | 0.000           | 0.000           | same               |

| Workspace page                      | Old core 11-28 | Round 1        | Old core 12-06 | 12-06          | 12-06 vs old 12-06 |
| ----------------------------------- | -------------- | -------------- | -------------- | -------------- | ------------------ |
| Ready                               | 352 ms         | 324 ms         | 315 ms         | **332 ms**     | **+17 ms**         |
| LCP                                 | 384 ms         | 344 ms         | 340 ms         | 204 ms         | −40 %              |
| FCP                                 | 196 ms         | 176 ms         | 156 ms         | 60 ms          | −62 %              |
| INP                                 | 32 ms          | **40 ms**      | 32 ms          | 32 ms          | same               |
| CLS                                 | 0.069          | 0.069          | 0.069          | 0              | −100 %             |
| DOM nodes after load                | 278            | **2,508**      | 278            | 268            | −4 %               |
| Backend requests during load        | 13             | **19**         | 13             | 13             | same               |
| Backend data during load            | 9 KB           | **31 KB**      | 9 KB           | **30 KB**      | **+21 KB**         |
| App assets downloaded               | 891 KB         | 885 KB         | 891 KB         | **952 KB**     | **+7 %**           |
| JS heap after load                  | 8.4 MB         | **9.5 MB**     | 8.4 MB         | 7.6 MB         | −10 %              |
| TTFB (local server)                 | 3 ms           | 3 ms           | 2.5 ms         | **2.8 ms**     | **+0.3 ms**        |

Sources: [`proof-vitals-old-2026-11-28.json`](metrics/proof-vitals-old-2026-11-28.json), [`proof-vitals-new-2026-11-28.json`](metrics/proof-vitals-new-2026-11-28.json), [`proof-vitals-old-delta-2026-12-06.json`](metrics/proof-vitals-old-delta-2026-12-06.json) and [`proof-vitals-new-delta-2026-12-06.json`](metrics/proof-vitals-new-delta-2026-12-06.json), `vitals.<board|workspace>.median.*.median`; every repeat is under `vitals.*.runs`. Also in the summary files, groups `vitals-board` and `vitals-workspace`.

**The INP fix.** In round 1, pressing Escape to close the Share dialog took 656–664 ms in every run, because closing it re-rendered the whole editor. `afb0297` memoizes the canvas component on the fields it shows and runs the dialog close as a React transition. Closing Share now takes 32 ms in all 7 runs, and the board's INP is 40 ms.

**The old core's INP moves between days.** The old core has the same slow Share-dialog close in some runs: 1 of 7 on 11-28, 3 of 7 on 11-29 and 5 of 7 on 12-06 (`vitals.board.runs[].interact.inpMs`). Its median is therefore 56–64 ms on the earlier days and 656 ms on 12-06. The fair reading is that the new core's 40 ms is a little below the old core's normal 56–64 ms, not 94 % better.

**First paint and the workspace.** `afb0297` also makes `index.html` paint a static loader (and the workspace header for returning users) before any app code runs, which is why FCP is 60 ms on both pages. The workspace thumbnails became one canvas each (2,508 → 268 DOM nodes), and the list waits for the first server copy, so its layout no longer shifts (CLS 0).

**Backend data during load rose since 11-29**: board 31 → 61 KB and workspace 17 → 30 KB (workspace requests 11 → 13; [`proof-vitals-new-final-2026-11-29.json`](metrics/proof-vitals-new-final-2026-11-29.json)). Delta saves came in between. The script records only totals, so this report does not break it down. The board still downloads 3.8× less than the old core; the workspace downloads 3.3× more.

### Lighthouse (emulators, 5 runs per page and preset)

Lighthouse 13.6 measured the cold load of each page in a fresh browser profile, with the user already signed in. "Desktop" uses no throttling; "mobile" simulates a mid-range phone on a slow 4G connection.

| Page, preset: measure                      | Old core 11-28   | Round 1              | Old core 12-06   | 12-06          |
| ------------------------------------------ | ---------------- | -------------------- | ---------------- | -------------- |
| Workspace, desktop: score                  | 96               | 97                   | 96               | 98             |
| Workspace, desktop: FCP / LCP              | 595 / 1,320 ms   | **751** / 1,230 ms   | 592 / 1,317 ms   | 251 / 1,065 ms |
| Workspace, desktop: TBT                    | 0 ms             | **6 ms**             | 0 ms             | 0 ms           |
| Board, desktop: score                      | 74               | 84                   | 81               | 87             |
| Board, desktop: FCP / LCP                  | 570 / 2,343 ms   | **749** / 1,700 ms   | 566 / 2,310 ms   | 247 / 1,470 ms |
| Board, desktop: TBT                        | 308 ms           | 237 ms               | 198 ms           | **220 ms**     |
| Board, desktop: time to interactive        | 2,473 ms         | **2,703 ms**         | 2,400 ms         | **2,682 ms**   |
| Workspace, mobile: score                   | 61               | 61                   | 70               | 99             |
| Workspace, mobile: FCP / LCP               | 2,822 / 8,252 ms | **3,842** / 7,569 ms | 2,789 / 8,305 ms | 912 / 912 ms   |
| Workspace, mobile: TBT                     | 385 ms           | 241 ms               | 53 ms            | **98 ms**      |
| Board, mobile: score                       | 63               | **57**               | 67               | 79             |
| Board, mobile: FCP (= LCP)                 | 2,717 ms         | **3,846 ms**         | 2,781 ms         | 907 ms         |
| Board, mobile: TBT                         | 1,260 ms         | 736 ms               | 860 ms           | 678 ms         |
| Board, mobile: time to interactive         | 13.2 s           | **14.8 s**           | 12.2 s           | **14.6 s**     |
| Workspace, both presets: unused JavaScript | 555 KB           | 532 KB               | 555 KB           | **1.02 MB**    |

Source: `lighthouse.<page>-<preset>.median` in the same four files (summary groups `lighthouse-*`); full Lighthouse reports are kept locally under `.system_generated/proof/lhr/` (not in git).

What this shows:

- **Every score is up**, and first paint is 2–3× earlier than on the old core. The static loader is what Lighthouse paints first, and on the mobile board page its LCP is that same element, because a drawing canvas does not count for LCP. Board LCP is therefore a weak measure for this app; the "Ready" time in the Web Vitals table is the one that matters.
- **Board mobile TBT is now lower than the old core's** (678 vs 860 ms). In the 11-29 pair it was higher (1,356 vs 1,157 ms). The old core's own value also moved between days (1,260, 1,157 and 860 ms), so part of the change is the machine.
- **The board page is still interactive later.** Mobile time to interactive is 14.6 vs 12.2 s, and on desktop TBT is 220 vs 198 ms and time to interactive 2,682 vs 2,400 ms; desktop JavaScript boot-up takes 1,080 vs 1,015 ms (`audits.bootup-time`). On the board page the new core transfers 20 % fewer bytes (2.35 vs 2.93 MB).
- **The workspace loads more JavaScript.** Its unused JavaScript nearly doubled because the workspace thumbnail renderer loads Excalidraw, and its total byte weight is 12 % higher. Its mobile TBT is 98 vs 53 ms. Its desktop LCP is 1,065 ms, up from 256 ms on 11-29 ([`proof-vitals-new-final-2026-11-29.json`](metrics/proof-vitals-new-final-2026-11-29.json)) but still below the old core's 1,317 ms.

### New core on real Firebase (dev project, real network)

The old core cannot run on the dev project any more, so this section has the new core only. The Web Vitals run used the same scripts against the dev Firebase project, a `coretest-` test user, and 5 Web Vitals repeats and 3 Lighthouse runs per page and preset.

| Measure (median)                         | Workspace, round 1          | Workspace, 12-06            | Board, round 1                       | Board, 12-06                 |
| ---------------------------------------- | --------------------------- | --------------------------- | ------------------------------------ | ---------------------------- |
| Ready                                    | 1,922 ms                    | 2,990 ms                    | 2,559 ms                             | 3,866 ms                     |
| FCP / LCP                                | 176 / 844 ms                | 68 / 168 ms                 | 200 / 2,568 ms                       | 60 / 3,880 ms                |
| Total Blocking Time during load          | 0 ms                        | 0 ms                        | 70 ms                                | 74 ms                        |
| INP                                      | 48 ms                       | 32 ms                       | 672 ms (Share dialog)                | 48 ms                        |
| Backend requests / data during load      | 7 / 2 KB                    | 7 / 3 KB                    | 24 / 14 KB                           | 25 / 19 KB                   |
| JS heap after interactions               | 10.4 MB                     | 8.5 MB                      | 21.6 MB                              | 16.0 MB                      |
| Lighthouse desktop: score, LCP, TBT, CLS | 91, 1,732 ms, 0 ms, 0.076   | 98, 1,077 ms, 0 ms, 0       | 85, 2,207 ms, 139 ms, 0.000          | 82, 2,161 ms, 156 ms, 0.000  |
| Lighthouse mobile: score, LCP, TBT, CLS  | 57, 8,663 ms, 144 ms, 0.140 | 96, 911 ms, 74 ms, 0        | 60, 3,845 ms, 573 ms, 0.000          | 82, 905 ms, 457 ms, 0        |
| Machine CPU busy, median / max           | 7 % / 34 %                  | 7 % / 31 %                  | 7 % / 34 %                           | 7 % / 31 %                   |

Sources: [`proof-vitals-new-dev-2026-11-28.json`](metrics/proof-vitals-new-dev-2026-11-28.json) and [`proof-vitals-new-delta-dev-2026-12-06.json`](metrics/proof-vitals-new-delta-dev-2026-12-06.json), `vitals.*.median`, `lighthouse.*.median` and `machineLoad`. The 11-29 run (busy machine, median CPU 24 %) is in [`proof-vitals-new-final-dev-2026-11-29.json`](metrics/proof-vitals-new-final-dev-2026-11-29.json). The script builds this run from the working tree; the file records `697056d` with 9 changed files, which were only this round's new metrics files (`.system_generated/proof-p2-delta-devtree-status.txt`).

What carries over: the Share-dialog INP is gone on real Firebase too (672 → 48 ms; the slowest Share close is 32 ms), the workspace no longer shifts its layout while the board list arrives (CLS 0.076 → 0 on desktop and 0.140 → 0 on mobile), and every Lighthouse score except board desktop is up.

**Real-dev load is slower than in round 1.** Ready is 3.0 vs 1.9 s on the workspace and 3.9 vs 2.6 s on the board. Both runs had an equally quiet machine (median CPU 7 %) and spent the same script time on the board load (`scriptDurationSLoad` 0.34 vs 0.35 s), so the extra time is spent waiting on the network or the backend, not on the processor. Board desktop Lighthouse is also slightly worse than in round 1 (score 82 vs 85, TBT 156 vs 139 ms). The script does not break the wait down.

**Stress on real dev.** A separate script ([`tests/v2-dev/core-stress.mjs`](../../tests/v2-dev/core-stress.mjs)) ran the 12-06 code against the dev project with delta saves on:

| Real-dev stress, 2026-12-06 (`697056d`)                       | Result                                                                                                  |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Cold open until every element shows: 300 / 5,000 / 50,000     | 4.6 s / 6.3 s / 12.3 s                                                                                  |
| Longest main-thread task during that open: 5,000 / 50,000     | 1.4 s / 2.8 s                                                                                           |
| 5 editors for 60 s                                            | converged 1 s after editing stopped; 0 lost, 0 resurrected, 0 wrong position; no commit or delta errors; 97 saves/min |
| 10 editors for 60 s                                           | the same; 157 saves/min                                                                                 |
| One person editing fast (4 patterns, 60 s each)               | 19–30 saves/min, 0.3–1.2 KB per save, about 1 head write/min, 0 conflicts                                |

With several editors on the same shapes, some live-room writes lose a compare-and-swap race to a newer write of the same element by another editor (53 of 598 with 5 editors, 147 of 1,108 with 10; `counters.roomWriteLost` / `.roomWrite`). That is the design (last writer wins per element); none failed (`roomWriteFail` 0) and the end state lost nothing.

Sources (kept locally, not in git): `.system_generated/proof-delta2/stress/core-size-2026-12-06T07-21-29-367Z.json` (`result[].coldOpen.elementsMs`, `.coldOpen.longtasks.maxMs`), `core-concurrency-…json` (`result.<0|1>.convergedAfterS`, `.correctness`, `.commitErrors`, `.counters.deltaError`, `.savesPerMin`), `core-rapid-…json` (`result[].savesPerMin`, `.bytesPerSave`, `.headWritesPerMin`, `.conflicts`) and `run.log` in the same folder. No page errors were recorded.

Earlier dev runs of the delta-saves work, before the reopen fix `b30c663` (2026-11-30, early morning), opened 5,000 elements in 19.7 s and 50,000 in 51.3 s; with delta saves switched off, 5,000 took 13.8 s (`.system_generated/stress-p4/` and `stress-p4-off/`, `result[].coldOpen.elementsMs`). An earlier size-only run on 12-06 (`.system_generated/stress-p6/`, 11:36 local time) measured 12.5 s and 28.7 s for 5,000 and 50,000 elements. It ran while local containers were still loading the machine (they were stopped before the measured round): its main-thread long tasks during the open were 2.3–3× those of the run above (`result[].coldOpen.longtasks.totalMs` 7.6 vs 3.3 s at 5,000, 19.5 vs 6.4 s at 50,000). Still, read the open times above as one run, not a settled value.

## 4. Where the new core is not better, and other caveats

**Not better, or worse:**

- **Board page time to interactive (Lighthouse)** is later: 14.6 vs 12.2 s on mobile and 2,682 vs 2,400 ms on desktop. On desktop, TBT is 220 vs 198 ms, JavaScript boot-up 1,080 vs 1,015 ms and main-thread work 1,982 vs 1,949 ms. Board mobile TBT is no longer worse (678 vs 860 ms).
- **The workspace page** loads nearly twice the unused JavaScript (1.02 MB vs 555 KB), 7 % more app assets (952 vs 891 KB) and 12 % more bytes in Lighthouse, because the thumbnail renderer loads Excalidraw. It downloads 30 vs 9 KB of backend data on load (17 KB on 11-29), is ready 17 ms later (332 vs 315 ms), and its mobile Lighthouse TBT is 98 vs 53 ms. Desktop main-thread work is 665 vs 603 ms and mobile JavaScript boot-up 1,282 vs 1,255 ms.
- **Initial page load** (JavaScript and CSS, gzip) is 62 KB larger: 942 vs 879 KB. All JavaScript together is 2.94 vs 2.93 MB.
- **Small differences on the board page:** unused JavaScript 527 vs 503 KB, DOM nodes after load 1,074 vs 1,064, app assets 2,304 vs 2,298 KB. Workspace TTFB is 0.3 ms higher on the local server (2.8 vs 2.5 ms).
- **Whole-app size.** The whole app is 1 % larger than the old core (28,350 vs 28,197 lines; the TypeScript counter says 28,281 vs 28,104), because the board core grew by about 1,300 lines since 11-29, when delta saves were added. The board core alone is still 7 % smaller.
- **Real-dev load is slower than in round 1** (Ready 3.0 vs 1.9 s on the workspace, 3.9 vs 2.6 s on the board) on an equally quiet machine. There is no old-core value to compare with on real Firebase.
- **SonarQube leftovers.** The whole app keeps 8 extended-profile findings (5 in the default profile) left on purpose and one `NOSONAR` line (section 2); the board core has none. Test code is 37 % larger than the old core's and keeps 10 bugs (S2871), 8 vulnerabilities kept for the reasons in section 2, and 10 functions above cognitive complexity 15 (old tests: 3).
- **Known limits of the new core on real Firebase.** Round 1's testing ([`proof-evidence-2026-11-28.json`](metrics/proof-evidence-2026-11-28.json), `newCore.knownLimits`) set a 2.5 s target for a board's cold open; it is still not met (300 elements: 3.9 s in the Web Vitals run, 4.6 s in the stress run). Opening a 50,000-element board takes 12.3 s and still blocks the screen for up to 2.8 s at a time (round 1: about 3 s). The other limit round 1 recorded, about 21 saves per minute per board with 10 editors, is gone with delta saves: 157 saves per minute with 10 editors, nothing lost.

**About the measurements:**

- **Emulators, not production.** Side-by-side numbers come from the local Firebase emulators, which have no network delay and run every Cloud Function on the laptop. They compare the two cores fairly but are not production latencies; the real-dev section shows the new core on real Firebase. The old core can no longer run against real Firebase.
- **One machine, quiet this time.** Every 12-06 run had a quiet machine (section 3). The 11-29 round did not for its scenario timings and its real-dev run, which is why some of its numbers differ from this round's.
- **Two commits for the 12-06 column.** Timing runs measured `697056d`; SonarQube and the code metrics measured `bdf9275`. The app code differs only in the three small changes listed in "What was compared".
- **The old core was measured on each day.** Its numbers differ between days (for example board mobile Lighthouse score 63, 64 and 67, board mobile TBT 1,260, 1,157 and 860 ms, board INP 64, 56 and 656 ms, Cloud Function calls per edit 22 vs 13). Each new-core value is compared with the old-core value from the same day.
- **Test build.** The measured app is the minified production build with one flag forced on (`import.meta.env.DEV`) so the scripts can read the scene; about five code branches differ from the shipped build, the same for both cores.
- **Lighthouse warnings.** Every Lighthouse run warns that the page "loaded too slowly to finish": Firestore keeps a connection open, so the network never goes quiet. The metrics are still computed from the trace; this affects both cores the same way.
- **Generated content.** Boards are filled with simple generated shapes, not real drawings.
- **Collaboration latency** ("edit visible in the other tab") is not compared: the new core sends a shape to other people while it is still being drawn, so the old definition (from mouse release) gives negative numbers.
- **Old-core numbers from earlier reports** ([final-report.md](final-report.md), 2026-11-22/27) differ slightly from this report's because the machine was busier then.
- **Other files in [`metrics/`](metrics/).** `proof-*-final-*` and `proof-*-final2-*` are the previous round (11-29, commit `e9166e5`): `final` is its first scenario pass and `final2` the rerun. `proof-*-r2-*` and `proof-*-r3-*` are rounds 2 and 3; `proof-vitals-trackr-*` are the Lighthouse runs behind `9cd3ac3`; `proof-*-new-head-*` are from a phase-1 run on an intermediate commit (`bf120a0`). None of them feed the 12-06 tables except where named.

## How to reproduce

Everything runs from the repository root on Windows or Linux with Node 22, pnpm, Chrome and Java 21+ (for the emulators). The measuring scripts never check out a commit; they extract it with `git archive`. The old core's SonarQube, code-metric and stability results are reused from round 1 (`--old-static old`; produced by `sonar.mjs scan --label old --ref aa5fa0b`, `code-metrics.mjs --label old --ref aa5fa0b` and `stability.mjs --label old --ref aa5fa0b --s7-runs 10 --converge-runs 10`); everything else was measured again on 12-06.

```powershell
node scripts/proof/setup-tools.mjs                       # Lighthouse, web-vitals, SonarQube and scanner (SHA-256 checked)
node scripts/proof/code-metrics.mjs --label new-delta --ref bdf9275
node scripts/proof/sonar.mjs start
node scripts/proof/sonar.mjs scan --label new-delta --ref bdf9275                   # extended profile
node scripts/proof/sonar.mjs scan --label new-delta --ref bdf9275 --profile core    # default profile
node scripts/proof/sonar.mjs export --label new-delta
node scripts/proof/sonar.mjs stop
node scripts/proof/stability.mjs --label new-delta --ref 697056d --s7-runs 10 --converge-runs 10
bash scripts/proof/phase2-timing.sh 697056d -delta 7     # idle check, then Web Vitals + Lighthouse (old, new), scenarios (old, new, 7 repeats), real-dev vitals
node tests/v2-dev/core-stress.mjs --only=size,concurrency,rapid --sizes=300,5000,50000 --conc=5,10 --conc-secs=60 --rapid-secs=60 --out=<dir>   # needs the dev Vite server on :5173
node scripts/proof/summarize.mjs --old old-delta --old-static old --new new-delta --new-dev new-delta-dev --old-measure docs/rework/metrics/proof-old-delta-2026-12-06.json --new-measure docs/rework/metrics/proof-new-delta-2026-12-06.json --out proof-summary-delta
node scripts/proof/report-tables.mjs docs/rework/metrics/proof-summary-delta-2026-12-06.json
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

The real-dev runs use only `coretest-` test users and the boards they create, served from a local port the dev bucket allows; the measurement runs deploy nothing and never touch production.
