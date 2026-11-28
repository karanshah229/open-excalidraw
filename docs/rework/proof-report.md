# Old board core vs new board core: the evidence

**In short:** measured on the same machine with the same scripts, the new board core passed every collaboration check the old core failed (old: 12 of 20 runs failed; new: 0 of 20). It saves 3–21× faster, opens boards about twice as fast, and its board code is about a quarter smaller and 40 % less complex. It is not better everywhere:

- Closing the Share dialog is slow (656 ms), which gives the board page a poor INP.
- First paint comes later, so Lighthouse's mobile score for the board page is lower (57 vs 63).
- SonarQube finds 2 more bugs (12 vs 10 in the board code), and its reliability and security ratings did not change.

Details, sources and caveats follow.

| Question                                                     | Old core (`aa5fa0b`)    | New core (`e42fbc2`)                  | Section                                                            |
| ------------------------------------------------------------ | ----------------------- | ------------------------------------- | ------------------------------------------------------------------ |
| Two-tab collaboration, 10 runs: failed                       | 8                       | 0                                     | [1](#1-stability-does-everyone-see-the-same-board-and-is-it-saved) |
| Three people editing at once, 10 runs: failed                | 4                       | 0                                     | [1](#1-stability-does-everyone-see-the-same-board-and-is-it-saved) |
| Draw one shape → saved                                       | 3.4 s                   | 0.47 s                                | [3](#3-speed)                                                      |
| Cloud Function calls / new database documents per edit       | 22 / 26                 | 0 / 0                                 | [3](#3-speed)                                                      |
| Open a 300-element board until every element shows           | 1.6 s                   | 0.7 s                                 | [3](#3-speed)                                                      |
| Save 5,000 elements + 5 images                               | 13.6 s, 9.9 MB uploaded | 0.65 s, 0.9 MB                        | [3](#3-speed)                                                      |
| Board page INP (slowest interaction)                         | 64 ms                   | **656 ms** (closing the Share dialog) | [3](#3-speed)                                                      |
| First paint (FCP), board page                                | 172 ms                  | **264 ms**                            | [3](#3-speed)                                                      |
| Lighthouse score, board page, desktop / mobile               | 74 / 63                 | 84 / **57**                           | [3](#3-speed)                                                      |
| Board-core code: lines / cognitive complexity                | 16,159 / 5,198          | 11,889 / 2,912                        | [2](#2-code-quality-and-complexity-sonarqube)                      |
| Board-core functions above cognitive complexity 15           | 55                      | 29                                    | [2](#2-code-quality-and-complexity-sonarqube)                      |
| SonarQube bugs / vulnerabilities in the board core           | 10 / 10                 | **12** / 3                            | [2](#2-code-quality-and-complexity-sonarqube)                      |
| SonarQube ratings (maintainability / reliability / security) | A / D / C               | A / D / C                             | [2](#2-code-quality-and-complexity-sonarqube)                      |

Bold marks where the new core is worse.

## What was compared

- **Old core:** commit `aa5fa0b`, the app as it was before the rework (with the first security fixes).
- **New core:** commit `e42fbc2`, the end of the rework, with all follow-up work merged.
- **Where:** one Windows 11 laptop (AMD Ryzen 7 7735HS, 16 threads, 31 GB RAM), Node 22.17, Chrome 158. Both cores run side by side only on the local Firebase emulators, because the old core's backend no longer exists on the dev project. The new core was also measured on the real dev Firebase project for real-network numbers.
- **How:** both commits are extracted with `git archive` into separate folders and measured by the same scripts. Nothing in the measuring code knows which core it is looking at; it drives the app through its user interface like a person would.

Every number below comes from a JSON file in [`metrics/`](metrics/). The file and the JSON path are named under each table, and [`metrics/proof-summary-2026-11-28.json`](metrics/proof-summary-2026-11-28.json) lists every comparison row with its source. The tables below are a selection; `node scripts/proof/report-tables.mjs docs/rework/metrics/proof-summary-2026-11-28.json` prints every comparison row as a table straight from that file.

```mermaid
flowchart LR
  A[aa5fa0b old core] --> S[git archive snapshots]
  B[e42fbc2 new core] --> S
  S --> Q[SonarQube 26.11 + TypeScript counter]
  S --> E[Firebase emulators + headless Chrome]
  E --> V[Web Vitals + Lighthouse]
  E --> T[Scenario timings]
  E --> R[Stability runs]
  B --> D[Real dev Firebase] --> V2[Web Vitals + Lighthouse, real network]
  Q & V & T & R & V2 --> J[JSON in docs/rework/metrics/proof-*]
```

## 1. Stability: does everyone see the same board, and is it saved?

Two repeatable checks ran 10 times each on each core, on the emulators, each time on a new board ([`scripts/proof/stability.mjs`](../../scripts/proof/stability.mjs)):

- **Two-tab collaboration ("s7").** The owner shares the board ("anyone with the link can edit"). A second person opens it in a separate, signed-out browser. The owner draws 23 shapes. Pass: both tabs end with the same shapes, and a fresh browser opening the board loads exactly those shapes.
- **Three people at once.** The owner and two signed-out guests each draw 15 shapes at the same time, with random pauses. Pass: all 45 shapes are in all three tabs, the tabs agree, and a fresh browser loads the same 46 elements (45 plus the owner's first shape).

| Check (10 runs each)                                               | Old core                                  | New core    |
| ------------------------------------------------------------------ | ----------------------------------------- | ----------- |
| Two-tab collaboration: runs failed                                 | **8 of 10** (7 failed, 1 crashed)         | **0 of 10** |
| Shapes that appeared in the guest's tab and then disappeared again | 9 across 7 runs (1–2 per run)             | 0           |
| Three people at once: runs failed                                  | **4 of 10**                               | **0 of 10** |
| Shapes missing in some tab at the end                              | 0                                         | 0           |
| Fresh browser loaded fewer shapes than the tabs showed             | 4 runs (it loaded 2, 40, 42 and 43 of 46) | 0 runs      |

Sources: [`proof-stability-old-2026-11-28.json`](metrics/proof-stability-old-2026-11-28.json) and [`proof-stability-new-2026-11-28.json`](metrics/proof-stability-new-2026-11-28.json), fields `s7.summary`, `s7.runs[].onlyInOwnerTab`, `converge.summary` and `converge.runs[].roundTrip`.

What the old core's failures look like to a user:

- **Two tabs:** the guest sees a shape the owner drew, and a moment later it is gone from the guest's screen. The owner's saved board is complete, so nothing is lost on the server; the guest is simply looking at a wrong picture until they reload. This is the same defect the original baseline recorded in 4 of 5 runs ([baseline-metrics.md](baseline-metrics.md), section 3.C). The one crash was the guest's tab never finishing loading the shared board within 2 minutes.
- **Three people:** all three people see all 46 shapes, but someone who opens the board fresh right afterwards first sees all of them and, a second later, only some of them (2 to 43 of 46). The check that opens the fresh browser is the same for both cores.

An earlier, smaller run of the same checks while the machine was busy with other work gave the same picture (old: s7 5 of 5 failed, three people 2 of 5 failed; that file was replaced by the 10-run file above).

**Machine load.** Both stability runs happened while another project's Android build was running on the same machine: median CPU use was 77 % during the old-core run and 100 % during the new-core run (`machineLoad` in each file). The new core passed every run under the heavier load. These checks count failures, not milliseconds; the timing measurements in section 3 ran later, on a quiet machine.

### Bugs found and fixed, and test results

|                                                      | Old core                                                                                                            | New core                                                                                                                                                                                                    |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bugs fixed over the old core's lifetime (bug ledger) | 94 entries, 31 of them in collaboration and 25 in scenes and saving                                                 | —                                                                                                                                                                                                           |
| Bugs found and fixed in the new core before release  | —                                                                                                                   | 20 fix commits (each can hold several fixes), listed by phase in [`proof-evidence-2026-11-28.json`](metrics/proof-evidence-2026-11-28.json)                                                                 |
| Test suites on this machine                          | 79 run: 69 pass, 7 fail every time, 3 flaky (old-core baseline, [ci-and-test-baseline.md](ci-and-test-baseline.md)) | all green at `e42fbc2`: unit 9/9, emulator end-to-end 23/23, client 77, wire 27, client-on-emulators 8/8, backend 92 + all phases; on real dev Firebase: end-to-end 24/24, security 777/777, server 142/142 |

The two bug counts measure different things and are not a rate: the old core's 94 ledger entries were found by users and developers over its life; the new core's fixes were found by tests, a manual feature walk, stress runs and real-Firebase testing before release. Real-Firebase testing mattered: it found problems the emulators hide, for example that Cloud Storage rules may read only two Firestore documents (every board opened "View only" until `e625b70`), a way to claim someone else's project id (`e625b70`, `877d46e`), and on 2026-11-28 a lost save race that left editors permanently "blocked" under contention (`bcc55d6`) and a rules change that silently froze other people's live updates (reverted in `c25f1d6`).

## 2. Code quality and complexity (SonarQube)

SonarQube Community Build 26.11 (official zip, run locally) analysed both commits with identical settings. Two scopes are reported, defined once in [`scripts/proof/scopes.mjs`](../../scripts/proof/scopes.mjs) and applied to both commits:

- **Whole app:** all production TypeScript/JavaScript under `apps/whiteboard/src`, `functions/src`, `packages/storage/src` and `packages/mcp/src`. Tests, generated code (`functions/lib`, `dist`), `node_modules` and `.d.ts` files are excluded.
- **Board core:** the code that loads, saves, merges, syncs live, keeps versions of and shares board content, client and server: the editor route and `features/editor`, `features/board-core`, scenes, history, collaboration, assets, the sharing and workspace scene-sync files, and the Cloud Functions `board-*`, `scene-*` and `v2/*`. The same patterns are applied to both commits, so the old core's scene/history/collaboration modules and v1 functions are in the old scope, and their replacements are in the new one.
- **Tests** were scanned as a third project and are reported separately below.

The main profile is SonarQube's built-in **"Sonar way extended"** (252 TypeScript rules), the closest to the classic "Sonar way" and the one that includes the cognitive-complexity rule. The server's default profile, "Sonar way core" (199 rules, no complexity rule), was also run; its size, complexity, bug and vulnerability results point the same way (its small code-smell and debt counts are about even: 47 vs 48 minutes of debt in the core), and are in the same JSON files (project keys without the `-ext` suffix).

### Board core

| Measure                                         | Old core         | New core       | Change         |
| ----------------------------------------------- | ---------------- | -------------- | -------------- |
| Lines of code                                   | 16,159           | 11,889         | −26 %          |
| Cyclomatic complexity, total                    | 6,477            | 4,035          | −38 %          |
| Cognitive complexity, total                     | 5,198            | 2,912          | −44 %          |
| Functions above cognitive complexity 15         | 55               | 29             | −47 %          |
| Duplicated lines                                | 1.2 %            | 0.5 %          | −58 %          |
| Code smells                                     | 89               | 61             | −32 %          |
| Technical debt (SonarQube estimate)             | 1,735 min (29 h) | 605 min (10 h) | −65 %          |
| Vulnerabilities                                 | 10               | 3              | −70 %          |
| Bugs                                            | 10               | **12**         | **+2 (worse)** |
| Security hotspots                               | 0                | 0              | same           |
| Maintainability / reliability / security rating | A / D / C        | A / D / C      | **no change**  |

### Whole app

| Measure                                         | Old core         | New core         | Change         |
| ----------------------------------------------- | ---------------- | ---------------- | -------------- |
| Lines of code                                   | 28,197           | 24,382           | −14 %          |
| Cyclomatic complexity, total                    | 9,970            | 7,653            | −23 %          |
| Cognitive complexity, total                     | 7,734            | 5,478            | −29 %          |
| Functions above cognitive complexity 15         | 81               | 56               | −31 %          |
| Duplicated lines                                | 1.7 %            | 1.2 %            | −29 %          |
| Code smells                                     | 156              | 135              | −14 %          |
| Technical debt                                  | 2,476 min (41 h) | 1,344 min (22 h) | −46 %          |
| Vulnerabilities                                 | 13               | 7                | −46 %          |
| Bugs                                            | 12               | **14**           | **+2 (worse)** |
| Maintainability / reliability / security rating | A / D / C        | A / D / C        | **no change**  |

Sources: [`proof-sonar-old-2026-11-28.json`](metrics/proof-sonar-old-2026-11-28.json) and [`proof-sonar-new-2026-11-28.json`](metrics/proof-sonar-new-2026-11-28.json), `projects.proof-<old|new>-<core|whole>-ext.measures` (exported from the SonarQube Web API; per-file measures, issue counts by rule and the list of complex functions are in the same files).

What sits behind the numbers:

- **Bugs.** In the core, 7 of the 12 new-core bugs and 7 of the 10 old-core bugs are the same rule, S2871: `sort()` called without a compare function. The rest are unhandled promises (S9383: 3 new, 1 old), one promise misuse (S6544, new), one promise rejection caught by a `try` block (S4822, old) and one mouse handler without a keyboard handler (S1082, both). None of them showed up as a failure in the tests or stability runs, but they are real findings and the new core has two more.
- **Ratings.** Both cores get the same ratings: A for maintainability, D for reliability (because of the bugs above) and C for security. The security rating comes from rule S2245, `Math.random()` used where SonarQube cannot tell that it is not a security context (new 3, old 10 in the core).
- **The most complex functions.** Old: `planSceneMaintenance` (cognitive 169), an editor callback in `board-editor.tsx` (119), `history-sync.ts` `run` (109). New: `resolveV2BoardAccess` in `board-access.ts` (71) and `cleanup-board.ts` (60). The highest cyclomatic complexity of any function fell from 213 to 69 (TypeScript counter, below).
- **More, smaller files.** The core has 91 files instead of 45. The old core kept most of its logic in a few very large files (the editor route alone was 3,770 lines); the new one splits it. File count is not counted as better or worse.

### Cross-check with a second tool

The measuring scripts also count size and complexity with the TypeScript compiler, independently of SonarQube ([`scripts/proof/code-metrics.mjs`](../../scripts/proof/code-metrics.mjs)):

| Board core                                 | Old core | New core |
| ------------------------------------------ | -------- | -------- |
| Code lines                                 | 16,101   | 11,832   |
| Cyclomatic complexity, total               | 6,594    | 4,119    |
| Complexity of the most complex function    | 213      | 69       |
| Functions with complexity above 20         | 59       | 20       |
| Functions with complexity above 50         | 16       | 1        |
| Complexity of 95 % of functions is at most | 19       | 11       |

Sources: [`proof-code-old-2026-11-28.json`](metrics/proof-code-old-2026-11-28.json), [`proof-code-new-2026-11-28.json`](metrics/proof-code-new-2026-11-28.json), field `core`. The two tools agree within 2–3 %.

### Tests

The new test code is bigger (29,608 lines vs 24,918) and SonarQube reports more bugs in it (321 vs 80). 287 of the 321 are one rule, S9383 (a promise not awaited or handled), mostly in browser-test helpers; tests are not shipped. Source: `projects.proof-<old|new>-tests-ext`.

## 3. Speed

All timing runs below happened one after another on a quiet machine (median CPU use 11–17 % for the Web Vitals and Lighthouse runs and 12–24 % per scenario in the harness runs, including the emulators and browsers themselves; recorded as `machineLoad` and `machineCpuBusyPct` in each file; a check before each run waited for the machine to be idle). Each repeat uses a brand-new browser profile, so nothing is cached. Numbers are medians.

### Saving and opening (measure harness, emulators, 3 repeats)

The harness from the original baseline ([baseline-metrics.md](baseline-metrics.md)) was run again on both commits on the same day.

| Scenario                                   | Old core             | New core          | Change          |
| ------------------------------------------ | -------------------- | ----------------- | --------------- |
| Draw one shape → "Synced"                  | 3,407 ms             | 474 ms            | 7× faster       |
| Cloud Function calls per small edit        | 22                   | 0                 | —               |
| Firestore documents created per small edit | 26                   | 0                 | —               |
| Upload per small edit                      | 12 KB                | 2 KB              | 6× less         |
| 50 edits in 10 s, last edit → "Synced"     | 3,230 ms             | 1,088 ms          | 3× faster       |
| New board, first shape → "Synced"          | 9,481 ms             | 505 ms            | 19× faster      |
| New board: click "Create" → canvas ready   | 522 ms               | **849 ms**        | **63 % slower** |
| Open a 300-element board, cold             | 1,504 ms             | 653 ms            | 2.3× faster     |
| Reload it (warm)                           | 963 ms               | 431 ms            | 2.2× faster     |
| Save 5,000 elements + 5 images             | 13.6 s               | 654 ms            | 21× faster      |
| Upload for that save                       | 9.90 MB              | 931 KB            | 11× less        |
| Open the 5,000-element board, cold         | 2,929 ms             | 1,872 ms          | 1.6× faster     |
| History: open / preview newest / restore   | 178 / 595 / 1,051 ms | 73 / 178 / 257 ms | 2.4–4× faster   |
| Initial page load (JavaScript + CSS, gzip) | 879 KB               | 877 KB            | same            |

Sources: [`proof-old-2026-11-28.json`](metrics/proof-old-2026-11-28.json) and [`proof-new-2026-11-28.json`](metrics/proof-new-2026-11-28.json) (`runtime.results.*.median`, `static.bundle.totals`); every row is also in the summary file, group `scenarios`. All round-trip correctness checks pass on the new core; on the old core the two-tab check failed again (the guest tab was missing 1 of 64 shapes).

### Web Vitals with real interactions (emulators, 7 repeats per page)

The [web-vitals](https://github.com/GoogleChrome/web-vitals) library was injected into each page before any app code ran. After the page loaded, the script used the app with real mouse and keyboard input: on the board, it drew three shapes, selected, typed text, and opened and closed the Share and History dialogs; on the workspace, it typed in the search box and opened the "New board" dialog. The board has 301 elements.

| Board page                                            | Old core        | New core        | Change                     |
| ----------------------------------------------------- | --------------- | --------------- | -------------------------- |
| Ready (all 301 elements on screen)                    | 1,590 ms        | 714 ms          | 2.2× faster                |
| LCP                                                   | 1,608 ms        | 732 ms          | 2.2× faster                |
| FCP (first paint of anything)                         | 172 ms          | **264 ms**      | **+92 ms**                 |
| Total Blocking Time during load                       | 164 ms          | 134 ms          | −18 %                      |
| Data downloaded from the backend during load          | 232 KB          | 28 KB           | 8× less                    |
| JS heap after interactions (after garbage collection) | 25.1 MB         | 21.6 MB         | −14 %                      |
| INP over all interactions                             | 64 ms           | **656 ms**      | **much worse (see below)** |
| Slowest draw / select / type interaction              | 32 / 40 / 64 ms | 32 / 32 / 40 ms | same or faster             |
| Slowest History-dialog interaction                    | 32 ms           | **88 ms**       | **worse**                  |
| Slowest Share-dialog interaction                      | 48 ms           | **656 ms**      | **much worse**             |
| CLS                                                   | 0.000           | 0.000           | same                       |

| Workspace page                      | Old core     | New core     | Change      |
| ----------------------------------- | ------------ | ------------ | ----------- |
| Ready / LCP                         | 352 / 384 ms | 324 / 344 ms | −8 to −10 % |
| FCP                                 | 196 ms       | 176 ms       | −10 %       |
| INP                                 | 32 ms        | 40 ms        | +8 ms       |
| CLS                                 | 0.069        | 0.069        | same        |
| DOM nodes after load                | 278          | **2,508**    | **9× more** |
| Backend requests / data during load | 13 / 9 KB    | 19 / 31 KB   | **more**    |
| JS heap after load                  | 8.4 MB       | 9.5 MB       | +1.1 MB     |

Sources: [`proof-vitals-old-2026-11-28.json`](metrics/proof-vitals-old-2026-11-28.json) and [`proof-vitals-new-2026-11-28.json`](metrics/proof-vitals-new-2026-11-28.json), `vitals.<board|workspace>.median.*.median`; every repeat is under `vitals.*.runs`. TTFB is 2–3 ms on both (a local server).

**The INP regression.** In all 7 new-core runs, pressing Escape to close the Share dialog took 656–664 ms before the screen updated. On the old core the same action took 32–48 ms in 6 runs and 664 ms in one, so the slow path exists in both but the new core hits it every time. All other interactions are as fast or faster. INP reports the slowest interaction, so this one keystroke sets the whole page's INP. The Share dialog component itself did not change between the two commits, so the delay comes from something that runs when the dialog closes; it needs a profiler run to pin down and has not been investigated yet.

### Lighthouse (emulators, 5 runs per page and preset)

Lighthouse 13.6 measured the cold load of each page in a fresh browser profile, with the user already signed in. "Desktop" uses no throttling; "mobile" simulates a mid-range phone on a slow 4G connection.

| Page, preset       | Score old → new | LCP old → new        | TBT old → new  | FCP old → new        |
| ------------------ | --------------- | -------------------- | -------------- | -------------------- |
| Workspace, desktop | 96 → 97         | 1,320 → 1,230 ms     | 0 → 6 ms       | 595 → **751 ms**     |
| Board, desktop     | 74 → 84         | 2,343 → 1,700 ms     | 308 → 237 ms   | 570 → **749 ms**     |
| Workspace, mobile  | 61 → 61         | 8,252 → 7,569 ms     | 385 → 241 ms   | 2,822 → **3,842 ms** |
| Board, mobile      | 63 → **57**     | 2,717 → **3,846 ms** | 1,260 → 736 ms | 2,717 → **3,846 ms** |

Source: `lighthouse.<page>-<preset>.median` in the same two files; full Lighthouse reports are kept locally under `.system_generated/proof/lhr/` (not in git, about 50 KB each, gzipped).

What this shows:

- **Less blocking, smaller board downloads.** Total Blocking Time is lower on every page and preset (−23 % to −42 %), and the board page transfers 7 % fewer bytes.
- **First paint is later on the new core**, by about 150–180 ms on desktop and 1 s on simulated mobile. The new core starts loading the editor code during sign-in, in parallel (commit `27daa9d`); this makes the board usable sooner but delays the very first paint. On the mobile board page Lighthouse's LCP is the same element as its FCP (a loading message, because a drawing canvas does not count for LCP), so the later first paint also makes mobile LCP and the mobile score worse.
- **Board LCP is a weak measure** for this app for the same reason; the "Ready" time in the Web Vitals table (all elements on screen) is the measure that matters for the board page.

### New core on real Firebase (dev project, real network)

The old core cannot run on the dev project any more, so this table has the new core only. It used the same scripts, built from `e42fbc2` against the dev Firebase project, a `coretest-` test user, and 5 Web Vitals repeats and 3 Lighthouse runs per page and preset. The machine was quiet (median CPU 7 %).

| Measure (median)                         | Workspace                   | Board (301 elements)                 |
| ---------------------------------------- | --------------------------- | ------------------------------------ |
| Ready                                    | 1,922 ms                    | 2,559 ms                             |
| FCP / LCP                                | 176 / 844 ms                | 200 / 2,568 ms                       |
| Total Blocking Time during load          | 0 ms                        | 70 ms                                |
| INP                                      | 48 ms                       | 672 ms (Share dialog in 4 of 5 runs) |
| Backend requests / data during load      | 7 / 2 KB                    | 24 / 14 KB                           |
| JS heap after interactions               | 10.4 MB                     | 21.6 MB                              |
| Lighthouse desktop: score, LCP, TBT, CLS | 91, 1,732 ms, 0 ms, 0.076   | 85, 2,207 ms, 139 ms, 0.000          |
| Lighthouse mobile: score, LCP, TBT, CLS  | 57, 8,663 ms, 144 ms, 0.140 | 60, 3,845 ms, 573 ms, 0.000          |

Source: [`proof-vitals-new-dev-2026-11-28.json`](metrics/proof-vitals-new-dev-2026-11-28.json), `vitals.*.median` and `lighthouse.*.median`.

On real Firebase the board takes about 2.6 s to show all elements (on the emulators: 0.7 s), because every read now crosses the network. This is the open-speed limit listed in section 4. The workspace page shifts its layout while the board list arrives over the network (CLS 0.076 on desktop and 0.140 on mobile, above Google's 0.1 "good" limit on mobile); on the emulators the list arrives too quickly for this to show in Lighthouse.

## 4. Where the new core is not better, and other caveats

**Not better, or worse:**

- **Closing the Share dialog** is slow on the new core (656 ms to the next frame in every run vs 32–48 ms usually on the old core), which makes the board page's INP 656 ms. Not yet investigated.
- **First paint** is about 90–180 ms later on desktop and about 1 s later on simulated mobile; Lighthouse's mobile board score drops from 63 to 57.
- **Creating a board** reaches the canvas later (849 vs 522 ms), although its first save finishes 19× sooner.
- **The workspace page** builds 9× more DOM nodes and makes 6 more backend requests on load; its INP rose by 8 ms. The page gained a "Shared with me" list in `604a701`; the cause of the extra nodes was not investigated.
- **SonarQube** finds 2 more bugs in the new core (12 vs 10; unhandled promises), and the reliability (D) and security (C) ratings did not improve.
- **Known limits of the new core on real Firebase**, from the rework's own testing ([`proof-evidence-2026-11-28.json`](metrics/proof-evidence-2026-11-28.json), `newCore.knownLimits`): cold open of a board 3.2–4.3 s under load against a 2.5 s target; about 21 saves per minute per board with 10 people editing heavily, limited by one scene upload per save; opening a 50,000-element board still blocks the screen for about 3 s at a time.

**About the measurements:**

- **Emulators, not production.** Side-by-side numbers come from the local Firebase emulators, which have no network delay and run every Cloud Function on the laptop. They compare the two cores fairly but are not production latencies; the real-dev table shows the new core on real Firebase. The old core can no longer run against real Firebase.
- **One machine.** All runs are on one laptop. Timing runs were sequential on a quiet machine; the stability runs overlapped with another project's build (section 1).
- **Test build.** The measured app is the minified production build with one flag forced on (`import.meta.env.DEV`) so the scripts can read the scene; about five code branches differ from the shipped build, the same for both cores.
- **Lighthouse warnings.** Every Lighthouse run warns that the page "loaded too slowly to finish": Firestore keeps a connection open, so the network never goes quiet. The metrics are still computed from the trace; this affects both cores the same way.
- **Generated content.** Boards are filled with simple generated shapes, not real drawings.
- **Collaboration latency** ("edit visible in the other tab") is not compared: the new core sends a shape to other people while it is still being drawn, so the old definition (from mouse release) gives negative numbers.
- **Old-core numbers from earlier reports** ([final-report.md](final-report.md), 2026-11-22/27) differ slightly from this report's because the machine was busier then; this report re-measured both cores on the same day.
- **Intermediate files.** `proof-*-new-head-*` and earlier `proof-*` files in [`metrics/`](metrics/) are from a phase-1 run on an intermediate commit (`bf120a0`) and are superseded by the `new` files.

## How to reproduce

Everything runs from the repository root on Windows or Linux with Node 22, pnpm, Chrome and Java 21+ (for the emulators). The measuring scripts never check out a commit; they extract it with `git archive`.

```powershell
node scripts/proof/setup-tools.mjs                       # Lighthouse, web-vitals, SonarQube and scanner (SHA-256 checked)
node scripts/proof/sonar.mjs start
node scripts/proof/sonar.mjs scan --label old --ref aa5fa0b --profile extended
node scripts/proof/sonar.mjs scan --label new --ref e42fbc2 --profile extended
node scripts/proof/sonar.mjs export --label old; node scripts/proof/sonar.mjs export --label new
node scripts/proof/sonar.mjs stop
node scripts/proof/code-metrics.mjs --label old --ref aa5fa0b
node scripts/proof/code-metrics.mjs --label new --ref e42fbc2
node scripts/proof/stability.mjs --label old --ref aa5fa0b --s7-runs 10 --converge-runs 10
node scripts/proof/stability.mjs --label new --ref e42fbc2 --s7-runs 10 --converge-runs 10
bash scripts/proof/phase2-timing.sh e42fbc2              # Web Vitals, Lighthouse, scenarios, real-dev vitals, one after another
node scripts/proof/summarize.mjs --old old --new new --old-measure docs/rework/metrics/proof-old-2026-11-28.json --new-measure docs/rework/metrics/proof-new-2026-11-28.json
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
