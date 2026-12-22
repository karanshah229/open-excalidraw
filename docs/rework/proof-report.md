# Old board core vs new board core: the evidence

**In short:** measured on 2026-12-06 on the same machine with the same scripts, the new board core (`6ba6d34`, delta saves on) passed every collaboration check the old core failed (old: 12 of 20 runs failed; new: 0 of 20). It saves a single edit 7.6× faster (457 ms vs 3.5 s) and 5,000 elements 18× faster (0.66 s vs 11.8 s), and it shows a 300-element board 2.5× sooner (616 vs 1,549 ms). Its board code is 7 % smaller and 50 % less complex, SonarQube finds 0 bugs, 0 vulnerabilities and 0 code smells in it in both profiles, and no function in the app is above cognitive complexity 15.

This is the final round of 12-06, run on a quiet machine after a set of open-speed fixes. A board page now downloads 1.0 MB of app files instead of 2.3 MB, and the page loads 534 KB up front instead of the old core's 879 KB (gzip). The morning round's "942 KB, worse" was a counting bug in the measuring script, now fixed (section 3). Board desktop Lighthouse TBT is now lower than the old core's (109 vs 195 ms). It is not better everywhere:

- In Lighthouse's default (simulated) mode the board page is interactive later: 14.4 vs 12.4 s on mobile and 2,720 vs 2,346 ms on desktop. A second run with applied throttling, which slows the real page and observes it, shows the opposite: 11.1 vs 17.8 s on mobile and 1,050 vs 1,719 ms on desktop (section 3).
- The workspace page carries more JavaScript (unused JavaScript 1.03 MB vs 555 KB, 12 % more bytes), because it prefetches the editor at idle. With applied mobile throttling it blocks the main thread longer (TBT 436 vs 112 ms) and is interactive 0.5 s later (11.8 vs 11.3 s). It downloads 30 vs 9 KB of backend data during load and is ready 15 ms later (336 vs 321 ms).

The real-dev stress run also found an edge case, now fixed (`4976025`): when two people bumped the same element to the same version with the same content, the saved board could keep the stamp of the copy that lost the tie while every tab showed the winner. Content always matched; only `versionNonce` differed. After the fix, six real-dev concurrency passes matched the saved board exactly, stamps included (section 4). Details, sources and caveats follow.

