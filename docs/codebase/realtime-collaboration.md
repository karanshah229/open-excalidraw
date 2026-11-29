# Realtime collaboration

Scope: presence, cursors, live element sync, LWW merge, reconnect handling, room cleanup and the Realtime Database (RTDB) rules that enforce them. Rewritten after the core rework (Phase 3, 2026-11-22): the v1 lobby (`activeSessions`), connection epochs, admission and maintenance fences, generation rooms and the abandoned-room compactors are deleted. Design: [ADR 008 §2.3](../decisions/008-simple-board-core.md). Updated for `95fbb76` (2026-11-28): `live-room.ts` was split into `room-elements.ts` and `room-presence.ts`, the session into `session-*` files, and the editor's room state moved to `use-room-state.ts`; behaviour did not change. File and function names were checked against the tree; line numbers are omitted.

## 1. Purpose and summary

Live collaboration runs over RTDB `rooms/{boardId}`. The durable scene is the Firestore head plus Storage object ([board-editor-and-scenes.md](board-editor-and-scenes.md)); the room only carries what is newer than that. It holds three kinds of record:

- **Sessions** (`rooms/{id}/sessions/{sessionId}` = `{ uid, joinedAt, canEdit? }`): one per open tab on a shared board, removed by `onDisconnect`. Two or more switch collaboration on.
- **Presence** (`rooms/{id}/presence/{sessionId}`): name, colour, avatar, cursor, selection, role, `lastSeen`. Only in collaboration mode.
- **Element records** (`rooms/{id}/elements/{elementId}` = `{ version, versionNonce, data, updatedBy, updatedAt }`): one complete element per id, written by a transaction that only accepts a winner under LWW (higher `version`, or lower `versionNonce` on a tie).

**Lazy collaboration (B56).** The room runs only for shared cloud boards (`collaboration` from `accessFlags` in `v2/status-map.ts`: `isShared`, cloud mode, project not deleted). Private boards have no `boardAccess` mirror, so the rules would deny them. A solo tab subscribes only to `sessions`. When the list reaches two, `LiveRoomController` attaches the element and presence listeners and seeds the elements it has that the persisted head lacks; when the list drops back to one, it tears them down and the session saves the merged scene.

There are no tokens or fences on writes. Stale writes are harmless because a record must win LWW against what is stored, and every element version is preserved in the next head save.

## 2. File inventory

| File | Responsibility | Key exports |
|---|---|---|
| `features/board-core/live-room.ts` | Solo/collab switching, session record and role (`canEdit`), reconnect detection, spectator cap; delegates elements and presence to the two modules below | `LiveRoomController`, `isSpectatorSession`, `browserActivitySource`, `RoomIdentity` |
| `features/board-core/room-elements.ts` | Element records: LWW writes throttled per element (`ELEMENT_WRITE_INTERVAL_MS` 66), oversized records skipped (B54), incoming records deduplicated against the rendered scene (B40), version-checked cleanup after a save | `RoomElements`, `ELEMENT_WRITE_INTERVAL_MS` |
| `features/board-core/room-presence.ts` | This tab's cursor and selection: throttle, idle and blur clearing (B47), republish on reconnect and on visible (B45); spectators publish nothing | `RoomPresence` |
| `features/board-core/room-transport.ts` | Transport port and wire helpers | `RoomTransport`, `serializeElement`, `parseElementRecord`, `cleanPayload` |
| `features/board-core/firebase-room-transport.ts` | RTDB implementation: sessions with `onDisconnect` armed before every write (B49), LWW transactions safe on a cold `null`, version-checked removal, presence; listener counters for tests | `createFirebaseRoomTransport` |
| `features/board-core/merge.ts` | LWW and version bookkeeping | `mergeElements`, `winsOver`, `compareStamps`, `VersionGuard`, `unpersistedElements` |
| `features/board-core/v2-board-session.ts` | Owns the room; merges room records into its view (`session-view.ts`), peer persistence fallback, recovery of abandoned-room records on open, reconnect re-read (`session-recovery.ts`) | `createV2BoardSession` |
| `features/board-core/format.ts` | Room record types and constants (`MAX_LIVE_EDITORS` 10, `PRESENCE_THROTTLE_MS` 33, `CURSOR_IDLE_MS` 8,000, `PEER_PERSIST_FALLBACK_MS` 5,000 + `PEER_PERSIST_JITTER_MS` 1,500) | — |
| `features/editor/persistence/use-room-state.ts` | Room mode, peers, spectator flag, collaboration banner, Excalidraw `collaborators` map, `room.setCursor` on pointer moves | `useRoomState` |
| `features/editor/persistence/use-access-watch.ts` | Re-resolves access while collaborating (share-view listeners, polling while denied) | `useAccessWatch` |
| `features/editor/persistence/v2/room-prefetch.ts` | Starts the room's first element read while access is still being resolved | `prefetchRoomElements`, `releaseRoomPrefetch` |
| `features/editor/persistence/v2/scene-adapter.ts` | Applies remote records with `captureUpdate: NEVER`; remote-apply guard with a hidden-tab fallback | `createV2SceneAdapter`, `GUARD_FALLBACK_MS` |
| `features/collaboration/anonymous-user.ts` | Anonymous names and colours, silent anonymous sign-in, `resolveCollabUser` | `ensureAuthenticatedUser`, `resolveCollabUser` |
| `features/collaboration/collaborator-bar.tsx`, `types.ts`, `index.ts` | Avatar bar and the `CollaboratorPresence` type | `CollaboratorBar` |
| `functions/src/v2/room-cleanup.ts` | Conditional RTDB removal with the cold-cache pattern (B22); abandoned-room cleanup | `cleanupRoom`, `removeIf`, `recordPersistedByHead` |
| `functions/src/v2/cleanup-board.ts` | Daily per-board cleanup, which calls the room cleanup | `cleanupBoard` |
| `functions/src/sharing/policy.ts`, `sharing/triggers.ts`, `index.ts` | The `boardAccess`/`projectAccess` mirror the rules read (`mirrorCurrentPolicy`, `mirrorBoardAccessToRtdb`, `mirrorProjectAccess`); `project-access.ts` re-exports them | — |

