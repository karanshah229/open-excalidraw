# Security fixes C1–C5

Phase 0c of the core rework. All five critical risks from [the risk register](../codebase/risk-register.md#critical) are fixed on branch `rework/simple-core` and covered by tests that run on local emulators only. Nothing has been deployed.

| ID | Risk | Status | Migration needed |
|---|---|---|---|
| C1 | Local MCP bridge open to the network and to any web page | Fixed | None |
| C2 | Share documents leak owner and invitee emails | Fixed | Yes: run the share-view backfill before deploying the Firestore rules |
| C3 | Link and invited editors can rename, re-share or delete a project | Fixed | None |
| C4 | Any editor can rotate another tab's collaboration epoch | Fixed | None |
| C5 | Readers can write permanent fake lobby (`activeSessions`) records | Fixed | None (old tabs drop out of the lobby until reloaded) |
| #11 | Storage download-token URLs keep working after a reader loses access | Fixed in `cbee537` | Deploy two new functions; run a one-off revocation over existing boards (see [#11](#11-storage-token-urls-outlive-revocation)) |
| #13 | A link viewer can back-date room sessions (`joinedAt`) to take live-editor slots | Fixed in `cbee537` (rules) | Deploy `database.rules.json` |

**After Phase 3 (2026-11-22).** C4 and C5 protected v1 code that no longer exists: `scene-connection-epoch.ts` (epoch minting), the RTDB `activeSessions` lobby and the `pruneStaleLobbySessions` sweep were deleted with the v1 core (`69bfa2c`, `eb8c8c1`). The v2 live room (`rooms/{id}/sessions`, `presence`, `elements`) has its own typed rules; see [realtime-collaboration.md](../codebase/realtime-collaboration.md#3-rtdb-data-tree). The C4/C5 sections below are kept as the record of what was fixed. C1, C2 and C3 still apply unchanged. #11 and #13 were found by the security probes after Phase 3 (`tests/security-e2e.mjs` findings 11 and 13).

## Deploy order

Each step is backward compatible with the step before it, so the rollout can pause between steps.

```mermaid
flowchart LR
  H[1 Hosting] --> F[2 Functions]
  F --> B[3 Share-view backfill]
  B --> R[4 Firestore + RTDB rules]
```

1. **Hosting.** New clients read the share views and fall back to the authoritative policy when a view does not exist yet (works under the current rules). They also send a lobby heartbeat that the current RTDB rules accept.
2. **Functions** (`pnpm --filter @agentic-whiteboard/functions build`, then deploy). Adds the triggers `syncBoardShareView` and `syncProjectShareView`, the scheduled sweep `pruneStaleLobbySessions`, owner-only `manageProject`, and the epoch ownership check. `functions/lib` was rebuilt and is committed.
3. **Backfill** (operator runs it against the target project): `node functions/lib/backfill-board-access.js --views-only`. It is idempotent and skips unchanged documents. Without `--views-only` it also runs the older board-registration and RTDB-mirror backfill, then the view sync.
4. **Rules**: `firestore.rules` (hides `boardShares` / `projectShares` from non-owners) and `database.rules.json` (strict lobby records). Deploy only after the backfill finished; otherwise non-owners lose access to boards whose view does not exist yet.

This order is for the C1–C5 commit (`2a59f2b`). After Phase 3 the functions in step 2 differ: `pruneStaleLobbySessions` and the epoch callable no longer exist, and the final commit adds the token revocation triggers (#11). The overall Phase 3 deploy order is in [phase3-plan.md](phase3-plan.md#deploy-order-for-the-user-nothing-is-deployed-from-this-branch).

**Interplay with the v2 rules.** `firestore.rules`, `storage.rules` and `database.rules.json` carry the v2 board-core rules ([v2-backend.md](v2-backend.md)). The v2 rollout gate described there was removed in Phase 3. The v2 Firestore and Storage access helper reuses the C2 `readBoard` / `editBoard`, so it inherits the member-email model. Its RTDB room rules use the same `boardAccess` / `projectAccess` mirror expressions, with no new mirror fields. The C2–C5 rules themselves are unchanged (backend suite 15/15 on the merged files). The v2 additions are inert until a board has a `sceneHeads` document, so step 4 here can ship the merged files. The v2 deploy order starts only after this rollout is finished.

The MCP bridge (C1) is a local package and is not deployed. An updated bridge works with the old hosted app, and the new hosted app works with an old bridge.

## C1: MCP bridge

**Fix.**

- The WebSocket server binds `127.0.0.1` by default. `AGENTIC_WHITEBOARD_BRIDGE_HOST` overrides it and prints a warning for a non-loopback host.
- Every handshake must carry an allowed `Origin`:
  - loopback dev origins on any port (`localhost`, `*.localhost`, `127.0.0.1`, `[::1]`, http or https);
  - the hosted origins `https://open-excalidraw-b2ab4.web.app` and `https://open-excalidraw-b2ab4.firebaseapp.com`;
  - extra origins from `AGENTIC_WHITEBOARD_BRIDGE_ALLOWED_ORIGINS` (comma-separated).
- A handshake without `Origin` is refused unless `AGENTIC_WHITEBOARD_BRIDGE_ALLOW_NO_ORIGIN=true`.
- Optional pairing token: when `AGENTIC_WHITEBOARD_BRIDGE_TOKEN` is set, clients must connect with `?token=…`. The browser appends it from `VITE_MCP_BRIDGE_TOKEN` or from localStorage key `agentic-whiteboard:mcp-bridge-token`. With no token configured, the zero-config dev flow is unchanged. Settings shows the URL with the token masked.
- Refused handshakes get HTTP 403 (origin) or 401 (token) and never become adapters.
- The browser adapters (editor and presentation) now validate every incoming operation: JSON shape, operation id, a known type, and the required field types per type. A malformed or unknown operation gets an `operation_result` error instead of being silently dropped.

**Threat model.** The loopback bind stops other devices on the network. The Origin allowlist stops drive-by web pages and DNS rebinding, because browsers always send the page's real Origin on a WebSocket handshake. A malicious process already running on the machine can forge any header and is out of scope; the pairing token raises the bar for it but is not a security boundary.

**Files.** `packages/mcp/src/bridge-security.ts` (new), `packages/mcp/src/index.ts`, `apps/whiteboard/src/features/mcp-bridge/bridge-protocol.ts` (new), `apps/whiteboard/src/features/mcp-bridge/presentation-data-bridge.ts`, `apps/whiteboard/src/routes/board-editor.tsx` (MCP socket section only: URL and message parsing, about 15 lines), `apps/whiteboard/src/features/settings/use-mcp-status.ts`, `apps/whiteboard/src/features/settings/settings-page.tsx`.

**Tests.** `tests/security-fixes/mcp-bridge.test.ts` (13 tests) starts the real MCP server and checks:

- allowed origins connect;
- foreign and missing origins get 403;
- the bridge is unreachable on the machine's LAN address;
- the missing-Origin opt-in and the pairing token work;
- the message validator ignores, accepts and rejects the right frames.

`tests/security-mcp-repro.mjs` now asserts the fixed behaviour: no scene poisoning, no forged acknowledgement, and the canvas is cleared after the adapter disconnects.

**Residual risk.**

- A local malicious process, or a browser extension, can still connect.
- The optional token sits in localStorage, so script injection on an allowed origin could read it.
- Bridge payload sizes are still unbounded (`ws` default limit), and S4–S6 from [slides-presentation-mcp §9.1](../codebase/slides-presentation-mcp.md#91-security-local-bridge) are unchanged.

## C2: share documents leak emails

**Fix.** The smallest change that keeps every server reader untouched:

- `boardShares/{id}` and `projectShares/{id}` stay the authoritative policy. Functions and rules still authorize invitees from their `invitedEmails` and `collaborators`, because rule `get()` calls ignore read rules. Clients other than the owner can no longer read them. Rules: `get` only for the owner (or when the document does not exist), `list` unchanged (owner only).
- New PII-free views, written only by functions:
  - `boardShareViews/{boardId}` and `projectShareViews/{projectId}` copy an allowlist of fields: ids, names, `ownerId`, `ownerName`, `ownerPhotoURL`, `sceneId`, timestamps, `generalAccess`, `generalRole`, `inheritProjectAccess`, `accessRevision`, `pending`, `deletedAt`, `active`. No `ownerEmail`, `collaborators`, `invitedEmails` or legacy `scene`.
  - Rules: a view is readable by exactly the people who could read the policy before (`readBoard` / `readPolicy` evaluated on the authoritative document).
  - `…ShareViews/{id}/members/{email}` holds `{email, role, addedAt}` per invitee. Only that verified email (compared lower-case) or the owner can `get` it. Nobody can `list` it.
- `syncPolicyView(kind, id)` rebuilds a view and its member records from the policy in one transaction. It is idempotent and skips unchanged documents. It runs synchronously after every policy change made in `project-access.ts`, and from the triggers `syncBoardShareView` / `syncProjectShareView` for any other writer (for example the board-history rename).
- Client: `readSharePolicy()` in `sharing-service.ts`:
  - The owner gets the full policy.
  - Everyone else gets the view plus only their own member entry, still shaped as `BoardShareConfig`, so existing role checks keep working.
  - A missing view falls back to the authoritative document.
  - Live listeners watch the views.
  - The MCP `get_share_info` / `share_project` paths use the same reader.
- `listSharedProjects` returns `sharePolicy` (with emails) to the owner only. Editors no longer receive it.
- Invite emails containing `/` are rejected, because member records are keyed by email.
- RTDB mirror: `boardAccess` is `.read: false` and `projectAccess` has no read rule (denied), so `readerEmails` / `editorEmails` were already unreadable. A test now locks that in.

**Migration.** Run the share-view backfill (deploy step 3) before deploying the Firestore rules. The authoritative documents are not modified, so the migration is additive and safe to repeat.

**Files.** `firestore.rules`, `functions/src/project-access.ts`, `functions/src/backfill-board-access.ts`, `functions/src/index.ts` (exports), `apps/whiteboard/src/features/sharing/sharing-service.ts`, `apps/whiteboard/src/features/mcp-bridge/slide-data-operations.ts`.

**Tests.** `tests/security-fixes/backend.test.mjs`, C2 suite (8 tests):

- link visitors and invitees are denied the policies;
- views contain no `@`;
- invitees read only their own member record;
- restricted boards stay closed to outsiders;
- rules still authorize an invited editor and refuse a viewer;
- the RTDB mirror is unreadable;
- removing an invitee deletes their member record;
- `listSharedProjects` hides emails from editors;
- the backfill script creates views for a legacy document, and a second run writes nothing.

`tests/security-e2e.mjs` finding 1 and the first block of `tests/security-audit-repro.mjs` now assert the fixed behaviour.

**Residual risk.**

- Owner display name and photo URL remain visible to anyone with access, as before.
- Non-owners no longer see the owner's email in the board-info and sync dropdowns (intended).
- Before the backfill runs, legacy boards without a view are closed to non-owners once the rules are deployed; hence the deploy order.
- A client that still runs an old bundle after the rules deploy cannot open shared boards until it reloads.
- Test fixtures that seed `boardShares` with the Admin SDK and then read as a non-owner need the view (run the functions emulator or call `syncPolicyView`).
- Pre-existing and unchanged: rules compare the raw token email with lower-cased invite lists, so a mixed-case account email does not match.

## C3: project management is owner-only

**Fix.**

- `manageProject` (rename, share, delete) rejects any caller who is not the policy owner.
- The rename transaction re-checks the owner.
- `mutatePolicy` refuses an actor other than the owner.
- `createProjectBoard` is unchanged, so invited and link editors can still add boards.
- UI: `ProjectMenu` offers share, rename and delete only for projects the user owns. `workspaceApi.renameProject` / `deleteProject` throw for non-owners instead of calling the callable.

**Files.** `functions/src/project-access.ts`, `apps/whiteboard/src/features/workspace/project-actions.tsx`, `apps/whiteboard/src/features/workspace/workspace-api.ts`.

**Tests.** C3 suite (3 tests):

- an invited editor cannot rename, re-share or delete, and the project is untouched;
- a signed-in link editor cannot rename or delete;
- an editor can still create a board (and its view appears), and the owner can still rename (the view follows).

**Residual risk.**

- `workspace-home.tsx` (not in this phase's ownership) still passes `canManage` for editors; the menu filters it.
- There is still no restore path for a deleted project.

## C4: epoch hijack

**Fix.** `mintSceneConnectionEpochForSession` aborts its transaction when the existing record's `userId` differs from the caller, and returns `permission-denied`. The owner of a session can still re-mint, including after disconnect cleanup removed the token.

**Files.** `functions/src/scene-connection-epoch.ts`.

**Tests.** C4 suite: a second editor cannot rotate a victim's session id, the record keeps the victim's uid and token, and after a simulated disconnect the attacker is still refused while the victim re-mints (generation 2).

**Residual risk.**

- A tab that switches Firebase account without reloading keeps its session id and is refused until reload.
- Epoch records still accumulate (M8).

## C5: lobby rule hole

**Fix.**

- RTDB rules for `activeSessions/$board/$session`:
  - existing condition: an authenticated reader writing their own record (`userId == auth.uid`);
  - new: `$session` matches `^[A-Za-z0-9_-]{1,128}$`;
  - new: exactly the fields `userId`, `sessionId`, `sceneGeneration`, `joinedAt`, `lastSeen`, with no others (`$other` rejected);
  - new: numeric types;
  - new: `joinedAt ≤ now + 5 min` and `lastSeen` within ±5 min of server time on every write.
- Client (`sharing-service.ts`):
  - `lastSeen` is a server timestamp and `joinedAt` uses the RTDB server-time offset;
  - the record is re-written every 2 minutes while connected, which also recreates it if it was swept;
  - peers ignore records not refreshed for 10 minutes.
- Server: the scheduled function `pruneStaleLobbySessions` (every 10 minutes) deletes records whose `lastSeen` is missing or older than 10 minutes. Each delete re-checks staleness in a transaction. Stale or forged records therefore stop forcing collaboration on and stop blocking compaction and generation reset.

**Files.** `database.rules.json`, `apps/whiteboard/src/features/sharing/sharing-service.ts`, `functions/src/scene-connection-epoch.ts`, `functions/src/index.ts` (export).

**Tests.** C5 suite (3 tests):

- a reader's fresh, well-formed record is accepted (server timestamp or client time);
- rejected: stale or future `lastSeen`, future `joinedAt`, extra fields, another uid, mismatched session id, non-numeric time, no read access, no auth, and deleting another user's record;
- the sweep removes stale and legacy-shaped records and keeps fresh ones.

`tests/security-e2e.mjs` finding 9 now asserts that forged lobby and presence records are rejected.

**Residual risk.**

- A reader can still keep a fresh record alive by rewriting it, which is equivalent to keeping a tab open.
- After a sweep, the room compacts only on the next presence deletion (R5).
- Tabs opened before the hosting deploy do not heartbeat, so they drop out of the lobby after 10 minutes until reloaded.
- Old clients with a clock more than 5 minutes off are rejected.
- Viewers still count in the lobby (M9).

## #11: Storage token URLs outlive revocation

**Risk.** Firebase Storage token URLs (`?alt=media&token=…`) bypass the Storage rules. Any reader of a v2 board can obtain a token for its scene objects and images (`getMetadata` returns tokens, an upload response returns one, a metadata read mints one). A reader who was later removed could keep downloading the board's content with that URL.

**Fix (`cbee537`).**

- `functions/src/v2/revoke-download-tokens.ts`, two Firestore triggers (region `FIRESTORE_FUNCTION_REGION`, retry on):
  - `revokeBoardTokensOnAccessChange` on `boardShares/{boardId}`;
  - `revokeProjectTokensOnAccessChange` on `projectShares/{projectId}`, which revokes every board whose `boardShares` names the project.
- `readAccessNarrowed(before, after)` decides whether a write may have removed a reader: policy deleted or soft-deleted, link sharing turned off, an invitee removed, project inheritance turned off, or owner/project changed. Role downgrades keep read access and revoke nothing.
- When it fires, every object under `boards/{boardId}/` loses its tokens: the `firebaseStorageDownloadTokens` metadata key in production, the emulator's `delete_token` endpoint locally.
- The client never uses token URLs; it reads with the rule-checked `getBytes`. Readers who still have access can mint a new token through a rule-checked read; revoked readers cannot.

**Tests.** `tests/v2-backend/security-findings.test.mjs` (#11 suite: the narrowing predicate, a reader-minted token stops working after link revocation while owners keep rule-checked reads, and project revocation reaches inheriting boards); `tests/v2-backend/trigger.e2e.mjs` (the deployed trigger in the functions emulator); `tests/security-e2e.mjs` finding 11.

**Deploy notes.**

- Two new functions: `revokeBoardTokensOnAccessChange` and `revokeProjectTokensOnAccessChange` (functions deploy, `FIRESTORE_FUNCTION_REGION` must be set).
- **Tokens leaked before the deploy stay valid** until the board's next access narrowing, because the triggers react only to policy writes. A one-off operator run of the revocation over every existing board (for example calling `revokeBoardDownloadTokens` for each `boardShares` document through the Admin SDK) is advisable right after the deploy. No script for this exists yet.

**Residual risk.** A revoked reader who saved the bytes keeps them. Between the policy write and the trigger run (seconds) an old token still works.

## #13: forged room `joinedAt`

**Risk.** Live-room sessions are ranked by `joinedAt` for the 10-editor cap (`isSpectatorSession`). A link viewer could write sessions with an early `joinedAt` and push real editors into spectator mode.

**Fix (`cbee537`, `database.rules.json`).**

- `rooms/{id}/sessions/{s}/joinedAt` must equal the server `now` on create, or stay unchanged on update.
- A session may carry an optional boolean `canEdit`, accepted as `true` only from callers with edit access.

Client side (`4e903c4`): session records carry `canEdit: role !== 'viewer'`; `isSpectatorSession` ranks only `canEdit === true` sessions (a missing value counts as a viewer, so old clients count as viewers, and a viewer session is never itself the spectator); `LiveRoomController.roleChanged()` re-publishes the record when the role flips.

**Tests.** `tests/v2-backend/security-findings.test.mjs` (#13 suite), `tests/v2-backend/rules.test.mjs`, `tests/security-audit-repro.mjs`, `tests/security-e2e.mjs` finding 13.

**Deploy notes.** RTDB rules deploy (`database.rules.json`). Clients that write a client-clock `joinedAt` are refused; the v2 client writes the server timestamp.

## How to run the tests

```sh
pnpm --filter @agentic-whiteboard/functions build
node tests/security-fixes/run.mjs            # both suites; --mcp or --backend for one
node tests/security-mcp-repro.mjs            # C1 probe, no emulators
```

The backend suite uses `security-fixes.firebase.json`:

- project `demo-security-fixes`;
- ports 9401–9406 (auth, Firestore, RTDB, hub, logging, Firestore websocket), UI disabled;
- Admin SDK and client SDK against the emulators;
- callables invoked through `.run()`.

`firebase-tools` 15 needs **Java 21+**. This machine's default Java 17 is rejected, so the run used Android Studio's bundled JBR 25:

```sh
JAVA_HOME="C:/Program Files/Android/Android Studio/jbr"
PATH="$JAVA_HOME/bin:$PATH"
JAVA_TOOL_OPTIONS=-Djdk.net.unixdomain.tmpdir=<short writable dir>
```

The last variable works around a Windows NIO "Unable to establish loopback connection" failure in the Firestore emulator.

**Results on 2026-11-22.** MCP suite 13/13, backend suite 15/15, `security-mcp-repro.mjs` passing, existing `tests/mcp-tools-suite.test.ts` passing, `pnpm check` clean, and `pnpm lint` with 0 errors (warnings are pre-existing, in files not changed here).

**Not run here.**

- `tests/security-e2e.mjs` needs the security dev server, the functions emulator on the 15xxx/19xxx ports and Chrome.
- `tests/security-audit-repro.mjs` needs the 18xxx/19xxx emulator ports. Both still contain assertions for other, older findings that were already stale before this phase; only the C1/C2/C5 parts were updated.
- No browser smoke test was done, because the local app config points at the dev Firebase project.
