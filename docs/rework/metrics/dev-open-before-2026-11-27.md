# Metrics: dev-open-before (2026-11-27)

Measured tree: working tree at `865a264` + 29 uncommitted files.

## Runtime (medians, real dev Firebase)

| Metric                                      | Value   |
| ------------------------------------------- | ------- |
| S1 create -> canvas ready                   | 13.1 s  |
| S1 first edit -> Synced                     | 2711 ms |
| S1 callables (whole flow)                   | 4       |
| S2 cold open (300 el.)                      | 7609 ms |
| S2 cold open backend bytes down             | 15.8 KB |
| S2 warm reload                              | 7022 ms |
| S3 single edit -> Synced                    | n/a     |
| S3 single edit -> settled                   | n/a     |
| S3 callables per edit                       | n/a     |
| S3 backend bytes up per edit                | n/a     |
| S4 burst: callables (50 edits)              | n/a     |
| S4 burst: backend bytes up                  | n/a     |
| S4 burst: last edit -> Synced               | n/a     |
| S5 2k: save -> Synced                       | n/a     |
| S5 2k: save bytes up                        | n/a     |
| S5 2k: cold open                            | n/a     |
| S5 2k: open bytes down                      | n/a     |
| S5 5k: save -> Synced                       | n/a     |
| S5 5k: save bytes up                        | n/a     |
| S5 5k: cold open                            | n/a     |
| S5 5k: open bytes down                      | n/a     |
| S6 history: open dialog                     | 823 ms  |
| S6 history: preview newest                  | 1553 ms |
| S6 history: preview older                   | 551 ms  |
| S6 history: restore                         | 3921 ms |
| S7 collab latency p50                       | n/a     |
| S7 collab latency p95                       | n/a     |
| S7 RTDB bytes sent per edit                 | n/a     |
| S8 Firestore docs created per single edit   | n/a     |
| S8 Firestore docs created per 50-edit burst | n/a     |
| S8 Firestore docs created per 2k save       | n/a     |
| S8 Storage objects created per 2k save      | n/a     |

## Correctness (round trip in a fresh context)

| Scenario   | Result |
| ---------- | ------ |
| s1_create  | pass   |
| s2_open    | pass   |
| s6_history | pass   |