## 3. RTDB data tree

```text
boardAccess/{boardId}        functions only (mirror of boardShares)
projectAccess/{projectId}    functions only (mirror of projectShares)
rooms/{boardId}/
  sessions/{sessionId}       { uid, joinedAt, canEdit? }
  presence/{sessionId}       { uid, name, color, avatarUrl?, cursor?, selectedIds?, role, lastSeen }
  elements/{elementId}       { version, versionNonce, data (JSON string), updatedBy, updatedAt }
```

### Rules per path (`database.rules.json`)

| Path | Rule |
|---|---|
| `boardAccess`, `projectAccess` | No client reads or writes |
| `sessions` read, `sessions/{s}` write | Board readers (owner, link readers, invited readers, inherited project readers) through the mirror. `uid == auth.uid`; only your own record can change. Removing a missing record is allowed, so `onDisconnect().remove()` can be armed before the first write (B49) |
| `sessions/{s}/joinedAt` | Must equal server `now` on create, or stay unchanged (`cbee537`, security finding #13: no back-dated sessions to take live-editor slots) |
| `sessions/{s}/canEdit` | Optional boolean; `true` only from users with edit access (`cbee537`) |
| `presence/{s}` | Readers; only for a session the caller owns. Typed fields, `name` ≤ 120 chars, `color` ≤ 32, `avatarUrl` `https://` ≤ 2,048, cursor `{x, y}` numbers, `role` one of owner/editor/viewer/presentation, `lastSeen ≤ now + 60 s`, no other keys |
| `elements` read | Readers |
| `elements/{e}` write | Editors only. Id pattern; a write must win LWW against the stored record; integer version; `data` a string ≤ 262,144 chars. Deletes allowed (version-checked cleanup) |

The client writes `canEdit: role !== 'viewer'` in its session record and re-publishes it when the role flips (`LiveRoomController.roleChanged()`, called from `setRole`). `isSpectatorSession` ranks only sessions with `canEdit === true`; a missing value counts as a viewer (old clients), and a viewer session is never itself the spectator (`4e903c4`).

## 4. Protocol

### 4.1 Joining and mode changes

1. `LiveRoomController.start()` writes this tab's session (after arming `onDisconnect`) and watches `sessions` and `.info/connected`.
2. With ≥ 2 sessions the mode becomes `collab`: watch `elements` and `presence`, publish presence, and `seed` every local element that wins over the persisted head (late joiners converge, B30).
3. With 1 session the mode returns to `solo`: listeners are removed and the session saves its view (collab end persists the merged scene, B37).
4. The banner ("Connecting to live collaboration…", 700 ms) shows only when a second person joins after at least 1 s solo (B55), and is informational: the canvas stays editable.

### 4.2 Element sync

- **Write.** `session.saveLocal` → `room.broadcast(elements)` → one LWW transaction per changed element (`writeElement`). A transaction that starts on a cold cache (`null`) returns a value instead of aborting (B22). A lost race is re-asserted only if the local element still wins. Elements whose serialized record exceeds the limit are skipped live; peers get them from the next head (B54).
- **Read.** `child_added`/`child_changed` → `parseElementRecord` (rejects partial records) → dedupe against the rendered scene (`getRenderedElements`, B40) → `remote$` with `source: 'room'` → `adapter.applyRemote` (`NEVER`, B41). The echo never saves (B34).
- **Persistence.** The author saves the head as usual (with delta saves on, a delta holding only that tab's edits: peers' live copies are left to their authors). If a peer sees room versions newer than the persisted head for `PEER_PERSIST_FALLBACK_MS` (18 s) plus up to 1.5 s jitter, it saves them itself (B21), and the last tab of a collaboration saves what is left (B58). CAS plus merge makes concurrent saves safe. After a save, `cleanupPersisted` removes records the head already contains, with a version-checked transaction.

### 4.3 Versions

`VersionGuard.normalize` bumps deletions and resurrections (undo of a peer-visible delete) so peers accept them (B36), but never bumps a strictly older local copy, which is a stale render rather than an undo. The same normalized view is broadcast and saved, so the broadcast version equals the persisted one (contract item 24).

### 4.4 Reconnect

The first `.info/connected = true` is not a reconnect (B61). A later one re-joins the session and calls the session's `recover()`: status becomes `reconnecting` (read-only, "Refreshing board…" banner), the head is re-read from the server (`refreshFromServer`, not cache), pending local edits are merged by LWW and saved, then editing resumes (B18, B60). A failed re-read is retried with backoff. Undo is cleared on disconnect and on `offline` (B62).

## 5. User-visible features

| Feature | Behaviour | Code |
|---|---|---|
| Presence avatars | Other sessions only (own session filtered by session id; your other tabs show). At most 5 avatars plus a `+N` badge | `collaborator-bar.tsx`, `peers$` |
| Anonymous names and colours | `Anonymous <City>` and a colour from a hash of the uid; signed-in users use their name | `anonymous-user.ts` |
| Remote cursors and selection | Throttled to 33 ms; cleared on blur, hidden tab and after 8 s idle (B47); republished on reconnect and when visible (B45); no client-clock pruning (B46) | `room-presence.ts` `setCursor` (through `LiveRoomController.setCursor`), Excalidraw `collaborators` |
| Spectator cap | The first 10 editing sessions (`canEdit: true`) by server `joinedAt` (ties by session id) edit; viewer sessions are not ranked; later ones get view mode, the "Viewing mode (Room at editor capacity)" banner, no element writes and no presence. They become editors when a slot frees. DEV/emulator builds read a lower cap from `localStorage["board-core:max-live-editors"]` | `isSpectatorSession`, `spectator$`, `editor-banners.tsx` |
| Collaboration banner | 700 ms, informational | `use-room-state.ts` |
| Reconnect banner | "Refreshing board…" while the server head is re-read; read-only | `editor-banners.tsx`, `status.kind === 'reconnecting'` |
| Hidden tabs | A hidden tab runs no animation frames, so the remote-apply guard also ends after 100 ms (`ca0c937`); without this a background tab swallowed later edits while showing "Synced" | `scene-adapter.ts` |
| Undo | Native Excalidraw history; remote applies never enter it; cleared on disconnect, `offline`, board change, restore and unmount | `undoReset$`, `scene-adapter.ts` `clearUndo` |
| Follow mode | Not implemented | — |

## 6. Key flows

### Second tab joins

```mermaid
sequenceDiagram
  participant A as Tab A (solo)
  participant R as RTDB rooms/{id}
  participant B as Tab B
  B->>R: arm onDisconnect, write sessions/B {uid, joinedAt: now}
  R-->>A: sessions = {A, B}
  R-->>B: sessions = {A, B}
  A->>R: watch elements + presence, publish presence, seed unpersisted elements
  B->>R: watch elements + presence, publish presence, seed unpersisted elements
  R-->>B: A's seeded records → merge LWW → apply (NEVER)
```

### Concurrent edits on one element

Both tabs write in a transaction. The record with the higher `version` (or the lower nonce on a tie) stays; the loser's transaction sees the winner and stops, and the loser re-asserts only if its element still wins. Both tabs render the winner. Saves of the head merge by the same rule.

### Abandoned room

If every tab disappears before the head was saved, newer records stay in `rooms/{id}/elements`. The next editor to open the board reads them once (`recoverRecords`, not a listener, so solo stays lazy), merges and saves them. The daily `cleanupV2Scenes` removes only records the head already contains, plus stale presence, from rooms with no sessions (`cleanupRoom`); records newer than the head are kept.

### Board access revoked while collaborating

Rules deny further writes; the session's save is denied and the store goes to `blocked` ("Sync failed", edits kept locally). The editor also re-resolves access live: the share-view listeners (or their permission error) trigger a re-resolution after 250 ms; a downgrade to viewer makes the canvas read-only and re-publishes the room session with `canEdit: false`; lost access unmounts the canvas and shows the access-denied screen.

## 7. Invariants and defended failure modes

1. Solo tabs stream nothing but the session list (B56); no banner for a solo user (B55).
2. RTDB records are always complete LWW winners (contract item 29); transactions treat a cold `null` as "retry with the server value" (B22).
3. Remote applies never enter undo and never save (B34, B41).
4. Each session appears once and never as itself (contract item 33); old cleanup never removes newer presence, because session ids are per instance and a client removes only its own key (contract item 34).
5. Viewers and spectators never write elements; viewers never persist (contract item 38).
6. Reconnect re-reads the head from the server before edits resume (contract item 39).
7. Server cleanup never deletes a record newer than the head.

## 8. Cross-area touchpoints

- **Sharing and access**: rules read the `boardAccess`/`projectAccess` mirrors written by `mirrorBoardAccessToRtdb` and `mirrorProjectAccess` (`functions/src/sharing/policy.ts`, re-exported by `project-access.ts`). A purged board loses its room and `boardAccess` mirror; the `projectAccess` mirror of a purged project is rewritten from its tombstone ([backend-functions.md §3.6](backend-functions.md#36-purge-of-deleted-boards-and-projects)). Sharing a board while it is open re-resolves access (`markShared`) and restarts the session with the room.
- **Scene persistence**: the session saves the head; `cleanupPersisted` follows each save.
- **Presentation**: the Present role uses no room; it follows the head and its pending deltas through `sharingService.subscribeToSharedBoard` (`watchV2Scene` → `watchHeadScene`).
- **Export**: reads the head plus this device's pending local edits, not room records.

## 9. Observed risks

The v1 risks R1–R20 (epoch hijack, lobby records without epochs, untyped presence, generation rules, leaking epoch records, O(N²) joins, full re-seed on every focus) referred to deleted code (`collaboration-service.ts`, `use-collaboration.ts`, `scene-connection-epoch.ts`, `scene-collaboration-fence.ts`, `activeSessions`) and no longer apply (`69bfa2c`, `eb8c8c1`). Presence fields are now typed and length-limited, and avatars must be `https`.

| # | Risk | Status |
|---|---|---|
| C1 | **Spectator rank after a reconnect.** A rejoin writes a new server `joinedAt`, so a reconnecting editor can lose its slot to a spectator (v1 kept the tab's original join time). | Open |
| C2 | **Viewer sessions counted toward the editor cap**, and a link viewer could back-date `joinedAt`. The rules fix is `cbee537`; the client ranks only `canEdit === true` sessions since `4e903c4` | Fixed |
| C3 | **onDisconnect arming residual.** Removing a missing record is allowed, so a reader could arm removal of a session id that does not exist yet; if a victim later writes under that exact id, the victim's entry disappears until its next write. Session ids are random per instance. | Accepted |
| C4 | **Private boards have no room.** Two tabs of the owner on a private board sync only through the head listener (no live cursors). | By design |
| C5 | **Record and payload versions are not tied by the rules.** An editor could write a record whose `version` differs from the version inside `data`. Editors are trusted with content. | Accepted |
| C6 | **Bandwidth.** Live sync sends full element records during a gesture (about +32% RTDB bytes per edit in the v2 metrics). | Accepted |

### Doc and code disagreements (code wins)

| Doc claim | Code reality |
|---|---|
| `docs/features/realtime-collaboration-architecture.md`, `docs/handoffs/realtime-collaboration-and-lazy-collab.md`, `docs/handoffs/resilient-collab-lifecycle-and-compaction.md`: lobby, epochs, compactors, `boards/{id}/presence` | Historical. The room is `rooms/{id}/{sessions,presence,elements}` with no epochs; cleanup is the daily `cleanupV2Scenes` |
| 24 cities and 12 colours | 20 cities and 10 colours (`anonymous-user.ts`) |
| `CollaboratorBar` shows "(You)" | Self is never rendered |
| Drag coordinates stream through presence | Presence carries cursor and selection only; element records stream during the gesture |
