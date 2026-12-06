# Metrics: proof-new-delta (2026-12-06)

Measured tree: committed snapshot `697056d` (harness run from `697056d`).

## Static

| Metric                                    | Value    |
| ----------------------------------------- | -------- |
| Source lines (TS/TSX/CSS/JS, production)  | 39712    |
| Code lines (non-blank, non-comment)       | 33198    |
| Cloud Functions exported                  | 20       |
| firestore.rules                           | 15.7 KB  |
| database.rules.json                       | 22.0 KB  |
| storage.rules                             | 4.6 KB   |
| Functions measured (complexity)           | 3435     |
| Cyclomatic complexity: total              | 8881     |
| Cyclomatic complexity: p95                | 7        |
| Cyclomatic complexity: max                | 35       |
| Functions with complexity > 20            | 4        |
| `any` occurrences                         | 196      |
| Bundle JS (gzip)                          | 2.94 MB  |
| Bundle JS (raw)                           | 9.04 MB  |
| Initial load JS+CSS (gzip)                | 941.8 KB |
| Third-party packages in bundle            | 160      |
| Declared dependencies (all workspaces)    | 23       |
| Declared devDependencies (all workspaces) | 19       |
| Lockfile packages                         | 1173     |

## Runtime (medians, emulators)

| Metric                                      | Value    |
| ------------------------------------------- | -------- |
| S1 create -> canvas ready                   | 462 ms   |
| S1 first edit -> Synced                     | 489 ms   |
| S1 callables (whole flow)                   | 1        |
| S2 cold open (300 el.)                      | 650 ms   |
| S2 cold open backend bytes down             | 21.4 KB  |
| S2 warm reload                              | 469 ms   |
| S3 single edit -> Synced                    | 460 ms   |
| S3 single edit -> settled                   | 460 ms   |
| S3 callables per edit                       | 0        |
| S3 backend bytes up per edit                | 940 B    |
| S4 burst: callables (50 edits)              | 0        |
| S4 burst: backend bytes up                  | 7.2 KB   |
| S4 burst: last edit -> Synced               | 1087 ms  |
| S5 2k: save -> Synced                       | 602 ms   |
| S5 2k: save bytes up                        | 880.9 KB |
| S5 2k: cold open                            | 1231 ms  |
| S5 2k: open bytes down                      | 983.2 KB |
| S5 5k: save -> Synced                       | 623 ms   |
| S5 5k: save bytes up                        | 968.7 KB |
| S5 5k: cold open                            | 1636 ms  |
| S5 5k: open bytes down                      | 1.13 MB  |
| S6 history: open dialog                     | 74 ms    |
| S6 history: preview newest                  | 174 ms   |
| S6 history: preview older                   | 117 ms   |
| S6 history: restore                         | 294 ms   |
| S7 collab latency p50                       | -40 ms   |
| S7 collab latency p95                       | -38 ms   |
| S7 RTDB bytes sent per edit                 | 3.1 KB   |
| S8 Firestore docs created per single edit   | 1        |
| S8 Firestore docs created per 50-edit burst | 4        |
| S8 Firestore docs created per 2k save       | 1        |
| S8 Storage objects created per 2k save      | 5        |

## Correctness (round trip in a fresh context)

| Scenario       | Result |
| -------------- | ------ |
| s1_create      | pass   |
| s2_open        | pass   |
| s3_single_edit | pass   |
| s4_burst       | pass   |
| s5_large       | pass   |
| s6_history     | pass   |
| s7_collab      | pass   |
