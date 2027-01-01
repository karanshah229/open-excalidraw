# Risk register

A ranked list of the likely bugs, security holes, data-loss paths and cost risks found while documenting the codebase at commit `fcddd8b`, with their status after the core rework (branch `rework/simple-core`, Phase 3, 2026-11-22). Each row links to the area doc that has the full reasoning.

**How these were found.** By reading code, not by running it, unless marked **observed** (reproduced in the running app) or **verified** (re-checked by a second reader). Later rows were found by the ported test suites and the security probes.

**Severity.** *Critical*: security hole reachable today, or silent loss of user data. *High*: wrong data, a stuck board, or a security weakness that needs an unusual setup. *Medium*: visible bug, cost leak or reliability issue. *Low*: cosmetic, stale docs or dead code.

**Status values.** *Fixed (commit)*: fixed on `rework/simple-core`, not deployed. *Subject removed*: the code the risk lived in was deleted with the v1 core (client `69bfa2c`, server `eb8c8c1`). *Open*: still applies.

## Summary

| Severity | Open | Main open themes |
|---|---|---|
| Critical | 0 | — (C1–C5 fixed; #11 and #13 fixed; all undeployed) |
| High | 0 | — (the client bug-fix batch found by the ported suites is fixed in `4e903c4`; see [Fixed after Phase 3](#fixed-after-phase-3)) |
| Medium | 7 | MCP revision check and `share_board` defaults, stuck pending policy, silent workspace errors, local-mode bugs, polling cost |
| Low | many | Stale docs, dead code, cosmetic labels; see the area docs |

## Critical

| ID | Area | Risk | Status | Source |
|---|---|---|---|---|
| C1 | MCP bridge | The bridge WebSocket bound every interface with no Origin check or pairing token | Fixed (`2a59f2b`) | [security-fixes.md](../rework/security-fixes.md#c1-mcp-bridge) |
| C2 | Sharing | Link holders could read every invitee's and the owner's email from `boardShares`/`projectShares` | Fixed (`2a59f2b`): owner-only policies, email-free views | [security-fixes.md](../rework/security-fixes.md#c2-share-documents-leak-emails) |
| C3 | Sharing | Link and invited editors could rename, re-share or delete a project | Fixed (`2a59f2b`) | [workspace-projects-sharing R1](workspace-projects-sharing.md#9-observed-risks) |
| C4 | Collaboration | Any editor could rotate another tab's connection epoch | Fixed (`2a59f2b`), then subject removed (no epochs in v2) | [security-fixes.md](../rework/security-fixes.md) |
| C5 | Collaboration | Readers could write permanent fake `activeSessions` lobby records | Fixed (`2a59f2b`), then subject removed (no lobby in v2) | [security-fixes.md](../rework/security-fixes.md) |

## Found after Phase 3

| ID | Area | Risk | Status | Source |
|---|---|---|---|---|
| S11 | Storage | Download-token URLs kept working after a reader lost access | Fixed (`cbee537`). Tokens leaked before deploy stay valid until the board's next access narrowing; a one-off revocation run is advisable | [security-fixes.md #11](../rework/security-fixes.md#11-storage-token-urls-outlive-revocation) |
| S13 | Collaboration | A link viewer could back-date room sessions to take live-editor slots | Fixed: rules (`cbee537`) and client ranking by `canEdit` (`4e903c4`) | [security-fixes.md #13](../rework/security-fixes.md#13-forged-room-joinedat) |
| V1 | Collaboration | A hidden tab that received one peer update swallowed every later edit while showing "Synced" | Fixed (`ca0c937`) | [realtime-collaboration.md](realtime-collaboration.md#5-user-visible-features) |
| V2 | Scenes | A CAS race reported as permission-denied blocked a collaborator until reload | Fixed (`fe2e2b0`) | [board-editor-and-scenes §6.2](board-editor-and-scenes.md#62-edit-and-save) |
| V3 | Scenes | The store replayed its own commit as a remote head, which could swallow the next edit | Fixed (`d70c5b5`) | [board-editor-and-scenes §6.2](board-editor-and-scenes.md#62-edit-and-save) |
| V4 | Scenes | The final frame of a slow gesture was never saved or broadcast (session state aliased Excalidraw's element objects) | Fixed (`a68dfa1`) | [v2-integration.md](../rework/v2-integration.md) |

### Fixed after Phase 3

The product issues the ported suites found, all fixed in `4e903c4` (client only):

| Area | Issue | Fix | Ledger |
|---|---|---|---|
| Local mode | Local-only boards could not open without a Firebase configuration | `useBoardSession` falls back to `localKeyValueBackend()` | contract item 47, B69 |
| Access | Access changes were not applied live in an open tab | The editor watches the board and project share views and the caller's member records, plus `workspace-changed`, and re-resolves access (debounced; unchanged results are no-ops) | B72, B73 |
| Access | An owner got "Could not load board" when the share-policy read timed out | The owner opens the own copy with `policyUnavailable` (no live room) and the editor retries the policy every 15 s; non-owners are still refused | B70 |
| Export | A board with no head and no local record could not be exported | Export migrates it through `ensureV2Head`, else uses the workspace's legacy local scene, else an empty scene; offline it fails with a clear message | — |
| Export | A missing cloud image was exported silently | `unavailableImageIds()`; the board fails, retryably, with "N image(s) could not be loaded from the cloud" | B80 |
| Sharing | `saveShareConfig` copied a local scene into the policy payload | Removed | — |
| Collaboration | Viewer sessions counted toward the 10-editor cap | Sessions carry `canEdit`; only `canEdit === true` sessions are ranked | S13 |

Also fixed after `4e903c4`: a local-only board's status is `pending` while a device write is in flight, so the leave guard warns then.

## High

| ID | Area | Risk | Status |
|---|---|---|---|
| H1 | Editor | Collab → solo save used a stale `appStateRef` and dropped the deletion ledger | Fixed in Phase 1 (`fc3513b`, regression test); code since replaced |
| H2 | Editor | `pendingSceneRef` survived board/account changes, so board A's scene could be saved into board B | Fixed in Phase 1 (`fc3513b`, regression test); code since replaced |
| H3 | Collaboration | No re-mint after a permission-denied write | Subject removed |
| H4 | History | After an ambiguous restore reply, other restores threw until the tab closed | Subject removed (restore is a normal save) |
| H5 | History | Listing capped at 512 branches | Subject removed (no branches) |
| H6 | History | One failing board aborted the hourly cleanup sweep | Subject removed; `cleanupV2Scenes` isolates per-board errors |
| H7 | History | Restore timeouts left large boards locked | Subject removed (no restore lock) |
| H8 | History | A restore discarded offline collaborators' unsynced work | Resolved by design: restores merge with offline edits by LWW |
| H9 | Backend | Generation-reset publish wrote no chunk references (latent loss) | Subject removed |
| H10 | Backend | Generation-reset checks missed generation rooms | Subject removed |
| H11 | Backend | Crashed repack/compaction jobs left boards stuck | Subject removed |
| H12 | Backend | Editors could create unlimited 512 KiB chunks | Subject removed; scene objects are ≤ 32 MiB, create-once |
| H13 | Slides / MCP | `set_slide_notes` failed with `BOARD_GENERATION_CONFLICT` on restored boards | Subject removed (notes carry no generation) |

## Medium

| ID | Area | Risk | Status | Source |
|---|---|---|---|---|
| M1 | Editor | Remote applies without `captureUpdate` folded into undo | Fixed in Phase 1 (`fc3513b`); v2 applies always use `NEVER` | [board-editor-and-scenes §5.5](board-editor-and-scenes.md#55-undo-and-redo) |
| M2 | Editor / MCP | A throwing operation left `operationRef` set and stopped scene publishing | Fixed in Phase 1 (`fc3513b`) | [slides-presentation-mcp](slides-presentation-mcp.md) |
| M3 | Editor | One unreadable image failed the whole board load | Subject removed (`scene-assets.ts`). Export now fails a board whose cloud image is missing instead of dropping it (`4e903c4`, B80) | — |
| M4 | Editor | Three full signatures and two ledger reconciles per change | Subject removed; v2 caches per-element signatures (`dirty.ts`) | — |
| M5 | MCP | `expectedRevision` is checked only on the MCP server against its cached revision; timed-out operations can still apply | Open | [slides-presentation-mcp](slides-presentation-mcp.md) |
| M6 | MCP | `share_board` has no client-side owner check and `inviteRole` defaults to `editor` | Open | [slides-presentation-mcp](slides-presentation-mcp.md) |
| M7 | Collaboration | Untyped presence fields could crash peers' avatar bars | Fixed: v2 presence rules type and limit every field, `https` avatars only | [realtime-collaboration §3](realtime-collaboration.md#3-rtdb-data-tree) |
| M8 | Collaboration | Rooms rarely compacted; epoch records leaked | Subject removed; daily room cleanup | — |
| M9 | Collaboration | Viewers counted in the lobby and could become the persist leader | Lobby removed; viewers never persist; viewer sessions no longer count toward the editor cap (`4e903c4`) | [realtime-collaboration C2](realtime-collaboration.md#9-observed-risks) |
| M10 | History / cost | `readContexts` writes and 2N downloads per N captures | Subject removed | — |
| M11 | Backend / cost | One `chunkReferences` doc per chunk per commit | Subject removed; one object + one head write per save | — |
| M12 | Workspace / cost | Home polls every 10 s; `listSharedProjects` queries projects one by one | Open (thumbnails now cost one object download each) | [workspace-projects-sharing R12](workspace-projects-sharing.md#9-observed-risks) |
| M13 | Sharing | `pending: true` can stay stuck if the access function dies mid-change | Open | [workspace-projects-sharing R4](workspace-projects-sharing.md#9-observed-risks) |
| M14 | Workspace | Create and delete failures only logged; directly shared boards missing from home | Open | [workspace-projects-sharing R6, R9](workspace-projects-sharing.md#9-observed-risks) |
| M15 | Local mode | Guest projects show "Shared" and can't be managed; board delete calls a callable that rejects guests | Open (observed) | [workspace-projects-sharing R7, R8](workspace-projects-sharing.md#9-observed-risks) |
| M16 | Collaboration | A reconnecting editor can lose its live-editor slot to a spectator (new server `joinedAt` on rejoin) | Open | [realtime-collaboration C1](realtime-collaboration.md#9-observed-risks) |
| M17 | History | The history dialog text said every version is kept 30 days and a restore hides later versions | Fixed: it now says named versions never expire and a restore adds a new version | [version-history H1](version-history.md#9-observed-risks) |

## Engineering and process risks

| ID | Risk | Status | Source |
|---|---|---|---|
| P1 | No CI, and `pnpm test` could not run on Windows | Fixed: Windows-safe runners (`f810f5d`) and `.github/workflows/ci.yml` (v2 suites added in `d698374`); it has run on GitHub since 2026-12-22 | [testing-and-tooling](testing-and-tooling.md), [ci-and-test-baseline](../rework/ci-and-test-baseline.md) |
| P2 | `image-persistence.test.mjs --live=production` uploads to production | Guarded: needs `ALLOW_PRODUCTION_WRITES=I_UNDERSTAND`. `tests/image-token-migration.py --apply` (v1 asset paths) still exists and is not guarded | [testing-and-tooling](testing-and-tooling.md) |
| P3 | `.worktreeinclude` copies production env files into every new worktree | Open | `.worktreeinclude` |
| P4 | Vite loads the committed `vite.config.js`, not `vite.config.ts` | Open | [app-shell-and-ui §7](app-shell-and-ui.md) |
| P5 | `functions/lib` is committed and there is no predeploy build | Open | [backend-functions §1](backend-functions.md#build-and-packaging) |
| P6 | Unauthenticated dev endpoints `/api/mcp/start` and `/stop` accept cross-site POSTs (dev server only) | Open | [app-shell-and-ui §9](app-shell-and-ui.md) |
| P7 | Older design docs describe superseded designs | Marked historical in Phase 3 | [existing-docs-index](existing-docs-index.md) |
| P8 | Migration code and `v2NoLegacyContent` must stay until every environment has run `migrate-all --apply` and purged legacy data. Production is done (2027-01-01); dev is not | Open (dev only) | [phase3-plan.md](../rework/phase3-plan.md) |

## Suggested order to tackle

1. **Re-run the full suite list** in [PROGRESS.md](../rework/PROGRESS.md) before deploying (last recorded results: [ci-and-test-baseline.md §0](../rework/ci-and-test-baseline.md#0-current-state-after-phase-3-2026-11-22)).
2. **Deploy in the order** in [phase3-plan.md](../rework/phase3-plan.md#deploy-order-for-the-user-nothing-is-deployed-from-this-branch), including the revocation triggers, the RTDB rules and a one-off token revocation (S11).
3. **Medium leftovers:** M5, M6 (MCP), M13 (stuck pending policy), M14–M16.
