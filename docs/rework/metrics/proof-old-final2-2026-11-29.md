# Metrics: proof-old-final2 (2026-11-29)

Measured tree: committed snapshot `aa5fa0b` (harness run from `71b2001`).

## Static

| Metric                                    | Value    |
| ----------------------------------------- | -------- |
| Source lines (TS/TSX/CSS/JS, production)  | 35699    |
| Code lines (non-blank, non-comment)       | 33025    |
| Cloud Functions exported                  | 41       |
| firestore.rules                           | 14.0 KB  |
| database.rules.json                       | 45.8 KB  |
| storage.rules                             | 2.5 KB   |
| Functions measured (complexity)           | 2413     |
| Cyclomatic complexity: total              | 10151    |
| Cyclomatic complexity: p95                | 15       |
| Cyclomatic complexity: max                | 213      |
| Functions with complexity > 20            | 81       |
| `any` occurrences                         | 254      |
| Bundle JS (gzip)                          | 2.93 MB  |
| Bundle JS (raw)                           | 9.03 MB  |
| Initial load JS+CSS (gzip)                | 879.4 KB |
| Third-party packages in bundle            | 160      |
| Declared dependencies (all workspaces)    | 23       |
| Declared devDependencies (all workspaces) | 18       |
| Lockfile packages                         | 835      |

## Runtime (medians, emulators)

| Metric                                      | Value    |
| ------------------------------------------- | -------- |
| S1 create -> canvas ready                   | 754 ms   |
| S1 first edit -> Synced                     | 9647 ms  |
| S1 callables (whole flow)                   | 26       |
| S2 cold open (300 el.)                      | 1655 ms  |
| S2 cold open backend bytes down             | 232.8 KB |
| S2 warm reload                              | 1107 ms  |
| S3 single edit -> Synced                    | 6677 ms  |
| S3 single edit -> settled                   | 6677 ms  |
| S3 callables per edit                       | 13       |
| S3 backend bytes up per edit                | 13.1 KB  |
| S4 burst: callables (50 edits)              | 19       |
| S4 burst: backend bytes up                  | 104.3 KB |
| S4 burst: last edit -> Synced               | 5995 ms  |
| S5 2k: save -> Synced                       | 17.0 s   |
| S5 2k: save bytes up                        | 4.61 MB  |
| S5 2k: cold open                            | 6900 ms  |
| S5 2k: open bytes down                      | 2.41 MB  |
| S5 5k: save -> Synced                       | 36.3 s   |
| S5 5k: save bytes up                        | 9.90 MB  |
| S5 5k: cold open                            | 7542 ms  |
| S5 5k: open bytes down                      | 4.35 MB  |
| S6 history: open dialog                     | 357 ms   |
| S6 history: preview newest                  | 794 ms   |
| S6 history: preview older                   | 576 ms   |
| S6 history: restore                         | 1418 ms  |
| S7 collab latency p50                       | 141 ms   |
| S7 collab latency p95                       | 502 ms   |
| S7 RTDB bytes sent per edit                 | 2.5 KB   |
| S8 Firestore docs created per single edit   | 30       |
| S8 Firestore docs created per 50-edit burst | 65       |
| S8 Firestore docs created per 2k save       | 46       |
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
| s7_collab      | fail   |
