# Risk register

A ranked list of the likely bugs, security holes, data-loss paths and cost risks found while documenting the codebase at commit `fcddd8b`. Each row links to the area doc that has the full reasoning; the IDs in the **Source** column are that doc's own risk numbers.

**How these were found.** By reading code, not by running it. Only rows marked **verified** were re-checked against the code by a second reader. **Observed** means the behaviour was reproduced in the running app on `localhost:5173`. Everything else is a strong lead to confirm (a failing test or a reproduction) before fixing.

**Severity.** *Critical*: security hole reachable today, or silent loss of user data. *High*: wrong data, a stuck board, or a security weakness that needs an unusual setup. *Medium*: visible bug, cost leak or reliability issue. *Low*: cosmetic, stale docs or dead code.

## Summary

| Severity | Count | Main themes |
|---|---|---|
| Critical | 5 | Local MCP bridge open to the network; share data readable by link holders; link editors can manage whole projects; epoch hijack; lobby rule hole |
| High | 13 | Stale saves after collab ends, cross-board save, stuck restores, history listing cap, cleanup sweep stalls, latent chunk deletion |
| Medium | 15 | Undo folding in remote changes, MCP op stalls, image load fragility, Firestore cost, local-mode bugs |
| Low | many | Stale docs, dead code, cosmetic labels; see the area docs |

## Critical

All five were fixed on branch `rework/simple-core` in commit `2a59f2b` (not yet deployed); see [../rework/security-fixes.md](../rework/security-fixes.md) for the deploy order.

