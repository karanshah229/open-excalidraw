# Metrics: proof-new-final2 (2026-11-29)

Measured tree: committed snapshot `e9166e5` (harness run from `71b2001`).

## Static

| Metric                                    | Value    |
| ----------------------------------------- | -------- |
| Source lines (TS/TSX/CSS/JS, production)  | 37725    |
| Code lines (non-blank, non-comment)       | 31858    |
| Cloud Functions exported                  | 19       |
| firestore.rules                           | 12.9 KB  |
| database.rules.json                       | 22.0 KB  |
| storage.rules                             | 4.6 KB   |
| Functions measured (complexity)           | 3217     |
| Cyclomatic complexity: total              | 8348     |
| Cyclomatic complexity: p95                | 8        |
| Cyclomatic complexity: max                | 35       |
| Functions with complexity > 20            | 4        |
| `any` occurrences                         | 194      |
| Bundle JS (gzip)                          | 2.93 MB  |
| Bundle JS (raw)                           | 9.02 MB  |
| Initial load JS+CSS (gzip)                | 935.5 KB |
| Third-party packages in bundle            | 160      |
| Declared dependencies (all workspaces)    | 23       |
| Declared devDependencies (all workspaces) | 19       |
| Lockfile packages                         | 1173     |

## Runtime (medians, emulators)

| Metric                                      | Value    |
| ------------------------------------------- | -------- |
| S1 create -> canvas ready                   | 988 ms   |
| S1 first edit -> Synced                     | 545 ms   |
| S1 callables (whole flow)                   | 1        |
| S2 cold open (300 el.)                      | 1184 ms  |
| S2 cold open backend bytes down             | 16.3 KB  |
| S2 warm reload                              | 868 ms   |
| S3 single edit -> Synced                    | 473 ms   |
| S3 single edit -> settled                   | 473 ms   |
| S3 callables per edit                       | 0        |
| S3 backend bytes up per edit                | 2.0 KB   |
| S4 burst: callables (50 edits)              | 0        |
| S4 burst: backend bytes up                  | 43.2 KB  |
| S4 burst: last edit -> Synced               | 1111 ms  |
| S5 2k: save -> Synced                       | 775 ms   |
| S5 2k: save bytes up                        | 866.9 KB |
| S5 2k: cold open                            | 2521 ms  |
| S5 2k: open bytes down                      | 898.6 KB |
| S5 5k: save -> Synced                       | 917 ms   |
| S5 5k: save bytes up                        | 931.3 KB |
| S5 5k: cold open                            | 7444 ms  |
| S5 5k: open bytes down                      | 943.8 KB |
| S6 history: open dialog                     | 216 ms   |
| S6 history: preview newest                  | 349 ms   |
| S6 history: preview older                   | 187 ms   |
| S6 history: restore                         | 512 ms   |
| S7 collab latency p50                       | -42 ms   |
| S7 collab latency p95                       | -30 ms   |
| S7 RTDB bytes sent per edit                 | 3.4 KB   |
| S8 Firestore docs created per single edit   | 0        |
| S8 Firestore docs created per 50-edit burst | 0        |
| S8 Firestore docs created per 2k save       | 0        |
| S8 Storage objects created per 2k save      | 6        |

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