| Question                                                      | Old core (`aa5fa0b`)        | Round 1 (`e42fbc2`)                   | 12-06 (`6ba6d34`) | Section                                                            |
| ------------------------------------------------------------- | --------------------------- | ------------------------------------- | ----------------- | ------------------------------------------------------------------ |
| Two-tab collaboration, 10 runs: failed                        | 8                           | 0                                     | 0                 | [1](#1-stability-does-everyone-see-the-same-board-and-is-it-saved) |
| Three people editing at once, 10 runs: failed                 | 4                           | 0                                     | 0                 | [1](#1-stability-does-everyone-see-the-same-board-and-is-it-saved) |
| Draw one shape → saved                                        | 3.4 s / 3.5 s               | 0.47 s                                | 0.46 s            | [3](#3-speed)                                                      |
| Cloud Function calls / new database documents per edit        | 22 / 26 · 13 / 30           | 0 / 0                                 | 0 / 1             | [3](#3-speed)                                                      |
| Open a 300-element board until every element shows            | 1.59 s / 1.55 s             | 0.71 s                                | 0.62 s            | [3](#3-speed)                                                      |
| Save 5,000 elements + 5 images                                | 13.6 s / 11.8 s, 9.9 MB     | 0.65 s, 0.9 MB                        | 0.66 s, 0.9 MB    | [3](#3-speed)                                                      |
| New board: click "Create" → canvas ready                      | 522 / 585 ms                | **849 ms**                            | 455 ms            | [3](#3-speed)                                                      |
| Board page INP (slowest interaction)                          | 64 / 64 ms                  | **656 ms** (closing the Share dialog) | 40 ms             | [3](#3-speed)                                                      |
| Lighthouse score, board page, desktop / mobile                | 74 / 63 · 82 / 65           | 84 / **57**                           | 93 / 76           | [3](#3-speed)                                                      |
| Lighthouse Total Blocking Time, board page, mobile            | 1,260 / 1,091 ms            | 736 ms                                | 892 ms            | [3](#3-speed)                                                      |
| Lighthouse time to interactive, board page, mobile, simulated | 13.2 / 12.4 s               | **14.8 s**                            | **14.4 s**        | [3](#3-speed)                                                      |
| The same with applied throttling                              | — / 17.8 s                  | —                                     | 11.1 s            | [3](#3-speed)                                                      |
| Board-core code: lines / cognitive complexity                 | 16,159 / 5,198              | 11,889 / 2,912                        | 15,112 / 2,614    | [2](#2-code-quality-and-complexity-sonarqube)                      |
| Functions above cognitive complexity 15: board core / whole   | 55 / 81                     | 29 / 56                               | 0 / 0             | [2](#2-code-quality-and-complexity-sonarqube)                      |
| SonarQube bugs / vulnerabilities, board core, default profile | 9 / 10                      | **11** / 3                            | 0 / 0             | [2](#2-code-quality-and-complexity-sonarqube)                      |
| SonarQube ratings (maintainability / reliability / security)  | A / D / C                   | A / D / C                             | A / A / A         | [2](#2-code-quality-and-complexity-sonarqube)                      |

Bold marks where the new core is worse. The old core was measured again on each day; where two old-core values are shown, the first is from 2026-11-28 (paired with round 1) and the second from 2026-12-06 (paired with the 12-06 column). The old core's own slow Share-dialog close (656–672 ms) showed in 3 of 7 runs on 12-06, so its median INP that day is 64 ms (section 3). Applied throttling was run only on 12-06. Ratings are for the default profile; the extended profile also gives A / A / A (section 2). Earlier versions of this report compared the old core with the 11-29 "final" commit `e9166e5` and with the morning round of 12-06; their files are kept (see the end of section 4).

## What was compared

- **Old core:** commit `aa5fa0b`, the app as it was before the rework (with the first security fixes).
- **Round 1:** commit `e42fbc2` (2026-11-28), the first measured end of the rework.
- **Final (11-29):** commit `e9166e5` (2026-11-29), after three more rounds of work on the gaps round 1 found. The previous version of this report covered it.
- **12-06:** the current new core at `6ba6d34`, with delta saves on by default and the afternoon's open-speed fixes. Every 12-06 number (SonarQube, code metrics, stability, Web Vitals, Lighthouse, scenarios and the real-dev runs) measured this one commit. The old core's timing was measured again the same afternoon; its static and stability results come from round 1 (`--old-static old`), as before. A morning round of 12-06 (`697056d` for timing, `bdf9275` for static) is kept in the `*-delta-*` files.
- **Where:** one Windows 11 laptop (AMD Ryzen 7 7735HS, 16 threads, 31 GB RAM), Node 22.17, Chrome 158. Both cores run side by side only on the local Firebase emulators, because the old core's backend no longer exists on the dev project. The new core was also measured on the real dev Firebase project for real-network numbers.
- **How:** both commits are extracted with `git archive` into separate folders and measured by the same scripts. Nothing in the measuring code knows which core it is looking at; it drives the app through its user interface like a person would.

The work after round 1, in the order it was measured:

| Round   | Measured commit                          | Date       | What changed                                                                                                                                                                                                                                                                                                                                                    |
| ------- | ---------------------------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Round 1 | `e42fbc2`                                | 2026-11-28 | Baseline for this report's middle column.                                                                                                                                                                                                                                                                                                                       |
| Round 2 | `6b8d2b4`                                | 2026-11-28 | Board-core and whole-app complexity and Sonar cleanup (`08fba71`, `caa06c2`, `95fbb76`); Share-dialog INP fixed, static first paint, canvas thumbnails on the workspace (`afb0297`).                                                                                                                                                                              |
| Round 3 | `9b37e95`                                | 2026-11-29 | A new board's canvas opens at once (`cf53fcb`, `85b4b2c`); workspace backend requests 17 → 11 (`42ace49`).                                                                                                                                                                                                                                                      |
| Final   | `e9166e5`                                | 2026-11-29 | Last board-core and whole-app Sonar items (`8594144`, `d0fa98a`); test-code Sonar cleanup (`56bc029`); Excalidraw library read on first use (`9cd3ac3`); editor smoke test fixed (`e9166e5`).                                                                                                                                                                      |
| 12-06 morning | `697056d` (timing), `bdf9275` (static) | 2026-12-06 | Delta saves ([delta-saves-design.md](delta-saves-design.md)): each save is a small per-edit delta and the server compacts deltas into a new base; heads are format 3 (`71b2001` through `fb7a59a`, on by default in `789aaf2`). Reopening a board no longer re-versions every element (`b30c663`). Delta folds split below cognitive complexity 15 (`ff509f7`). Last core Sonar issues fixed (`bdf9275`). |
| 12-06 final   | `6ba6d34`                              | 2026-12-06 | Open speed (`4bc6a19`): auth no longer loads Google's sign-in iframe script before the user is known; the background font preload waits 15 s; board URLs fetch the editor chunks at once; a large delta is written as a full base; the initial-load counter fixed. Lighthouse applied-throttling option (`bd4e211`). One part of `4bc6a19`, a shared delta query, reverted (`6ba6d34`). Details in section 3. |

Every number below comes from a JSON file in [`metrics/`](metrics/). The file and the JSON path are named under each table. [`metrics/proof-summary-gaps-2026-12-06.json`](metrics/proof-summary-gaps-2026-12-06.json) lists every old-vs-12-06 comparison row with its source (291 rows), and `node scripts/proof/report-tables.mjs docs/rework/metrics/proof-summary-gaps-2026-12-06.json` prints every row as a table straight from the file. Four rows are missing (`missing` in the file): Lighthouse "DOM size" for each page and preset, because the Lighthouse 13.6 results have no DOM-size audit value; the earlier summaries missed the same four. The Web Vitals DOM-node counts in section 3 cover this. The applied-throttling Lighthouse runs are not in the summary; their two files are named in section 3. The summaries of round 1 ([`proof-summary-2026-11-28.json`](metrics/proof-summary-2026-11-28.json)), rounds 2 and 3, the 11-29 final ([`proof-summary-final-2026-11-29.json`](metrics/proof-summary-final-2026-11-29.json)) and the 12-06 morning round ([`proof-summary-delta-2026-12-06.json`](metrics/proof-summary-delta-2026-12-06.json)) are kept for the history.

```mermaid
flowchart LR
  A[aa5fa0b old core] --> S[git archive snapshots]
  B[6ba6d34 new core] --> S
  R[e42fbc2 round 1, e9166e5 final, 697056d morning] -. earlier files .-> S
  S --> Q[SonarQube 26.11 + TypeScript counter]
  S --> E[Firebase emulators + headless Chrome]
  E --> V[Web Vitals + Lighthouse, simulated and applied throttling]
  E --> T[Scenario timings]
  E --> X[Stability runs]
  W[working tree at 6ba6d34] --> D[Real dev Firebase] --> V2[Web Vitals + Lighthouse, real network]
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

Sources: [`proof-stability-old-2026-11-28.json`](metrics/proof-stability-old-2026-11-28.json), [`proof-stability-new-2026-11-28.json`](metrics/proof-stability-new-2026-11-28.json) and [`proof-stability-new-gaps-2026-12-06.json`](metrics/proof-stability-new-gaps-2026-12-06.json), fields `s7.summary`, `s7.runs[].onlyInOwnerTab`, `converge.summary` and `converge.runs[].roundTrip`. The 11-29 final and the 12-06 morning round also failed 0 of 20 ([`proof-stability-new-final-2026-11-29.json`](metrics/proof-stability-new-final-2026-11-29.json), [`proof-stability-new-delta-2026-12-06.json`](metrics/proof-stability-new-delta-2026-12-06.json)).

What the old core's failures look like to a user:

- **Two tabs:** the guest sees a shape the owner drew, and a moment later it is gone from the guest's screen. The owner's saved board is complete, so nothing is lost on the server; the guest is simply looking at a wrong picture until they reload. This is the same defect the original baseline recorded in 4 of 5 runs ([baseline-metrics.md](baseline-metrics.md), section 3.C). The one crash was the guest's tab never finishing loading the shared board within 2 minutes.
- **Three people:** all three people see all 46 shapes, but someone who opens the board fresh right afterwards first sees all of them and, a second later, only some of them (2 to 43 of 46). The check that opens the fresh browser is the same for both cores.

**Machine load.** The old-core run and round 1's new-core run overlapped another project's Android build: median CPU use was 77 % and 100 % (`machineLoad` in each file). The 12-06 new-core run had a quiet machine (median CPU 14 %, peak 44 %). The new core passed every run both under heavy load and on a quiet machine; these checks count failures, not milliseconds.

### Bugs found and fixed, and test results

|                                                      | Old core                                                                                                            | Round 1 (`e42fbc2`)                                                                                                                                                                                         | 12-06 (`6ba6d34`)                                                                                                                                                                                  |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bugs fixed over the old core's lifetime (bug ledger) | 94 entries, 31 of them in collaboration and 25 in scenes and saving                                                 | —                                                                                                                                                                                                           | —                                                                                                                                                                                                  |
| Bugs found and fixed in the new core before release  | —                                                                                                                   | 20 fix commits (each can hold several fixes), listed by phase in [`proof-evidence-2026-11-28.json`](metrics/proof-evidence-2026-11-28.json)                                                                 | since round 1: one test bug (11-29), two app bugs behind one symptom (reopening re-versioned every element, `b30c663`), and one regression caught by the dev end-to-end tests and reverted (`6ba6d34`), below |
| Test suites                                          | 79 run: 69 pass, 7 fail every time, 3 flaky (old-core baseline, [ci-and-test-baseline.md](ci-and-test-baseline.md)) | all green: unit 9/9, emulator end-to-end 23/23, client 77, wire 27, client-on-emulators 8/8, backend 92 + all phases; on real dev Firebase: end-to-end 24/24, security 777/777, server 142/142               | on real dev Firebase: browser end-to-end 25/25 at `6ba6d34`, security matrix 975/975 and server 142/142 at `bd4e211` (the revert after it changed client code only); on this machine: client unit 162/162, wire 30/30, lint and type check clean |

The two bug counts measure different things and are not a rate: the old core's 94 ledger entries were found by users and developers over its life; the new core's fixes were found by tests, a manual feature walk, stress runs and real-Firebase testing before release. Real-Firebase testing mattered: it found problems the emulators hide, for example that Cloud Storage rules may read only two Firestore documents (every board opened "View only" until `e625b70`), a way to claim someone else's project id (`e625b70`, `877d46e`), and on 2026-11-28 a lost save race that left editors permanently "blocked" under contention (`bcc55d6`) and a rules change that silently froze other people's live updates (reverted in `c25f1d6`).

**Bug found in the 11-29 round (test code, not the app).** A Sonar refactor in `caa06c2` wrapped a predicate in `tests/editor/browser-smoke.mjs` as `(message) => predicate(message)`, which dropped the index argument. The last MCP-bridge wait uses that index, so the step could never pass (9 of 10 steps). `e9166e5` passes the index again and makes a failed wait list what the bridge received; the smoke test then passed 10 of 10.

**Bugs fixed in the 12-06 round (app).** The dev stress run on 2026-11-30 found that reopening a board re-versioned almost every element (4,999 of 5,001 at 5,000 elements): the page froze for seconds and then saved the whole board again. Two causes, both fixed in `b30c663`: the base-plus-deltas fold put elements out of their fractional-index order, and a load guard took Excalidraw's own normalisation for a change (commit message of `b30c663`).

**Regression caught in the final 12-06 round (app).** `4bc6a19` made the board's load read and its live delta listener share one Firestore query. The dev end-to-end gesture scenario then failed (24 of 25 at `bd4e211`): a server read made while the listener runs returns the listener's view, which can lag a delta just committed, so the test read the board right after "synced" and missed the last edit. `6ba6d34` reverted that part, and the suite passed 25 of 25 (commit message of `6ba6d34`).

The real-dev suite results come from the run logs `.system_generated/deploy-p9/testdev.log` (end-to-end at `6ba6d34`) and `.system_generated/deploy-p8/testdev.log` (security, server and the failed end-to-end run at `bd4e211`), kept locally, not in git.

### Harder sync tests on real Firebase (2026-12-22)

Correctness comes before speed, so sync was pushed harder before release, on the dev project with real network and real Firebase: `node tests/v2-dev/core-stress.mjs --only=chaos` ([`core-areas.mjs`](../../tests/v2-dev/core-areas.mjs), `CHAOS`). Every run uses the stress checks of the concurrency area: no created element lost, no deleted element back, no element in the wrong place, and every tab equal to the saved board, stamps included.

| Scenario | What it does |
| --- | --- |
| long | 4 tabs for 7 minutes; one tab offline for 6 of them while the server compacts what it missed, another offline for 1 minute |
| flaky | 5 tabs for 150 s; two tabs lose and regain the network every 2-10 s |
| many | 15 tabs for 90 s (10 live editors, 5 watching, as v1); one tab offline 20 s |
| reload | 5 tabs for 120 s; one reloads every 30 s mid-edit, one closes right after a burst, shared shapes are deleted while others move them |

| Commit | Runs | Clean | Lost / back / misplaced | Converged after (s) |
| --- | --- | --- | --- | --- |
| `36db582` (before the fixes below) | 12 | 11 | 1 / 0 / 0 | long 89, 2, 75; others 1-4; one many run never converged |
| `aa36bc7` (spectator fix) | 12 | 12 | 0 / 0 / 0 | long 64, 69, 3; others 1-2 |
| `a82a757` (offline replay fix) | 8 | 8 | 0 / 0 / 0 | long 3, 2; others 1-3 |

51,197 edits in all. Source: [`proof-chaos-2026-12-22.json`](metrics/proof-chaos-2026-12-22.json). The only save errors were Firestore `unavailable` (transient), retried and saved.

**Bugs found and fixed:**

- **An edit racing the switch to spectator was stranded** (`4710544`). A tab that rejoined after 20 s offline was ranked after the others and became a watcher. The session refused local edits at once, but the editor switches to view mode only on its next render; an edit in between stayed on that tab's canvas, never saved, and its status said "synced". One element in about 3,000 operations. The session now saves such an edit (the room still writes nothing for a watcher).
- **Stale live edits replayed after a long offline spell** (`a82a757`). Live element writes are RTDB transactions; the SDK queued them offline and replayed all of them, one round trip each, on reconnect. Peers saw a returning tab's minutes-old in-between states (shapes it had long deleted reappearing) for about a minute: 64-89 s to converge in 4 of 6 long runs. Nothing was lost. A tab now holds its live writes while disconnected and sends the newest per element once.
- **Migration** (`5239df3`, found by the new old-vs-new board check `scripts/v2/verify-boards.mjs` on dev): boards whose scene lived only on the board documents kept v1's Firestore encoding of line and arrow points, so the board drew nothing (3 dev boards); v1 lists with every index set but out of order were restacked (2 dev boards); `migrate-all` missed boards that exist only as a share. The fixed migration gives the old drawing on all five affected dev boards.

**Tests at the fixes:** on real dev Firebase, browser end-to-end 25/25 at `a82a757`, security matrix 975/975 and server 142/142 at `aa36bc7` (the later change is client-only); on this machine, client unit 178/178, wire 30/30, migration and verify-boards emulator tests 14/14.

## 2. Code quality and complexity (SonarQube)

SonarQube Community Build 26.11 (official zip, run locally) analysed the old core, round 1 and `6ba6d34` with identical settings. Two scopes are reported, defined once in [`scripts/proof/scopes.mjs`](../../scripts/proof/scopes.mjs) and applied to every commit:

- **Whole app:** all production TypeScript/JavaScript under `apps/whiteboard/src`, `functions/src`, `packages/storage/src` and `packages/mcp/src`. Tests, generated code (`functions/lib`, `dist`), `node_modules` and `.d.ts` files are excluded.
- **Board core:** the code that loads, saves, merges, syncs live, keeps versions of and shares board content, client and server: the editor route and `features/editor`, `features/board-core`, scenes, history, collaboration, assets, the sharing and workspace scene-sync files, and the Cloud Functions `board-*`, `scene-*` and `v2/*`. The same patterns are applied to every commit, so the old core's scene/history/collaboration modules and v1 functions are in the old scope, and their replacements are in the new one.
- **Tests** were scanned as a third project and are reported separately below.

Two profiles were run. The server's default profile, "Sonar way core" (199 rules), focuses on bugs and vulnerabilities and has no complexity rule. "Sonar way extended" (252 TypeScript rules) is the closest to the classic "Sonar way" and includes the cognitive-complexity rule (S3776). Size and complexity are the same in both; the tables give the extended profile, with the default profile's bug, vulnerability and rating rows added.

### Board core

| Measure                                                      | Old core         | Round 1        | 12-06 (`6ba6d34`) | 12-06 vs old |
| ------------------------------------------------------------ | ---------------- | -------------- | ----------------- | ------------ |
| Lines of code                                                | 16,159           | 11,889         | 15,112            | −7 %         |
| Cyclomatic complexity, total                                 | 6,477            | 4,035          | 5,017             | −23 %        |
| Cognitive complexity, total                                  | 5,198            | 2,912          | 2,614             | −50 %        |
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

| Measure                                                      | Old core         | Round 1          | 12-06 (`6ba6d34`) | 12-06 vs old |
| ------------------------------------------------------------ | ---------------- | ---------------- | ----------------- | ------------ |
| Lines of code                                                | 28,197           | 24,382           | **28,380**        | **+1 %**     |
| Cyclomatic complexity, total                                 | 9,970            | 7,653            | 8,745             | −12 %        |
| Cognitive complexity, total                                  | 7,734            | 5,478            | 4,613             | −40 %        |
| Functions above cognitive complexity 15                      | 81               | 56               | 0                 | −100 %       |
| Duplicated lines                                             | 1.7 %            | 1.2 %            | 1.0 %             | −41 %        |
| Code smells                                                  | 156              | 135              | 8                 | −95 %        |
| Technical debt                                               | 2,476 min (41 h) | 1,344 min (22 h) | 40 min            | −98 %        |
| Vulnerabilities                                              | 13               | 7                | 0                 | −100 %       |
| Bugs, extended profile                                       | 12               | **14**           | 0                 | −100 %       |
| Bugs, default profile                                        | 11               | **13**           | 0                 | −100 %       |
| Ratings, extended (maintainability / reliability / security) | A / D / C        | A / D / C        | A / A / A         | better       |
| Ratings, default profile                                     | A / D / C        | A / D / C        | A / A / A         | better       |

Sources: [`proof-sonar-old-2026-11-28.json`](metrics/proof-sonar-old-2026-11-28.json), [`proof-sonar-new-2026-11-28.json`](metrics/proof-sonar-new-2026-11-28.json) and [`proof-sonar-new-gaps-2026-12-06.json`](metrics/proof-sonar-new-gaps-2026-12-06.json), `projects.proof-<old|new|new-gaps>-<core|whole>[-ext].measures` (exported from the SonarQube Web API; issue counts by rule are under `issues.facets.rules` in the same files). Also in the summary files, groups `sonar-extended-*` and `sonar-default-*`.

What sits behind the numbers:

- **Bugs.** Round 1's bugs (mostly S2871, `sort()` without a compare function, and S9383, unhandled promises) are gone. The last one, S1082 in the 11-29 scan (the clickable board name in the board header had a mouse handler without a keyboard handler), is fixed in `bdf9275`: the name is now a button.
- **Ratings.** Security went from C to A because the vulnerabilities (mostly S2245, `Math.random()`) are gone. Reliability is A in both profiles for both scopes (11-29: B in the extended profile). In SonarQube's newer MQR rating, which also counts code smells with a reliability impact, reliability is A for the board core and C for the whole app (old core D for both).
- **Size since 11-29.** Delta saves added code: the board core grew from 13,768 to 15,112 lines and its cognitive complexity from 2,309 to 2,614 ([`proof-sonar-new-final-2026-11-29.json`](metrics/proof-sonar-new-final-2026-11-29.json)). It is still 7 % smaller than the old core, but the whole app is now 1 % larger (28,380 vs 28,197 lines). The afternoon's fixes added 5 board-core lines and 30 whole-app lines over the morning scan.
- **More, smaller files.** The board core has 124 files instead of 45. The old core kept most of its logic in a few very large files (the editor route alone was 3,770 lines). File count is not counted as better or worse.

**Whole-app findings left on purpose** (extended profile, 8 issues, from `issues.facets.rules` of `proof-new-gaps-whole-ext`). They were left because fixing them would change behaviour or the user interface (`d0fa98a`):

| Rule  | Count | What it is                                     |
| ----- | ----- | ---------------------------------------------- |
| S9379 | 4     | `autoFocus` in dialogs                         |
| S6847 | 2     | handlers on non-interactive elements           |
| S6825 | 1     | `aria-hidden` on the drawing canvas            |
| S6772 | 1     | JSX spacing in `project-actions`               |

The board core holds none of them. The default profile reports 5 in the whole app (S9379 ×4, S6825) and none in the board core. Since 11-29, the board-header findings (S1082, S6848), the `charCodeAt` findings (S7758 ×3) and the `async` MCP connect (S7503) are fixed. One line is marked `// NOSONAR (S7758)` on purpose: the anonymous-avatar hash in `features/collaboration/anonymous-user.ts` keeps UTF-16 code units, because code points would give users with non-ASCII ids a different avatar than before.

### Cross-check with a second tool

The measuring scripts also count size and complexity with the TypeScript compiler, independently of SonarQube ([`scripts/proof/code-metrics.mjs`](../../scripts/proof/code-metrics.mjs)):

| Board core                                 | Old core | Round 1 | 12-06 (`6ba6d34`) |
| ------------------------------------------ | -------- | ------- | ----------------- |
| Code lines                                 | 16,101   | 11,832  | 15,058            |
| Cyclomatic complexity, total               | 6,594    | 4,119   | 5,108             |
| Complexity of the most complex function    | 213      | 69      | 24                |
| Functions with complexity above 20         | 59       | 20      | 2                 |
| Functions with complexity above 50         | 16       | 1       | 0                 |
| Complexity of 95 % of functions is at most | 19       | 11      | 7                 |

Sources: [`proof-code-old-2026-11-28.json`](metrics/proof-code-old-2026-11-28.json), [`proof-code-new-2026-11-28.json`](metrics/proof-code-new-2026-11-28.json) and [`proof-code-new-gaps-2026-12-06.json`](metrics/proof-code-new-gaps-2026-12-06.json), field `core`. The two tools agree within 2 %. For the whole app, the most complex function fell from 213 to 35 and functions above 20 from 81 to 4 (field `whole`).

### Tests

| Test code (extended profile)            | Old core | Round 1 | 12-06 (`6ba6d34`) |
| --------------------------------------- | -------- | ------- | ----------------- |
| Lines of code                           | 24,918   | 29,608  | 34,096            |
| Bugs                                    | 80       | **321** | 10                |
| Vulnerabilities                         | 25       | **48**  | 8                 |
| Code smells                             | 457      | 358     | 370               |
| Functions above cognitive complexity 15 | 3        | **12**  | **10**            |

Source: `projects.proof-<old|new|new-gaps>-tests-ext` in the three Sonar files. Tests are not shipped. The 11-29 scan had 30,658 lines, 5 bugs, 8 vulnerabilities, 363 code smells and 10 complex functions; the tests grew by about 3,400 lines since then.

The test cleanup in `56bc029` took the bugs and vulnerabilities down without changing what the tests check. What is left, and why:

- **10 bugs**, all S2871 (`sort()` without a compare function). The 5 S9383 bugs of the 11-29 scan are gone.
- **8 vulnerabilities**, kept on purpose: tools started by name from `PATH` (S4036 ×4), plain `http` addresses used as test inputs (S5332 ×2), and SHA-1 (S4790 ×2), which the Excalidraw file format requires.
- **Code smells:** 284 of the 370 are S6859 (imports by absolute path; the old tests had 425). The 5 S8786 findings (regular expressions that can backtrack) are the old email regexes kept verbatim as the reference a fuzz test compares against.
- **Complexity:** 10 test functions are above cognitive complexity 15, 6 of them in the real-dev test helpers under `tests/v2-dev/` (`issues.cognitiveHotspots` in the same project).

## 3. Speed

Each repeat uses a brand-new browser profile, so nothing is cached. Numbers are medians. A check before each run waited for the machine to be idle (CPU below 25 % for 10 s), and the CPU use during each run is recorded as `machineLoad` and `machineCpuBusyPct` in each file.

Every 12-06 timing run had a quiet machine at full CPU speed. The idle check read 9–20 % before each of the five timing steps (`.system_generated/proof-p2-gaps-idle-gate.log`, kept locally). During the runs, median CPU was 7 % for Web Vitals and simulated Lighthouse (both cores), 9–16 % (old core) and 9–21 % (new core) per scenario, 8 % for the real-dev run, and 11–12 % for the applied-throttling Lighthouse runs.

### Saving and opening (measure harness, emulators, 7 repeats)

The harness from the original baseline ([baseline-metrics.md](baseline-metrics.md)) was run on both cores on each day. Round 1 used 3 repeats; the 11-29 and 12-06 runs used 7.

| Scenario                                   | Old core 11-28       | Round 1           | Old core 12-06       | 12-06             | 12-06 vs old 12-06 |
| ------------------------------------------ | -------------------- | ----------------- | -------------------- | ----------------- | ------------------ |
| Draw one shape → "Synced"                  | 3,407 ms             | 474 ms            | 3,470 ms             | 457 ms            | 7.6× faster        |
| Cloud Function calls per small edit        | 22                   | 0                 | 13                   | 0                 | —                  |
| Firestore documents created per small edit | 26                   | 0                 | 30                   | 1                 | 30× fewer          |
| Upload per small edit                      | 12 KB                | 2 KB              | 13 KB                | 0.9 KB            | 14× less           |
| 50 edits in 10 s, last edit → "Synced"     | 3,230 ms             | 1,088 ms          | 3,493 ms             | 1,084 ms          | 3.2× faster        |
| New board, first shape → "Synced"          | 9,481 ms             | 505 ms            | 10,157 ms            | 359 ms            | 28× faster         |
| New board: click "Create" → canvas ready   | 522 ms               | **849 ms**        | 585 ms               | 455 ms            | 22 % faster        |
| Open a 300-element board, cold             | 1,504 ms             | 653 ms            | 1,455 ms             | 649 ms            | 55 % faster        |
| Reload it (warm)                           | 963 ms               | 431 ms            | 961 ms               | 446 ms            | 54 % faster        |
| Save 5,000 elements + 5 images             | 13.6 s               | 654 ms            | 11.8 s               | 661 ms            | 18× faster         |
| Upload for that save                       | 9.90 MB              | 931 KB            | 9.90 MB              | 933 KB            | 11× less           |
| Open the 5,000-element board, cold         | 2,929 ms             | 1,872 ms          | 2,998 ms             | 1,754 ms          | 41 % faster        |
| History: open / preview newest / restore   | 178 / 595 / 1,051 ms | 73 / 178 / 257 ms | 173 / 641 / 1,031 ms | 81 / 173 / 281 ms | 2.1–3.7× faster    |
| Initial page load (JavaScript + CSS, gzip) | 879 KB               | 877 KB            | 879 KB               | 534 KB            | 39 % smaller       |

Sources: round 1: [`proof-old-2026-11-28.json`](metrics/proof-old-2026-11-28.json) and [`proof-new-2026-11-28.json`](metrics/proof-new-2026-11-28.json); 12-06: [`proof-old-gaps-2026-12-06.json`](metrics/proof-old-gaps-2026-12-06.json) and [`proof-new-gaps-2026-12-06.json`](metrics/proof-new-gaps-2026-12-06.json); `runtime.results.*.median`, `runtime.results.s8_storage_growth.singleEdit_perSave.firestoreDocsCreated` and `static.bundle.totals.initialLoad.gzip`. Every row is also in the summary files, group `scenarios`. The 12-06 initial page load uses the corrected counter (below); the round-1 values used the old one. All round-trip correctness checks pass on the new core. On the old core the two-tab check failed on both days: on 11-28 the guest tab was missing 1 of 64 shapes, and on 12-06 2 of 144, shapes it had shown and then lost (`runtime.results.s7_collab.roundTrip`).

**The one new document per edit is the delta.** With delta saves, a small edit writes one small delta document (723 bytes in `sceneHeads/deltas`; `runtime.results.s3_single_edit.median.storage.firestore`) instead of a new scene object; the server folds deltas into a new base at compaction. Round 1 wrote no document per edit but uploaded a whole scene object each time (2 KB here, more on bigger boards).

**Harness change for the history scenario.** With delta saves, cloud versions are written only at compactions, so a board with a few small edits can list no cloud version to restore. Scenario S6 now forces one compaction (by leaving an old, empty delta, not timed) when a delta-saving board lists no cloud version (`2a5a047`, [`scripts/measure/runtime/scenarios/s6-history.mjs`](../../scripts/measure/runtime/scenarios/s6-history.mjs)). The old core saves full scenes and lists versions on its own, so its runs are unaffected.

**How much to trust these timings.** The final 12-06 pair had a quiet machine: CPU use during the scenarios was 9–16 % for the old core and 9–21 % for the new one, similar to round 1 (12–24 %). The 11-29 final rerun did not ([`proof-old-final2-2026-11-29.json`](metrics/proof-old-final2-2026-11-29.json), [`proof-new-final2-2026-11-29.json`](metrics/proof-new-final2-2026-11-29.json); 25–96 %).

| Same scenario, different runs     | Round 1 (11-28) old → new | Round 3 (11-29) old → new | Final rerun (11-29) old → new | 12-06 morning old → new | 12-06 final old → new |
| --------------------------------- | ------------------------- | ------------------------- | ----------------------------- | ----------------------- | --------------------- |
| Create → canvas ready             | 522 → 849 ms              | 568 → 464 ms              | 754 → **988 ms**              | 592 → 462 ms            | 585 → 455 ms          |
| Open 300 elements, cold           | 1,504 → 653 ms            | 1,465 → 643 ms            | 1,655 → 1,184 ms              | 1,536 → 650 ms          | 1,455 → 649 ms        |
| Draw one shape → "Synced"         | 3,407 → 474 ms            | 3,573 → 481 ms            | 6,677 → 473 ms                | 3,519 → 460 ms          | 3,470 → 457 ms        |
| CPU busy during those scenarios   | 12–24 %                   | 10–25 %                   | 25–89 %                       | 11–20 %                 | 10–21 %               |

Sources: `proof-<old|new>-2026-11-28.json`, `proof-<old|new>-r3-2026-11-29.json`, `proof-<old|new>-final2-2026-11-29.json`, `proof-<old|new>-delta-2026-12-06.json`, `proof-<old|new>-gaps-2026-12-06.json`, `runtime.results.<s1_create|s2_open|s3_single_edit>.median` and `.machineCpuBusyPct`.

What this shows:

- **Saving does not depend on machine state; opening and creating do.** The new core's single-edit save is 457–481 ms in every run. The old core's ranges from 3.4 to 6.7 s; on the quiet 12-06 machine it is 3.5 s, so 7–8× is the fair figure and the 11-29 rerun's 14× was inflated by load. The same applies to the 5,000-element save (11.8 to 36.3 s on the old core).
- **Cold open on a quiet machine is about 650 ms**, the same as in rounds 1 and 3 and the 12-06 morning. The 11-29 rerun's 1,184 ms came from the busy machine, as that version of this report suspected.
- **Creating a board is faster than on the old core** (455 vs 585 ms). The 11-29 rerun's 988 ms was the only run where it was slower.
- **Opening the 5,000-element board** took 1.8 s (new) vs 3.0 s (old); on the busy 11-29 machine both took about 7.5 s.

### Web Vitals with real interactions (emulators, 7 repeats per page)

The [web-vitals](https://github.com/GoogleChrome/web-vitals) library was injected into each page before any app code ran. After the page loaded, the script used the app with real mouse and keyboard input: on the board, it drew three shapes, selected, typed text, and opened and closed the Share and History dialogs; on the workspace, it typed in the search box and opened the "New board" dialog. The board has 301 elements.

| Board page                                            | Old core 11-28  | Round 1         | Old core 12-06  | 12-06           | 12-06 vs old 12-06 |
| ----------------------------------------------------- | --------------- | --------------- | --------------- | --------------- | ------------------ |
| Ready (all 301 elements on screen)                    | 1,590 ms        | 714 ms          | 1,549 ms        | 616 ms          | 2.5× faster        |
| LCP                                                   | 1,608 ms        | 732 ms          | 1,556 ms        | 624 ms          | 2.5× faster        |
| FCP (first paint of anything)                         | 172 ms          | **264 ms**      | 168 ms          | 68 ms           | −60 %              |
| Total Blocking Time during load                       | 164 ms          | 134 ms          | 136 ms          | 88 ms           | −35 %              |
| App assets downloaded                                 | 2,298 KB        | 2,294 KB        | 2,298 KB        | 1,020 KB        | 2.3× less          |
| Backend requests during load                          | 30              | 18              | 30              | 15              | −50 %              |
| Data downloaded from the backend during load          | 232 KB          | 28 KB           | 232 KB          | 61 KB           | 3.8× less          |
| JS heap after interactions (after garbage collection) | 25.1 MB         | 21.6 MB         | 25.1 MB         | 15.2 MB         | −39 %              |
| INP over all interactions                             | 64 ms           | **656 ms**      | 64 ms           | 40 ms           | −38 %              |
| Slowest Share-dialog interaction                      | 48 ms           | **656 ms**      | 40 ms           | 32 ms           | −20 %              |
| Slowest History-dialog interaction                    | 32 ms           | **88 ms**       | 32 ms           | 32 ms           | same               |
| Slowest draw / select / type interaction              | 32 / 40 / 64 ms | 32 / 32 / 40 ms | 32 / 32 / 48 ms | 32 / 32 / 32 ms | same / same / −16 ms |
| TTFB (local server)                                   | 3 ms            | 2 ms            | 2.5 ms          | **2.6 ms**      | **+0.1 ms**        |
| CLS                                                   | 0.000           | 0.000           | 0.000           | 0.000           | same               |

| Workspace page                      | Old core 11-28 | Round 1        | Old core 12-06 | 12-06          | 12-06 vs old 12-06 |
| ----------------------------------- | -------------- | -------------- | -------------- | -------------- | ------------------ |
| Ready                               | 352 ms         | 324 ms         | 321 ms         | **336 ms**     | **+15 ms**         |
| LCP                                 | 384 ms         | 344 ms         | 344 ms         | 212 ms         | −38 %              |
| FCP                                 | 196 ms         | 176 ms         | 160 ms         | 68 ms          | −58 %              |
| INP                                 | 32 ms          | **40 ms**      | 32 ms          | 32 ms          | same               |
| CLS                                 | 0.069          | 0.069          | 0.069          | 0              | −100 %             |
| DOM nodes after load                | 278            | **2,508**      | 278            | 268            | −4 %               |
| Backend requests during load        | 13             | **19**         | 13             | 13             | same               |
| Backend data during load            | 9 KB           | **31 KB**      | 9 KB           | **30 KB**      | **+21 KB**         |
| App assets downloaded               | 891 KB         | 885 KB         | 891 KB         | **952 KB**     | **+7 %**           |
| JS heap after load                  | 8.4 MB         | **9.5 MB**     | 8.4 MB         | 7.6 MB         | −10 %              |
| TTFB (local server)                 | 3 ms           | 3 ms           | 2.4 ms         | **2.5 ms**     | **+0.1 ms**        |

Sources: [`proof-vitals-old-2026-11-28.json`](metrics/proof-vitals-old-2026-11-28.json), [`proof-vitals-new-2026-11-28.json`](metrics/proof-vitals-new-2026-11-28.json), [`proof-vitals-old-gaps-2026-12-06.json`](metrics/proof-vitals-old-gaps-2026-12-06.json) and [`proof-vitals-new-gaps-2026-12-06.json`](metrics/proof-vitals-new-gaps-2026-12-06.json), `vitals.<board|workspace>.median.*.median`; every repeat is under `vitals.*.runs`. Also in the summary files, groups `vitals-board` and `vitals-workspace`.

**The INP fix.** In round 1, pressing Escape to close the Share dialog took 656–664 ms in every run, because closing it re-rendered the whole editor. `afb0297` memoizes the canvas component on the fields it shows and runs the dialog close as a React transition. Closing Share now takes at most 32 ms in all 7 runs, and the board's INP is 40 ms.

**The old core's INP moves between runs.** The old core has the same slow Share-dialog close in some runs: 1 of 7 on 11-28, 3 of 7 on 11-29, 5 of 7 in the 12-06 morning and 3 of 7 in the final 12-06 run (656–672 ms; `vitals.board.runs[].interact.inpMs` and `.perKind.shareDialog`). Its median is 56–64 ms, except in the 12-06 morning (656 ms). The fair reading is that the new core's 40 ms is a little below the old core's normal 56–64 ms.

**First paint and the workspace.** `afb0297` also makes `index.html` paint a static loader (and the workspace header for returning users) before any app code runs, which is why FCP is 68 ms on both pages. The workspace thumbnails became one canvas each (2,508 → 268 DOM nodes), and the list waits for the first server copy, so its layout no longer shifts (CLS 0).

**Backend data during load rose since 11-29**: board 31 → 61 KB and workspace 17 → 30 KB (workspace requests 11 → 13; [`proof-vitals-new-final-2026-11-29.json`](metrics/proof-vitals-new-final-2026-11-29.json)). Delta saves came in between, and each board open downloads the board's pending deltas twice (once for the load read, once for the live listener; see "Tried and reverted" below). The script records only totals, so this report does not break it down further. The board still downloads 3.8× less than the old core; the workspace downloads 3.3× more.

### Lighthouse (emulators, 5 runs per page and preset)

Lighthouse 13.6 measured the cold load of each page in a fresh browser profile, with the user already signed in. "Desktop" uses no throttling; "mobile" simulates a mid-range phone on a slow 4G connection. By default Lighthouse loads the page at full speed and then estimates the throttled timings from that trace with a model ("simulated" throttling); the main table uses that default.

| Page, preset: measure (simulated)          | Old core 11-28   | Round 1              | Old core 12-06   | 12-06          |
| ------------------------------------------ | ---------------- | -------------------- | ---------------- | -------------- |
| Workspace, desktop: score                  | 96               | 97                   | 96               | 98             |
| Workspace, desktop: FCP / LCP              | 595 / 1,320 ms   | **751** / 1,230 ms   | 588 / 1,315 ms   | 251 / 1,078 ms |
| Workspace, desktop: TBT                    | 0 ms             | **6 ms**             | 0 ms             | 0 ms           |
| Board, desktop: score                      | 74               | 84                   | 82               | 93             |
| Board, desktop: FCP / LCP                  | 570 / 2,343 ms   | **749** / 1,700 ms   | 586 / 2,343 ms   | 247 / 1,431 ms |
| Board, desktop: TBT                        | 308 ms           | 237 ms               | 195 ms           | 109 ms         |
| Board, desktop: time to interactive        | 2,473 ms         | **2,703 ms**         | 2,346 ms         | **2,720 ms**   |
| Workspace, mobile: score                   | 61               | 61                   | 70               | 100            |
| Workspace, mobile: FCP / LCP               | 2,822 / 8,252 ms | **3,842** / 7,569 ms | 2,650 / 8,265 ms | 910 / 910 ms   |
| Workspace, mobile: TBT                     | 385 ms           | 241 ms               | 69 ms            | 64 ms          |
| Board, mobile: score                       | 63               | **57**               | 65               | 76             |
| Board, mobile: FCP (= LCP)                 | 2,717 ms         | **3,846 ms**         | 2,646 ms         | 907 ms         |
| Board, mobile: TBT                         | 1,260 ms         | 736 ms               | 1,091 ms         | 892 ms         |
| Board, mobile: time to interactive         | 13.2 s           | **14.8 s**           | 12.4 s           | **14.4 s**     |
| Workspace, both presets: unused JavaScript | 555 KB           | 532 KB               | 555 KB           | **1.03 MB**    |

Source: `lighthouse.<page>-<preset>.median` in the same four files (`.score` and `.audits.<id>`; summary groups `lighthouse-*`); full Lighthouse reports are kept locally under `.system_generated/proof/lhr/` (not in git).

**A second reading with applied throttling.** Firestore keeps a long-lived channel open, so the network never goes quiet and every board trace runs to Lighthouse's 45 s cap. The simulated model cannot see past that channel, and its board-mobile time to interactive (14.4 vs 12.4 s) contradicts what a run with applied ("devtools") throttling observes: that run slows the real page's network and CPU to the same mobile profile and measures what happens. Both cores were measured that way on the same afternoon, 3 runs per page and preset (`options.lhThrottling` is `devtools` in both files):

| Page, preset: measure (applied throttling) | Old core 12-06    | 12-06            |
| ------------------------------------------ | ----------------- | ---------------- |
| Workspace, desktop: score                  | 99                | 100              |
| Workspace, desktop: FCP / LCP              | 446 / 989 ms      | 268 / 312 ms     |
| Board, desktop: score                      | 88                | 94               |
| Board, desktop: FCP / LCP                  | 418 / 1,699 ms    | 291 / 1,112 ms   |
| Board, desktop: TBT                        | 190 ms            | 175 ms           |
| Board, desktop: time to interactive        | 1,719 ms          | 1,050 ms         |
| Workspace, mobile: score                   | 50                | 76               |
| Workspace, mobile: FCP / LCP               | 6,726 / 11,747 ms | 2,662 / 2,745 ms |
| Workspace, mobile: TBT                     | 112 ms            | **436 ms**       |
| Workspace, mobile: time to interactive     | 11.3 s            | **11.8 s**       |
| Board, mobile: score                       | 43                | 65               |
| Board, mobile: FCP (= LCP)                 | 6,706 ms          | 2,616 ms         |
| Board, mobile: TBT                         | 1,174 ms          | 1,128 ms         |
| Board, mobile: time to interactive         | 17.8 s            | 11.1 s           |

Sources: [`proof-vitals-old-gaps-devtools-2026-12-06.json`](metrics/proof-vitals-old-gaps-devtools-2026-12-06.json) and [`proof-vitals-new-gaps-devtools-2026-12-06.json`](metrics/proof-vitals-new-gaps-devtools-2026-12-06.json), `lighthouse.<page>-<preset>.median.score` and `.median.audits.<id>`. Speed Index is left out of this table: the old core's applied-throttling board-mobile Speed Index (2,035 ms) is lower than its own first paint (6,706 ms), so the measure does not describe these pages well.

What this shows:

- **Every score is up in both modes**, and first paint is 2.3–2.9× earlier than on the old core (1.4–2.6× with applied throttling). The static loader is what Lighthouse paints first, and on the mobile board page its LCP is that same element, because a drawing canvas does not count for LCP. Board LCP is therefore a weak measure for this app; the "Ready" time in the Web Vitals table is the one that matters.
- **Board TBT is now lower than the old core's in both presets** (simulated desktop 109 vs 195 ms, mobile 892 vs 1,091 ms). In the 11-29 pair mobile TBT was higher (1,356 vs 1,157 ms). The old core's own value also moved between runs (1,260, 1,157, 860 and 1,091 ms), so part of the change is the machine.
- **Board time to interactive depends on the mode.** Simulated, the new core is later (mobile 14.4 vs 12.4 s, desktop 2,720 vs 2,346 ms). Applied, it is earlier (mobile 11.1 vs 17.8 s, desktop 1,050 vs 1,719 ms). Desktop JavaScript boot-up is 955 vs 1,008 ms (`audits.bootup-time`), and the new core transfers 20 % fewer bytes on the board page (2.35 vs 2.93 MB).
- **The workspace carries more JavaScript.** Its unused JavaScript nearly doubled (1.03 MB vs 555 KB) and its total byte weight is 12 % higher on desktop and 6 % on mobile, because it prefetches the editor (below). Its simulated mobile TBT is now a little lower (64 vs 69 ms); with applied throttling it is higher (436 vs 112 ms). Its desktop LCP is 1,078 ms, up from 256 ms on 11-29 ([`proof-vitals-new-final-2026-11-29.json`](metrics/proof-vitals-new-final-2026-11-29.json)) but still below the old core's 1,315 ms.

### What the final 12-06 round changed, and what is left

The morning round of 12-06 left these speed gaps: board time to interactive and desktop TBT, workspace JavaScript weight and mobile TBT, and an initial page load reported as 62 KB larger. `4bc6a19` worked on them, `6ba6d34` reverted one part, and `bd4e211` added the applied-throttling option:

| Change                                                                                                                                                                                                     | Commit    | Effect                                                                                                                                                                                                     |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Auth no longer loads Google's sign-in iframe script (`apis.google.com`) before the signed-in user is known. `lib/firebase.ts` sets up auth without the popup/redirect resolver; `auth-context.tsx` passes it to the popup sign-in. | `4bc6a19` | On a mobile browser that script held up every board open by 0.4–1.6 s (commit message). In the Lighthouse board-mobile trace inspected for the fix, the first board render moved from about 2.5 s to about 0.8 s. |
| The background font preload (ten files, 1.28 MB) waits 15 s after the editor's first paint and skips Save-Data and 2G connections. Opening the font picker loads the fonts at once.                       | `4bc6a19` | The board page downloads 1,020 KB of app files during the Web Vitals run, down from 2,304 KB in the morning (old core 2,298 KB; `vitals.board.median.appKbDown`).                                           |
| Board URLs fetch the editor chunks at once, as low-priority modulepreloads, instead of after first paint. Fetching does not run them, so first paint does not wait.                                       | `4bc6a19` | The editor download no longer starts only after first paint on the way to an interactive board (`editorChunkHintsPlugin` in `apps/whiteboard/vite.config.ts`).                                              |
| A delta of 32 KiB or more that is at least half the base's size is written as a full base.                                                                                                                 | `4bc6a19` | Every later reader of that board downloads fewer bytes. This report has no separate measurement of it.                                                                                                    |
| The initial-load counter in `scripts/measure/static/bundle.mjs` counts only what `index.html` loads up front and reports hinted chunks apart.                                                             | `4bc6a19` | Initial page load 534 vs 879 KB (gzip), below.                                                                                                                                                             |

**The initial page load was never worse; the counter was wrong.** The morning round reported 942 vs 879 KB and listed it as worse. The counter counted the editor chunks named in an inline prefetch-hint script as part of the initial load, although the page only fetches them later. Counted correctly, the new core loads 534 KB up front and hints 407 KB for later; 534 + 407 KB is, to within a kilobyte, the morning's 942 KB (`static.bundle.totals.initialLoad.gzip` and `.hinted.gzip` in `proof-new-gaps-2026-12-06.json`). The old core hints nothing and stays at 879 KB. All JavaScript together is about the same (2.94 vs 2.93 MB, `static.bundle.totals.js.gzip`).

**Tried and reverted: one query for the load read and the live delta listener.** `4bc6a19` let the board's load read and its delta listener share one Firestore query, which saves a second download of the pending deltas on every open. `6ba6d34` reverted it: while the listener runs, a server read on the same query returns the listener's view, which can lag a delta just committed (section 1). So each open still downloads the pending deltas twice. A follow-up idea is to load the board from the listener's first snapshot instead of a separate read.

**What is left, and why:**

- **Simulated board time to interactive** (mobile 14.4 vs 12.4 s, desktop 2,720 vs 2,346 ms). The simulated model cannot see past the open Firestore channel, and the applied-throttling run, which observes the real page, has the new core interactive earlier on both presets. Both readings are reported; the main table keeps the simulated one, in bold.
- **Workspace unused JavaScript and byte weight.** This is deliberate. After the workspace has loaded, it prefetches the editor chunks at idle priority, so opening a board later only has to evaluate them (`editorChunkHintsPlugin`). Lighthouse counts those bytes on the workspace.
- **Workspace mobile TBT with applied throttling** (436 vs 112 ms). The new core paints at 2.7 s and runs its JavaScript after that; the old core paints at 6.7 s, after its JavaScript has already run. TBT counts only long tasks after first paint, so the same kind of work counts against the new core and not against the old one. The same run has the new core's workspace interactive 0.5 s later (11.8 vs 11.3 s); this report does not break that down.

### New core on real Firebase (dev project, real network)

The old core cannot run on the dev project any more, so this section has the new core only. The Web Vitals run used the same scripts against the dev Firebase project, a `coretest-` test user, and 5 Web Vitals repeats and 3 Lighthouse runs per page and preset.

| Measure (median)                         | Workspace, round 1          | Workspace, 12-06            | Board, round 1                       | Board, 12-06                 |
| ---------------------------------------- | --------------------------- | --------------------------- | ------------------------------------ | ---------------------------- |
| Ready                                    | 1,922 ms                    | 2,940 ms                    | 2,559 ms                             | 3,616 ms                     |
| FCP / LCP                                | 176 / 844 ms                | 64 / 184 ms                 | 200 / 2,568 ms                       | 60 / 3,632 ms                |
| Total Blocking Time during load          | 0 ms                        | 0 ms                        | 70 ms                                | 70 ms                        |
| INP                                      | 48 ms                       | 32 ms                       | 672 ms (Share dialog)                | 48 ms                        |
| Backend requests / data during load      | 7 / 2 KB                    | 8 / 3 KB                    | 24 / 14 KB                           | 25 / 27 KB                   |
| JS heap after interactions               | 10.4 MB                     | 9.7 MB                      | 21.6 MB                              | 16.0 MB                      |
| Lighthouse desktop: score, LCP, TBT, CLS | 91, 1,732 ms, 0 ms, 0.076   | 98, 1,073 ms, 0 ms, 0       | 85, 2,207 ms, 139 ms, 0.000          | 83, 2,131 ms, 169 ms, 0.000  |
| Lighthouse mobile: score, LCP, TBT, CLS  | 57, 8,663 ms, 144 ms, 0.140 | 84, 3,917 ms, 79 ms, 0      | 60, 3,845 ms, 573 ms, 0.000          | 80, 907 ms, 528 ms, 0        |
| Machine CPU busy, median / max           | 7 % / 34 %                  | 8 % / 34 %                  | 7 % / 34 %                           | 8 % / 34 %                   |

Sources: [`proof-vitals-new-dev-2026-11-28.json`](metrics/proof-vitals-new-dev-2026-11-28.json) and [`proof-vitals-new-gaps-dev-2026-12-06.json`](metrics/proof-vitals-new-gaps-dev-2026-12-06.json), `vitals.*.median`, `lighthouse.*.median` and `machineLoad`. The 11-29 run (busy machine, median CPU 24 %) is in [`proof-vitals-new-final-dev-2026-11-29.json`](metrics/proof-vitals-new-final-dev-2026-11-29.json) and the 12-06 morning run in [`proof-vitals-new-delta-dev-2026-12-06.json`](metrics/proof-vitals-new-delta-dev-2026-12-06.json). The script builds this run from the working tree; the file records `6ba6d34` with 9 changed files, which were only this round's new metrics files (`.system_generated/proof-p2-gaps-devtree-status.txt`).

What carries over: the Share-dialog INP is gone on real Firebase too (672 → 48 ms; the slowest Share close is 32 ms), the workspace no longer shifts its layout while the board list arrives (CLS 0.076 → 0 on desktop and 0.140 → 0 on mobile), and every Lighthouse score except board desktop is up. The workspace mobile Lighthouse score moved a lot between its 3 runs (76, 84 and 99; LCP 0.9 to 5.9 s), so its 84 is a loose figure (the morning run gave 96).

**Real-dev load is slower than in round 1.** Ready is 2.9 vs 1.9 s on the workspace and 3.6 vs 2.6 s on the board. Both runs had a quiet machine (median CPU 8 % and 7 %) and spent about the same script time on the board load (`scriptDurationSLoad` 0.33 vs 0.35 s), so the extra time is spent waiting on the network or the backend, not on the processor. Board desktop Lighthouse is also slightly worse than in round 1 (score 83 vs 85, TBT 169 vs 139 ms). The script does not break the wait down.

**Stress on real dev.** A separate script ([`tests/v2-dev/core-stress.mjs`](../../tests/v2-dev/core-stress.mjs)) ran `6ba6d34` against the dev project with delta saves on:

| Real-dev stress, 2026-12-06 (`6ba6d34`)                       | Result                                                                                                  |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Cold open until every element shows: 300 / 5,000 / 50,000     | 3.9 s / 6.8 s / 13.6 s                                                                                  |
| Longest main-thread task during that open: 5,000 / 50,000     | 1.3 s / 3.0 s                                                                                           |
| 5 editors for 60 s                                            | 0 lost, 0 resurrected, 0 wrong position; no commit or delta errors; 98 saves/min. The tabs agreed with each other but not with the saved board on one element (below). |
| 10 editors for 60 s                                           | 0 lost, 0 resurrected, 0 wrong position; one transient `unavailable` delta error, retried; 155 saves/min. The same one-element disagreement. |
| One person editing fast (4 patterns, 60 s each)               | 19–30 saves/min, 0.3–1.2 KB per save, about 1 head write/min, 0 conflicts                                |

With several editors on the same shapes, some live-room writes lose a compare-and-swap race to a newer write of the same element by another editor (48 of 582 with 5 editors, 156 of 1,141 with 10; `counters.roomWriteLost` / `.roomWrite`). That is the design (last writer wins per element); none failed (`roomWriteFail` 0) and the end state lost nothing.

**The tabs and the saved board did not fully converge.** In both concurrency runs every tab agreed with every other tab at the end, but all of them differed from the saved board (base plus folded deltas) on one shared element, `shared-6`, within the 180 s the script waits (`convergedAfterS` null). The morning run converged 1 s after editing stopped. Section 4 describes the cause and the fix (`4976025`), and the six passes after it that matched exactly.

Sources (kept locally, not in git): `.system_generated/proof-gaps/stress/core-size-2026-12-06T12-12-48-220Z.json` (`result[].coldOpen.elementsMs`, `.coldOpen.longtasks.maxMs`), `core-concurrency-…json` (`result[].convergedAfterS`, `.divergence`, `.correctness`, `.commitErrors`, `.counters.deltaError`, `.counters.putScene`, `.savesPerMin`), `core-rapid-…json` (`result[].savesPerMin`, `.bytesPerSave`, `.headWritesPerMin`, `.conflicts`) and `run.log` in the same folder. No page errors were recorded. The morning round's run is in `.system_generated/proof-delta2/stress/`.

**Open times vary between runs.** The morning run of 12-06 (`697056d`) opened 300 / 5,000 / 50,000 elements in 4.6 / 6.3 / 12.3 s; this run took 3.9 / 6.8 / 13.6 s. One is faster and two are slower, within run-to-run noise. Earlier dev runs of the delta-saves work, before the reopen fix `b30c663` (2026-11-30, early morning), opened 5,000 elements in 19.7 s and 50,000 in 51.3 s; with delta saves switched off, 5,000 took 13.8 s (`.system_generated/stress-p4/` and `stress-p4-off/`, `result[].coldOpen.elementsMs`). A size-only run on the 12-06 morning (`.system_generated/stress-p6/`, 11:36 local time) measured 12.5 s and 28.7 s for 5,000 and 50,000 elements. It ran while local containers were still loading the machine: its main-thread long tasks during the open were 2.3–3× those of the morning round's run (`result[].coldOpen.longtasks.totalMs` 7.6 vs 3.3 s at 5,000, 19.5 vs 6.4 s at 50,000). Read the open times above as one run, not a settled value.

## 4. Where the new core is not better, and other caveats

**Not better, or worse:**

- **Board page time to interactive, simulated Lighthouse,** is later: 14.4 vs 12.4 s on mobile and 2,720 vs 2,346 ms on desktop. With applied throttling it is earlier (11.1 vs 17.8 s and 1,050 vs 1,719 ms); section 3 explains why the two modes disagree. Simulated board desktop Speed Index is 1,344 vs 1,217 ms. Board TBT is no longer worse in either preset (desktop 109 vs 195 ms, mobile 892 vs 1,091 ms).
- **The workspace page** carries nearly twice the unused JavaScript (1.03 MB vs 555 KB), 7 % more app assets (952 vs 891 KB) and 12 % more bytes in Lighthouse desktop (6 % on mobile), because it prefetches the editor at idle. It downloads 30 vs 9 KB of backend data on load (17 KB on 11-29) and is ready 15 ms later (336 vs 321 ms). With applied mobile throttling its TBT is 436 vs 112 ms and its time to interactive 11.8 vs 11.3 s (section 3). Its simulated mobile TBT is no longer worse (64 vs 69 ms).
- **Every board open downloads its pending deltas twice**, once for the load read and once for the live listener. The attempt to share one query was reverted because it could return a view that lags a just-committed delta (section 3).
- **Small differences on the board page:** unused JavaScript 528 vs 503 KB, DOM nodes after load 1,074 vs 1,064, longest task during load 137 vs 134 ms, and Lighthouse desktop server response 3 vs 2 ms. TTFB on the local server is 0.1 ms higher on both pages (board 2.6 vs 2.5 ms, workspace 2.5 vs 2.4 ms).
- **Whole-app size.** The whole app is 1 % larger than the old core (28,380 vs 28,197 lines; the TypeScript counter says 28,311 vs 28,104), because the board core grew by about 1,340 lines since 11-29, when delta saves were added. The board core alone is still 7 % smaller.
- **Real-dev load is slower than in round 1** (Ready 2.9 vs 1.9 s on the workspace, 3.6 vs 2.6 s on the board) on an equally quiet machine. There is no old-core value to compare with on real Firebase.
- **SonarQube leftovers.** The whole app keeps 8 extended-profile findings (5 in the default profile) left on purpose and one `NOSONAR` line (section 2); the board core has none. Test code is 37 % larger than the old core's and keeps 10 bugs (S2871), 8 vulnerabilities kept for the reasons in section 2, and 10 functions above cognitive complexity 15 (old tests: 3).
- **Known limits of the new core on real Firebase.** Round 1's testing ([`proof-evidence-2026-11-28.json`](metrics/proof-evidence-2026-11-28.json), `newCore.knownLimits`) set a 2.5 s target for a board's cold open; it is still not met (300 elements: 3.6 s in the Web Vitals run, 3.9 s in the stress run). Opening a 50,000-element board takes 13.6 s and still blocks the screen for up to 3.0 s at a time (round 1: about 3 s). The other limit round 1 recorded, about 21 saves per minute per board with 10 editors, is gone with delta saves: 155 saves per minute with 10 editors, nothing lost.

**Edge case found in this round, and fixed (`4976025`): a tie at one version left the losing stamp saved.** In both concurrency runs of the final round (5 and 10 editors), every tab agreed with every other tab, but not with the saved board on one shared element (`shared-6`): same version, different `versionNonce` (5 editors: tabs 2:365230672, saved 2:1064619541; 10 editors: tabs 3:721024376, saved 3:1921156612). The tabs held the tie winner (the lower nonce wins, `merge.ts`, client and server); the saved board held the loser.

- **Content was never lost.** A stress check that also compares content (transport stamps excluded, as the app's `contentSignature`; `4da0ef2`) showed the two copies always had the same content: in three more runs before the fix, content matched within 3 s in 6 of 6 passes, and 4 of 6 passes left only a stamp difference (`.system_generated/tie-check/r1..r3`, `result[].stampOnlyDifferences`). The editors set shared elements to values from small sets, so two people often make the same change at once.
- **Cause.** The dirty check ignores transport fields (B35: a copy with the same content is not saved again). When the winner's author learned of the saved losing copy before its own save ran, the winner had "the same content" as the saved board, so neither its author nor the peer fallback saved it. A unit test reproduces that exact order (`tests/v2-client/delta-saves.test.ts`, "the winner learns of the saved copy before its own save runs") and fails without the fix (saved `[2,900,5]`, want `[2,100,5]`).
- **Fix.** A copy that wins a tie at the same version now counts as unsaved even with the same content, so its stamp is saved once (`apps/whiteboard/src/features/board-core/dirty.ts`). A version bump with the same content (Excalidraw's re-index on open) has a higher version and is unaffected. Tests also cover a tie with different content, a vanished author (the peer fallback saves the winner) and no re-save loop.
- **After the fix**, three real-dev concurrency runs (6 passes, 5 and 10 editors, one tab offline for 20 s each) matched the saved board exactly, stamps included, 2-3 s after editing stopped; 0 lost, 0 resurrected, 0 wrong position; the only errors were transient `unavailable` delta writes, retried (`.system_generated/tie-check2/r1..r3`). Dev suites at `4976025`: E2E 25/25, security 975/975, server 142/142; client unit tests 166/166.

**About the measurements:**

- **Emulators, not production.** Side-by-side numbers come from the local Firebase emulators, which have no network delay and run every Cloud Function on the laptop. They compare the two cores fairly but are not production latencies; the real-dev section shows the new core on real Firebase. The old core can no longer run against real Firebase.
- **One machine, quiet this time.** Every 12-06 run had a quiet machine (section 3). The 11-29 round did not for its scenario timings and its real-dev run, which is why some of its numbers differ from this round's.
- **One commit for the 12-06 column.** Every 12-06 number measured `6ba6d34`. The old core's timing was measured again the same afternoon; its SonarQube, code-metric and stability results are reused from round 1.
- **The old core was measured on each day.** Its numbers differ between runs (11-28, 11-29, 12-06 morning, 12-06 final: board mobile Lighthouse score 63, 64, 67 and 65, board mobile TBT 1,260, 1,157, 860 and 1,091 ms, board INP 64, 56, 656 and 64 ms; Cloud Function calls per edit 22 on 11-28 vs 13 on 12-06). Each new-core value is compared with the old-core value from the same run.
- **Two Lighthouse modes.** The main Lighthouse table uses simulated throttling, Lighthouse's default, as every earlier round did. The applied-throttling table is a second, observed reading from the same afternoon with 3 runs per page and preset instead of 5.
- **Test build.** The measured app is the minified production build with one flag forced on (`import.meta.env.DEV`) so the scripts can read the scene; about five code branches differ from the shipped build, the same for both cores.
- **Lighthouse warnings.** Every Lighthouse run warns that the page "loaded too slowly to finish": Firestore keeps a connection open, so the network never goes quiet and every board trace runs to the 45 s cap. The metrics are still computed from the trace and both cores have the same open connection, but the simulated time to interactive is not reliable for the board page (section 3).
- **Generated content.** Boards are filled with simple generated shapes, not real drawings.
- **Collaboration latency** ("edit visible in the other tab") is not compared: the new core sends a shape to other people while it is still being drawn, so the old definition (from mouse release) gives negative numbers.
- **Old-core numbers from earlier reports** ([final-report.md](final-report.md), 2026-11-22/27) differ slightly from this report's because the machine was busier then.
- **Other files in [`metrics/`](metrics/).** `proof-*-delta-*` are the morning round of 12-06 (timing at `697056d`, static at `bdf9275`). `proof-*-final-*` and `proof-*-final2-*` are the 11-29 round (commit `e9166e5`): `final` is its first scenario pass and `final2` the rerun. `proof-*-r2-*` and `proof-*-r3-*` are rounds 2 and 3; `proof-vitals-trackr-*` are the Lighthouse runs behind `9cd3ac3`; `proof-*-new-head-*` are from a phase-1 run on an intermediate commit (`bf120a0`). None of them feed the 12-06 tables except where named.

## How to reproduce

Everything runs from the repository root on Windows or Linux with Node 22, pnpm, Chrome and Java 21+ (for the emulators). The measuring scripts never check out a commit; they extract it with `git archive`. The old core's SonarQube, code-metric and stability results are reused from round 1 (`--old-static old`; produced by `sonar.mjs scan --label old --ref aa5fa0b`, `code-metrics.mjs --label old --ref aa5fa0b` and `stability.mjs --label old --ref aa5fa0b --s7-runs 10 --converge-runs 10`); everything else was measured again on 12-06, all at `6ba6d34` for the new core.

```powershell
node scripts/proof/setup-tools.mjs                       # Lighthouse, web-vitals, SonarQube and scanner (SHA-256 checked)
node scripts/proof/code-metrics.mjs --label new-gaps --ref 6ba6d34
node scripts/proof/sonar.mjs start
node scripts/proof/sonar.mjs scan --label new-gaps --ref 6ba6d34                   # extended profile
node scripts/proof/sonar.mjs scan --label new-gaps --ref 6ba6d34 --profile core    # default profile
node scripts/proof/sonar.mjs export --label new-gaps
node scripts/proof/sonar.mjs stop
node scripts/proof/stability.mjs --label new-gaps --ref 6ba6d34 --s7-runs 10 --converge-runs 10
bash scripts/proof/phase2-timing.sh 6ba6d34 -gaps 7     # idle check, then Web Vitals + simulated Lighthouse (old, new), scenarios (old, new, 7 repeats), real-dev vitals
node scripts/proof/browser-metrics.mjs --label old-gaps-devtools --ref aa5fa0b --skip-vitals --lh-throttling devtools --lh-repeats 3   # applied throttling, old core
node scripts/proof/browser-metrics.mjs --label new-gaps-devtools --ref 6ba6d34 --skip-vitals --lh-throttling devtools --lh-repeats 3   # applied throttling, new core
node tests/v2-dev/core-stress.mjs --only=size,concurrency,rapid --sizes=300,5000,50000 --conc=5,10 --conc-secs=60 --rapid-secs=60 --out=<dir>   # needs the dev Vite server on :5173
node scripts/proof/summarize.mjs --old old-gaps --old-static old --new new-gaps --new-dev new-gaps-dev --old-measure docs/rework/metrics/proof-old-gaps-2026-12-06.json --new-measure docs/rework/metrics/proof-new-gaps-2026-12-06.json --out proof-summary-gaps
node scripts/proof/report-tables.mjs docs/rework/metrics/proof-summary-gaps-2026-12-06.json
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