| ID | Area | Risk | Where | Status | Source |
|---|---|---|---|---|---|
| C1 | MCP bridge | The bridge WebSocket server binds every network interface (no `host`) and has no Origin check or pairing token. Any device on the same network, or any local process, can become the "browser adapter" (receive the agent's operations and forge results), or send `share_board` / `share_project` / `clear_canvas` to a signed-in tab, including the production site, which always tries `ws://127.0.0.1:8787` | `packages/mcp/src/index.ts:712`; `apps/whiteboard/src/routes/board-editor.tsx:2046-2555` | **fixed on `rework/simple-core` (2a59f2b)** | [slides-presentation-mcp §9.1](slides-presentation-mcp.md#91-security-local-bridge) |
| C2 | Sharing | Anyone who can read a board or project share, including signed-out link visitors, can `get` the whole `boardShares` / `projectShares` document, which contains every invitee's email and the owner's email. This bypasses the redaction the callables do | `firestore.rules:52-58` | **fixed on `rework/simple-core` (2a59f2b)** | [workspace-projects-sharing R2](workspace-projects-sharing.md#9-observed-risks) |
| C3 | Sharing | Any signed-in user who holds a project **link-editor** URL passes the `canManage` check, so they can rename, re-share or soft-delete the owner's project. There is no restore path, although the UI message promises one | `functions/src/project-access.ts:184-188`; `apps/whiteboard/src/features/workspace/workspace-api.ts:48` | **fixed on `rework/simple-core` (2a59f2b)** | [workspace-projects-sharing R1](workspace-projects-sharing.md#9-observed-risks) |
| C4 | Collaboration | `mintSceneConnectionEpoch` rotates the epoch for any `sessionId` without checking the record's `userId`. Session IDs are visible in presence, so any editor can knock another person's tab offline; that tab's writes are then silently denied | `functions/src/scene-connection-epoch.ts:58-62` | **fixed on `rework/simple-core` (2a59f2b)** | [realtime-collaboration R1](realtime-collaboration.md#rule-and-server-holes) |
| C5 | Collaboration | Any reader, including anonymous public-link visitors, can write permanent fake `activeSessions` records. This forces collaboration on for everyone, blocks compaction forever and defers generation reset | `database.rules.json:80-81` | **fixed on `rework/simple-core` (2a59f2b)** | [realtime-collaboration R3](realtime-collaboration.md#rule-and-server-holes) |

## High

| ID | Area | Risk | Where | Status | Source |
|---|---|---|---|---|---|
| H1 | Editor | When collaboration drops back to solo, the save uses `appStateRef`, which only tracks the selection, so it writes the load-time background and grid and drops the deletion ledger. "Make a copy" and Share use the same stale value | `board-editor.tsx:2803-2815`, `2953` | from area doc | [board-editor-and-scenes §9](board-editor-and-scenes.md#likely-bugs-and-races) |
| H2 | Editor | `pendingSceneRef` is not reset on board or account change and the component is not remounted on route change. After a failed flush plus "Leave anyway", board A's scene can be saved into board B | `board-editor.tsx:1432-1460`, `2892` | from area doc | [board-editor-and-scenes §9](board-editor-and-scenes.md#likely-bugs-and-races) |
| H3 | Collaboration | A client never re-mints after a permission-denied write. A peer admitted while the fence bumps `admissionEpoch` stops syncing with no visible error | `functions/src/scene-collaboration-fence.ts`; `collaboration-service.ts` | from area doc | [realtime-collaboration R2](realtime-collaboration.md#rule-and-server-holes) |
| H4 | History | After an ambiguous restore reply, any restore of a different version throws until the tab closes | `apps/whiteboard/src/features/history/history-service.ts:209-211` | from area doc | [version-history §9.1](version-history.md#91-bugs-races-and-stuck-states) |
| H5 | History | Listing is capped at 512 branches and branches are never cleaned, so a busy board loses history browsing | `functions/src/board-history.ts:104-113` | from area doc | [version-history §9.1](version-history.md#91-bugs-races-and-stuck-states) |
| H6 | History | One failing board aborts the hourly cleanup sweep before its cursor is saved, stalling cleanup for every board | `functions/src/board-history-cleanup.ts:83-84` | from area doc | [version-history §9.1](version-history.md#91-bugs-races-and-stuck-states) |
| H7 | History | Restore and recovery both time out at 120 s, so a board too large to restore in time stays locked for up to 30 minutes | `functions/src/board-history.ts:790` | from area doc | [version-history §9.1](version-history.md#91-bugs-races-and-stuck-states) |
| H8 | History | A successful restore silently discards offline collaborators' unsynced work (intended by the ADR, but the largest silent-loss path) | — | by design | [version-history §9.2](version-history.md#92-data-loss-paths-most-are-by-design) |
| H9 | Backend | Generation-reset publish writes no `chunkReferences`; the hourly history sweep deletes unreferenced chunks after 24 h. Named and pre-restore versions are likewise unprotected. **Latent**: these paths have no caller in the app today, but any future "restore named version" UI or MCP tool would lose data the next day | `functions/src/scene-generation-reset.ts:341-372`; `board-history-cleanup.ts:201,239-249` | verified, latent | [backend-functions R1, R2](backend-functions.md#9-observed-risks) |
| H10 | Backend | Generation-reset safety checks only look at legacy `boards/{id}/elements`, not `generations/{G}/elements`, so live edits can be lost | `functions/src/scene-generation-reset.ts` | from area doc, latent (same caller gap as H9) | [backend-functions R8](backend-functions.md#9-observed-risks) |
| H11 | Backend | Crashed repack or compaction jobs cannot be recovered, GC recovery is not deployed, and reset failures leave admission closed, so a board can stay stuck | `functions/src/board-scenes.ts`, `scene-maintenance-gc.ts` | from area doc | [backend-functions R9, R10](backend-functions.md#9-observed-risks) |
| H12 | Backend | Firestore rules let an editor create unlimited 512 KiB chunks with any ID against one upload; duplicate slots also block GC | `firestore.rules:157-169` | from area doc | [backend-functions R6](backend-functions.md#9-observed-risks) |
| H13 | Slides / MCP | MCP `set_slide_notes` sends no `generation`, so it fails with `BOARD_GENERATION_CONFLICT` on any board that has been restored | `apps/whiteboard/src/features/mcp-bridge/slide-data-operations.ts:227-235` | from area doc | [slides-presentation-mcp §9.2](slides-presentation-mcp.md#92-bugs-and-races) |

## Medium

| ID | Area | Risk | Where | Status | Source |
|---|---|---|---|---|---|
| M1 | Editor | Two remote applies call `updateScene` without `captureUpdate`, so remote changes can fold into the local user's undo stack | `board-editor.tsx:1861`, `1969` | from area doc | [board-editor-and-scenes §9](board-editor-and-scenes.md#likely-bugs-and-races) |
| M2 | Editor / MCP | An operation handler that throws, or an unknown slide command, leaves `operationRef` set, which stops scene publishing to the bridge for the rest of the session | `board-editor.tsx:3042` | from area doc | [slides-presentation-mcp §9.2](slides-presentation-mcp.md#92-bugs-and-races) |
| M3 | Editor | One unreadable image fails the whole board load (`Promise.all`, no concurrency limit) | `apps/whiteboard/src/features/assets/scene-assets.ts:117` | from area doc | [board-editor-and-scenes §9](board-editor-and-scenes.md#likely-bugs-and-races) |
| M4 | Editor | Every change runs three full `JSON.stringify` signatures, two ledger reconciles and a full-scene fingerprint; large boards will lag | `board-editor.tsx:185-225`, `2912-3054` | from area doc | [board-editor-and-scenes §9](board-editor-and-scenes.md#performance-and-memory) |
| M5 | MCP | `expectedRevision` is only checked on the MCP server against its cached revision; timed-out operations can still apply later | `packages/mcp/src/index.ts:37-46`, `732` | from area doc | [slides-presentation-mcp §9.2](slides-presentation-mcp.md#92-bugs-and-races) |
| M6 | MCP | `share_board` has no client-side owner check (unlike `share_project`) and `inviteRole` defaults to `editor` | `slide-data-operations.ts:44-70` | from area doc | [slides-presentation-mcp §9.2](slides-presentation-mcp.md#92-bugs-and-races) |
| M7 | Collaboration | Presence display fields are not type-checked: an editor can crash every peer's avatar bar, and an arbitrary `avatarUrl` leaks peers' IP addresses | `database.rules.json` presence rules | from area doc | [realtime-collaboration R4](realtime-collaboration.md#rule-and-server-holes) |
| M8 | Collaboration | Rooms are rarely compacted and `system/sceneConnectionEpochs` gains a record per page load that is never removed | `functions/src/index.ts`; `collaboration-service.ts:205` | from area doc | [realtime-collaboration R5, R6](realtime-collaboration.md#leaks-and-lingering-state) |
| M9 | Collaboration | Viewers count in the lobby and can be picked as the persist leader; on legacy boards nobody then saves remote changes | `sharing-service.ts` | from area doc | [realtime-collaboration](realtime-collaboration.md#9-observed-risks) |
| M10 | History / cost | Every load, preview and sync step writes a `readContexts` doc, but cleanup deletes only 100 per hour across all boards; the outbox worker does about 2N full board downloads for N captures | `board-history-cleanup.ts:56-68`; `history-sync.ts:135,372,396` | from area doc | [version-history §9.3](version-history.md#93-cost-risks) |
| M11 | Backend / cost | Every commit writes one `chunkReferences` doc per referenced chunk (reused ones included) and reads the full base scene; the 10k-document GC census limit is hit after about 2,500 saves | `functions/src/board-scenes.ts`; `scene-maintenance-planner.ts` | from area doc | [backend-functions R5, R7](backend-functions.md#9-observed-risks) |
| M12 | Workspace / cost | Home page polls every 10 s, and each visible thumbnail loads a full scene; `listSharedProjects` queries projects one by one | `workspace-home.tsx:82-96`; `workspace-api.ts:660-759` | from area doc | [workspace-projects-sharing R12](workspace-projects-sharing.md#9-observed-risks) |
| M13 | Sharing | If the access function dies mid-change, `pending: true` is never cleared and non-owners stay locked out | `functions/src/project-access.ts:130-143` | from area doc | [workspace-projects-sharing R4](workspace-projects-sharing.md#9-observed-risks) |
| M14 | Workspace | Create and delete failures are only logged to the console; boards shared directly (not via a project) never appear on the home page | `workspace-api.ts:671` | from area doc | [workspace-projects-sharing R6, R9](workspace-projects-sharing.md#9-observed-risks) |
| M15 | Local mode | Local guest projects show a "Shared" badge and can't be managed; board delete calls a callable that rejects guests; a fixed placeholder identity is shown in Share and Account | `workspace-home.tsx:313-324`; `lib/user-context.tsx:20-24` | observed | [workspace-projects-sharing R7, R8](workspace-projects-sharing.md#9-observed-risks), [app-shell-and-ui §9](app-shell-and-ui.md#9-observed-risks) |

## Engineering and process risks

| ID | Risk | Where | Source |
|---|---|---|---|
| P1 | No CI, and `pnpm test` cannot run on Windows (no shell for `pnpm`/`firebase`, directory symlinks, raw `D:\` paths to `import()`, 29 tests with a hard-coded macOS Chrome path) | `tests/run-*.mjs` | [testing-and-tooling](testing-and-tooling.md) |
| P2 | `image-persistence.test.mjs --live=production` uploads to production; `image-token-migration.py --apply` changes live Storage metadata | `tests/image-persistence.test.mjs:11-21` | [testing-and-tooling](testing-and-tooling.md) |
| P3 | `.worktreeinclude` copies production env files into every new worktree | `.worktreeinclude:4-5` | [testing-and-tooling](testing-and-tooling.md) |
| P4 | Vite loads the committed `vite.config.js`, not `vite.config.ts`; edits to the `.ts` file only apply after `tsc -b` | `apps/whiteboard/vite.config.*` | [app-shell-and-ui §7](app-shell-and-ui.md#viteconfigts-vs-viteconfigjs) |
| P5 | `functions/lib` is committed and there is no predeploy build, so a deploy can ship stale compiled code | `firebase.json` | [backend-functions §1](backend-functions.md#build-and-packaging) |
| P6 | Unauthenticated dev endpoints `/api/mcp/start` and `/stop` accept cross-site POSTs (dev server only) | `apps/whiteboard/vite.config.ts:32-95` | [app-shell-and-ui §9](app-shell-and-ui.md#9-observed-risks) |
| P7 | Several core design docs describe superseded designs (collaboration architecture, sharing, ADR 004, ADR 007 status line) | `docs/` | [existing-docs-index](existing-docs-index.md) |

## Suggested order to tackle

1. **Close the reachable security holes:** C1 (bind the bridge to `127.0.0.1` and add a pairing token or Origin check), C2 (split invitee emails out of the readable share docs), C3 (owner-only project management), C4 (check `userId` before rotating an epoch), C5 (tighten the `activeSessions` write rule).
2. **Fix silent data problems:** H1, H2, H3, then H9 and H10 before any named-version restore UI ships.
3. **Unstick boards:** H4–H7, H11, M13.
4. **Make the suite runnable on Windows and add CI** (P1), so the fixes above get regression tests.
