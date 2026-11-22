# Realtime collaboration

Scope: presence, cursors, live element sync, reconciliation, connection epochs, the abandoned-room maintenance fence and the Realtime Database (RTDB) rules that enforce them. Code wins over older docs; disagreements are listed in section 9.

## 1. Purpose and summary

Live collaboration runs over Firebase RTDB. Firestore and the chunked scene store stay the durable source of truth. RTDB carries three kinds of data:

- **Lobby records** (`activeSessions`): one per open tab on a shared board. These decide whether live collaboration is on at all.
- **Presence records** (`presence`): name, colour, cursor and selection for each admitted tab.
- **Element records** (`boards/.../elements`): one complete, versioned Excalidraw element per id. Conflicts resolve by last-write-wins (LWW): higher `version` wins, and on a tie the lower `versionNonce` wins.

Every presence or element write has to carry a server-minted **connection epoch**. That is a per-tab token from the `mintSceneConnectionEpoch` callable, bound to the user, the scene generation and the maintenance admission epoch. A dropped socket deletes the token, so writes queued on an old socket cannot replay after reconnect. Server maintenance (abandoned-room compaction, generation reset) can close an **admission gate**. That blocks new admissions and invalidates every existing epoch.

**Lazy collab (when collaboration turns on and off).** Collaboration is on only when all of these hold (`apps/whiteboard/src/routes/board-editor.tsx:660-670`):

- Firebase is configured.
- The board is a shared board (`isSharedBoard`). Private workspace boards never touch RTDB collaboration.
- Access is not denied, the board was found, and the board is not open in presentation mode.
- The lobby `activeSessions/$boardId` holds **two or more** records (`board-editor.tsx:601-602`).

The lobby record is published by every tab on a shared board, solo or not (`board-editor.tsx:559-588`, `features/sharing/sharing-service.ts:539-636`). So one RTDB socket stays open in solo mode, but no presence or element listener is attached (asserted by `tests/solo-no-collab-banner.test.mjs:183-185`). When the count drops back to one, the hook tears down presence and listeners and the editor flushes a full scene save (`board-editor.tsx:2794-2815`).

Restore operations put the editor behind a temporary gate (`restorationBlocked`), which also suspends collaboration (`use-collaboration.ts:183`, `241`, `294`). The service then drops writes and ignores snapshots (`collaboration-service.ts:79-81`, `499`, `555`).

## 2. File inventory

| File | Lines | Responsibility | Key exports |
|---|---|---|---|
| `apps/whiteboard/src/features/collaboration/use-collaboration.ts` | 813 | React hook. Resolves identity, joins presence, seeds and subscribes to element records, applies remote LWW, handles cursor throttling, drag buffering, version bumps for undo and tombstones, canonical-scene seeding, spectator cap | `useCollaboration`, `getFullSceneElements` |
| `apps/whiteboard/src/features/collaboration/collaboration-service.ts` | 778 | RTDB transport: presence lifecycle (`.info/connected`, wake, onDisconnect), epoch rotation, transactional element writes, element and presence subscriptions, legacy snapshot upload, helper algorithms | `CollaborationService`, `shouldReplaceElementRecord`, `serializeCanonicalElement`, `cleanPayload`, `createDeltaPatch` (test-only), `haveElementPropertiesChanged`, `applyDeltaPatch`, `isValidExcalidrawElement`, `computeSessionEditorStatus`, `MAX_ELEMENT_PAYLOAD_BYTES` |
| `apps/whiteboard/src/features/collaboration/reconcile.ts` | 100 | Pure element LWW merge, and an RTDB-record-onto-base merge (used by export). Re-exports the deletion ledger from `functions/` | `reconcileElementsLWW`, `mergeDeltaRecordsOntoBase`, `reconcileElementsAndDeletionLedger`, `CompactDeletionRecord`, `SceneDeletionRecord` |
| `apps/whiteboard/src/features/collaboration/connection-epoch-service.ts` | 27 | Client wrapper for the `mintSceneConnectionEpoch` callable (emulator aware) | `mintSceneConnectionEpoch` |
| `apps/whiteboard/src/features/collaboration/anonymous-user.ts` | 132 | Anonymous sign-in de-duplication, deterministic "Anonymous City" name and colour, tab session ids | `CITIES` (20), `COLLAB_COLORS` (10), `getAnonymousProfile`, `generateSessionId`, `ensureAuthenticatedUser`, `resolveCollabUser` |
| `apps/whiteboard/src/features/collaboration/collaborator-bar.tsx` | 76 | Header avatar stack (max 5 plus an overflow badge), initials, image fallback | `CollaboratorBar`, `getCollaboratorInitials` |
| `apps/whiteboard/src/features/collaboration/types.ts` | 51 | Wire and UI types | `CollaboratorPresence`, `ActiveSessionRecord`, `ElementDeltaRecord`, `CollabSnapshot`, `CollabUser` |
| `apps/whiteboard/src/features/collaboration/index.ts` | 5 | Barrel export (not `reconcile`) | — |
| `functions/src/scene-connection-epoch.ts` | 68 | Callable body. Checks editor access, gate state and scene generation, then rotates the session's epoch token in a transaction | `mintSceneConnectionEpochForSession` |
| `functions/src/scene-collaboration-fence.ts` | 160 | Abandoned-room fence. Takes a lock, closes the RTDB admission gate (bumps `admissionEpoch`), verifies the room is empty, runs work, reopens the gate. Includes cross-store crash recovery with the Firestore maintenance control document | `runWithAbandonedRoomFence`, `AbandonedRoomFenceResult` |
| `database.rules.json` | 90 (about 46 KB) | RTDB authorization for access mirrors, epochs, rooms, presence and the lobby | — |
| `apps/whiteboard/src/routes/board-editor.tsx` (wiring only) | 3762 | Lobby registration, lazy-collab switch, reconnect barrier, remote-apply guard, persist-leader election, banners | — |

## 3. RTDB data tree

```mermaid
graph TD
  R["/"] --> BA["boardAccess/$boardId<br/>(server mirror of Firestore share policy)"]
  R --> PA["projectAccess/$projectId<br/>(server mirror)"]
  R --> SYS["system"]
  SYS --> SCE["sceneConnectionEpochs/$boardId/$sessionId<br/>{userId, generation, sceneGeneration, admissionEpoch, token, issuedAt}"]
  SYS --> SM["sceneMaintenance/$boardId<br/>{admissionClosed, admissionOwner, admissionEpoch}"]
  SYS --> CL["compactionLocks/$boardId<br/>{startedAt, token, renewalId}"]
  R --> B["boards/$boardId"]
  B --> BG["generation · restoreFence · restoreOperationId · historyProtocolVersion<br/>(server-only)"]
  B --> BE["elements/$elementId  (legacy room)"]
  B --> BGE["generations/$gen/elements/$elementId<br/>ElementDeltaRecord + generation, restoreFence"]
  R --> P["presence/$boardId"]
  P --> PL["$sessionId  (legacy room)"]
  P --> PG["generations/$gen/$sessionId<br/>CollaboratorPresence + sceneGeneration, generation, restoreFence"]
  R --> AS["activeSessions/$boardId/$sessionId<br/>{userId, sessionId, sceneGeneration, joinedAt, lastSeen}"]
```

**Record shapes**

- **Element record.** `{id, version, versionNonce, lastModifiedBy, sessionId, connectionEpoch, updatedAt, data, generation?, restoreFence?}`. `data` is the **complete** canonical element serialized as ASCII-escaped JSON, under 256 KiB (`collaboration-service.ts:485-543`, `types.ts:23-34`).
- **Presence record.** `{userId, sessionId, connectionEpoch, sceneGeneration, displayName, color, avatarUrl?, isAnonymous, cursor, selectedElementIds, joinedAt, lastSeen, generation?, restoreFence?}` (`collaboration-service.ts:215-229`).

**Lifetime and cleanup**

| Path | Created by | Removed by |
|---|---|---|
| `activeSessions/...` | Each shared-board tab, on every `.info/connected` true | `onDisconnect().remove()` armed before `set` (`sharing-service.ts:584-591`). Also an explicit remove on unmount or pagehide (`sharing-service.ts:616-630`) |
| `presence/...` | `publishPresence` after an epoch mint | `onDisconnect().remove()` (`collaboration-service.ts:211`). Also an epoch-guarded transaction delete on cleanup or unload (`collaboration-service.ts:182-189`, `322-324`, `351`) |
| `system/sceneConnectionEpochs/...` | The callable (`scene-connection-epoch.ts:58-62`) | Only the `token` child is removed on disconnect (`collaboration-service.ts:205`). The whole board subtree is removed only by a generation reset (`functions/src/scene-generation-reset.ts:467`). See risk R6 |
| Element records | Clients, by transaction | Never deleted by clients on generation rooms (the rules require `newData.exists()`). Pruned by the server after a checkpoint (`functions/src/index.ts:161`, `254`) |
| `system/sceneMaintenance` and `system/compactionLocks` | The fence and generation reset | The fence reopens the gate in `finally` (`scene-collaboration-fence.ts:145-150`). The lock is released at `:153-156`. Locks expire after `COMPACTION_LOCK_MS` = 180 s (`functions/src/index.ts:55`) |

There is no time-to-live (TTL) anywhere. Liveness is whether a record exists, and the server's onDisconnect owns that. The old 15-second client-side pruner is gone (`collaboration-service.ts:419-422`).

### Rules per path (`database.rules.json`)

Two access predicates recur.

- **READER** (`:22`): one of these holds.
  - The owner, with `ownerActive` true and (if the board is in a project) the project's `ownerActive` true. Note that this branch ignores `blocked`.
  - The board exists, `blocked === false`, the project is not blocked, and one of: the owner, `publicRead`, a verified email in `|readerEmails|`, or inherited project access with the same three tests.
- **EDITOR** (`:25`): the same shape, using `publicWrite` and `editorEmails`.

The mirrors come from `functions/src/project-access.ts` `accessProjection`. Soft delete sets `blocked: true` and `ownerActive: false`, which closes access for everyone.

| Path | Read | Write | Validate (summary) |
|---|---|---|---|
| `boardAccess`, `projectAccess` (`:3-6`, `:85-88`) | never | never (Admin only) | — |
| `system` (`:7-9`) | never | never, except below | — |
| `system/sceneConnectionEpochs/$b/$s/token` (`:13-14`) | — | delete only, by the record's `userId` (this is how the client's onDisconnect works) | — |
| `boards/$b` (`:22`) | READER (cascades to everything below, including every generation) | — | — |
| `boards/$b/{generation,restoreFence,restoreOperationId,historyProtocolVersion}` (`:29-43`) | READER | never | — |
| `boards/$b/elements/$e` (legacy, `:25-26`) | inherited | EDITOR **and** the gate is not closed **and** no `restoreOperationId` **and** `historyProtocolVersion !== 1`. For a write: the writer's legacy presence for `newData.sessionId` belongs to `auth.uid` with the same `connectionEpoch`. The epoch token equals that value, with a matching `admissionEpoch` and `sceneGeneration`. For a delete: the same checks against the **existing** record's session, so you can delete only records written by your own live epoch | All 7 fields present. `id === $e`. `lastModifiedBy === auth.uid`. `data` is a string under 262144 characters |
| `boards/$b/generations/$g` (`:47`) | READER **and** `$g` is the room's current generation. In practice this is ineffective because the parent read already cascades (R15) | — | — |
| `boards/$b/generations/$g/elements/$e` (`:50-51`) | inherited | EDITOR, no restore in progress, `$g` is current, gate not closed, **`newData.exists()` (no client deletes)**, the generation-scoped presence and epoch match as above, `sceneGeneration == $g`, admission epoch matches | The 9 fields above plus `generation == $g` and `restoreFence ==` the room's `restoreFence` |
| `presence/$b` (`:60`) | READER (cascades to generations) | — | — |
| `presence/$b/$s` (legacy, `:62-63`) | inherited | READER and own record (create with own uid, or modify an existing record whose `userId` is yours) and gate open. **Or**, with the gate closed, delete your own record. `historyProtocolVersion !== 1` in all cases. Non-deletes need no restore in progress and a matching admission epoch | Required: `userId`, `sessionId`, `connectionEpoch`, `sceneGeneration`, `displayName`, `color`, `lastSeen`. `connectionEpoch` must equal the epoch token, which must be owned by you. `sceneGeneration` must equal the epoch record's value and the room generation (1 if absent). **No type checks on display fields** (R4) |
| `presence/$b/generations/$g/$s` (`:67-70`) | READER and `$g` current (ineffective, cascades) | As legacy, but `$g` must be current for the first branch | Adds `generation`, `restoreFence` (must equal the room's) and `sceneGeneration == $g` |
| `activeSessions/$b` (`:78`) | READER | — | — |
| `activeSessions/$b/$s` (`:80-81`) | inherited | READER and own record and gate open (or delete your own record while the gate is closed). No restore in progress for non-deletes | `userId === auth.uid`, `sessionId === $s`, numeric `sceneGeneration` equal to the room generation (1 if absent). **No epoch or onDisconnect requirement** (R3) |

So the READER branch of the presence write rule is reachable by viewers, but validation demands an epoch token. Only `canWriteBoard` principals can mint one (`scene-connection-epoch.ts:8-21`, `54-56`), so in effect only editors appear in presence. This matches the regression intent in `docs/decisions/006-chunked-firestore-board-persistence.md:319` (C05).

## 4. Protocol

### 4.1 Message types

| Channel | Direction | Payload | Trigger |
|---|---|---|---|
| `activeSessions/$b/$s` set | tab to RTDB | `ActiveSessionRecord` | each `.info/connected` true (`sharing-service.ts:579-610`) |
| `activeSessions/$b` `onValue` | RTDB to all tabs on the board | the full map, which drives `isLazyCollabActive` | `sharing-service.ts:650-695` |
| `mintSceneConnectionEpoch` callable | tab to Functions | `{boardId, sessionId, sceneGeneration}` returns `{connectionEpoch, generation}` | connect, wake, online, transient retry (`collaboration-service.ts:200`) |
| presence `set` | tab to RTDB | the full presence record | after the mint and onDisconnect arming (`:230`) |
| presence `update` | tab to RTDB | `{cursor, selectedElementIds, lastSeen, ...context}` | pointer move (33 ms throttle), cursor clear (`use-collaboration.ts:469-568`) |
| presence `onValue` | RTDB to collaborators | the full room map, minus own session and records without name or colour | `collaboration-service.ts:423-471` |
| element `runTransaction` | tab to RTDB | `ElementDeltaRecord`, replaced only if it wins LWW against the stored record | local change, drag commit, seed, canonical broadcast, nonce re-assert (`collaboration-service.ts:530-541`) |
| element `onChildAdded` / `onChildChanged` | RTDB to collaborators | one record per event, parsed from `data` | `collaboration-service.ts:548-584` |

### 4.2 Ordering on each (re)connection

`publishPresence` (`collaboration-service.ts:190-261`) runs these steps strictly in order, serialized per `board:session` across service instances (`:24-32`). Each step is followed by a staleness check (`disposed`, join token, attempt number, connected flag).

1. Null `connectionEpoch`, so every delta pauses (`:196`).
2. `onConnectionChange(true)` makes the editor read-only and reloads the committed scene. It enters conflict if the generation changed or there are dirty local edits (`board-editor.tsx:335-431`).
3. Mint the epoch (`:200`).
4. Arm `onDisconnect(token).remove()` (`:205`), then `onDisconnect(presence).remove()` (`:211`).
5. `set(presence)` (`:230`).
6. Publish `connectionEpoch`. The hook then re-seeds the whole scene (`use-collaboration.ts:279-287`) and drains any queued canonical scene (`:737-753`).

### 4.3 Epochs, fences and versioning

| Counter or token | Where | Purpose |
|---|---|---|
| Excalidraw `version` / `versionNonce` | each element | Element LWW order |
| Record `version` / `versionNonce` | the RTDB record | Server-side compare-and-set in the transaction (`shouldReplaceElementRecord`, `collaboration-service.ts:35-41`) |
| Connection epoch `token` (UUID) | `system/sceneConnectionEpochs` and every record | Binds writes to one live socket of one tab. Rotated on every mint |
| Epoch `generation` | the same record | Monotonic mint count. Returned but unused by the client (`connection-epoch-service.ts:19-26`) |
| `admissionEpoch` | `system/sceneMaintenance` and the epoch record | Bumped when the gate closes (`scene-collaboration-fence.ts:58-68`). Epochs minted before the bump fail every rule |
| `admissionClosed` | `system/sceneMaintenance` | Blocks new presence, lobby and element writes and makes the mint fail with `unavailable` (`scene-connection-epoch.ts:43`). Deleting your own presence or lobby record stays allowed |
| Scene `generation` | `boards/$b/generation` | Restore universes. The room path is `generations/$g`. A mismatch on mint is `failed-precondition` (`scene-connection-epoch.ts:47-51`). Old-generation listeners self-mute (`collaboration-service.ts:552-558`) |
| `restoreFence` | the room and every generation record | A record must carry the room's current fence (rules `:51`, `:70`) |
| `restoreOperationId` | the room | When present, all non-delete writes are denied |
| `historyProtocolVersion` | the room | When it is 1, the legacy `elements` and `presence/$s` paths are closed |

### 4.4 Reconciliation algorithm

There are three places where LWW happens, and all use the same order: **higher `version` wins; on equal version the lower `versionNonce` wins; otherwise keep the incumbent.**

**A. Writer side (RTDB compare-and-set).** `broadcastElementDeltas` writes each element with `runTransaction(..., {applyLocally: false})`. It replaces the stored record only if `shouldReplaceElementRecord(current, candidate)` (`collaboration-service.ts:530-541`). So RTDB keeps the global winner even when a losing write arrives later. That is also the fix for "Edge case 18: delayed RTDB writes cannot roll back an LWW winner".

**B. Receiver side (`use-collaboration.ts:297-371`).** For each child event:

1. Read the element actually rendered in the editor, not the cached version map (`:304-305`).
2. If local wins (`remote.v < local.v`, or equal version and `remote.nonce >= local.nonce`), keep local. If remote had the same version and a *higher* nonce, re-broadcast the local winner so RTDB converges (`:311-324`). Echoes of a tab's own writes land here, since version and nonce are equal, and do nothing.
3. Otherwise reject an element the receiver does not have if it is incomplete (`:327-329`), merge it over the local element, and validate it (`:331-334`).
4. Call `reconcileElementsLWW(local, [merged])` (`:344`), wrap it in `onRemoteSceneApply('before')`, apply it with `updateScene({captureUpdate: 'NEVER'})`, then call `onRemoteSceneApply('after', persist)`. The 'after' step re-reads Excalidraw's normalized result as the new save baseline (`:355-370`, `board-editor.tsx:610-659`).

**C. `reconcileElementsLWW` (`reconcile.ts:5-41`).**

- Index local elements by id, in a `Map` that preserves insertion order.
- For each remote element:
  - absent locally: append it;
  - `remote.version > local.version`: replace;
  - equal version and `remote.nonce < local.nonce`: replace;
  - otherwise keep local.
- Return `Map.values()`. Local array order is preserved, and new remote ids are appended at the end. Fractional `index` is **not** used for ordering (R10).

**Worked example.**

| id | local (v / nonce / x) | remote (v / nonce / x) | Result | Why |
|---|---|---|---|---|
| r1 | 5 / 900 / 10 | 5 / 300 / 50 | remote (x = 50) | same version, 300 < 900 |
| r2 | 7 / 10 / 0 | 6 / 1 / 99 | local | 7 > 6 |
| r3 | 4 / 200 / 0 | 4 / 800 / 5 | local | 800 > 200. In hook path B the receiver also re-broadcasts r3 at nonce 200 so RTDB converges |
| r4 | — | 1 / 5 / 3 | remote, appended last | new id, complete element |

Output order: `[r1(remote), r2, r3, r4]`.

**D. Local authoring (`broadcastChanges`, `use-collaboration.ts:571-675`).** The element is broadcast if its version moved forward past the known version (`:614`, `:628-631`). It gets a **forced bump** to `max(elem.version, known.version) + 1` with a random nonce (`:621-627`) when any of these hold:

- it became a tombstone;
- it was resurrected (an undo of a delete);
- its properties changed without a forward version (undo or revert).

The bumped element is written back into Excalidraw before broadcasting, with the baseline set first to avoid onChange recursion (`:634-650`). While the pointer is down, changes are buffered and sent once on pointer up (`:654-660`, `425-446`).

**E. Canonical seeding (`broadcastCanonicalScene`, `use-collaboration.ts:680-731`).** After a cloud merge, any element whose properties differ but whose version is not ahead is bumped to `known + 1` so peers accept it. If not ready, the scene is queued until the next epoch.

**F. Compaction merge.** `mergeDeltaRecordsOntoBase` (`reconcile.ts:58-100`) and its server twin `mergeDeltas` (`functions/src/index.ts:66-103`) overlay winning records on the Firestore base. A record with no base element is accepted only if it is a complete element.

## 5. User-visible features

| Feature | Behaviour | Code |
|---|---|---|
| Presence avatars | Remote sessions only (own session filtered; another tab of the same user shows). At most 5 avatars plus a `+N` badge. Image with fallback to initials. Green status dot | `collaborator-bar.tsx:48-76`, `collaboration-service.ts:433-444`, mounted at `board-editor.tsx:3505` |
| Initials | Anonymous users get `A` plus the city's first letter. Otherwise the first and last initials, or the first two letters | `collaborator-bar.tsx:9-20` |
| Anonymous names and colours | `Anonymous <City>` from 20 cities, and 10 colours, by a 32-bit string hash of the uid. Signed-in users keep the hashed colour but use their real name, or the email's local part | `anonymous-user.ts:5-65`, `105-132` |
| Silent anonymous auth | One shared `signInAnonymously` promise per Auth instance, to avoid duplicate uids | `anonymous-user.ts:45`, `80-100` |
| Remote cursors and selection | Throttled to 33 ms, with a trailing timer. Rendered through Excalidraw's `collaborators` map: pointer, colour, username, selected ids. A cursor is cleared on blur, mouse leave, tab hidden and after 8 s idle | `use-collaboration.ts:390-422`, `469-568`, wired at `board-editor.tsx:3609` |
| Built-in Excalidraw user list | Hidden by CSS, so Excalidraw's follow-user UI is unavailable | `apps/whiteboard/src/styles.css:609-613` |
| Follow mode | **Not implemented** (no `onUserFollow` or viewport broadcast anywhere) | — |
| Spectator cap | The first 10 sessions by `joinedAt` (ties broken by `sessionId`) are editors. Others get view mode and the "Viewing mode (Room at editor capacity: 10/10)" banner. Spectators publish presence but no cursor or element writes | `collaboration-service.ts:737-778`, `use-collaboration.ts:89-95`, `527`, `573`, `board-editor.tsx:3509-3536`, `3642` |
| Solo to collab banner | "Connecting to live collaboration..." for 700 ms, read-only, shown only if the user was in solo mode for at least 1 s (never on load) | `board-editor.tsx:2744-2793`, `3538-3566` |
| Reconnect banner | "Refreshing board…" while the canonical refresh runs. The editor is read-only | `board-editor.tsx:335-431`, `3567-3572` |
| Collab to solo | No banner. A full scene save is enqueued | `board-editor.tsx:2794-2815` |
| Inactive tab | Hidden: cursor cleared, presence kept (no flapping, per `tests/inactive-tab-presence-cursor.test.mjs:222-223`). Visible again: `goOnline`, epoch rotation, presence republished, full-scene re-seed | `use-collaboration.ts:498-502`, `collaboration-service.ts:291-306` |
| Undo while collaborating | Native Excalidraw history. Remote applies never enter it (`captureUpdate: 'NEVER'`). Undo or resurrection gets a forced version bump. History is cleared on disconnect, on the `offline` event and on board change | `use-collaboration.ts:358-359`, `621-627`, `board-editor.tsx:337-340`, `433-437`, `445-450` |

## 6. Key flows

### Join board (second tab arrives)

```mermaid
sequenceDiagram
  participant B as Tab B (joiner)
  participant RT as RTDB
  participant F as mintSceneConnectionEpoch
  participant A as Tab A (solo)
  B->>RT: onDisconnect(activeSessions/b/sB).remove() then set(...)
  RT-->>A: activeSessions has 2 records
  RT-->>B: activeSessions has 2 records
  Note over A,B: isLazyCollabActive = true, enabled = true
  A->>A: 700 ms "Connecting..." read-only, flushSave if pending
  par each tab
    B->>B: onConnectionChange(true) reloads canonical scene (read-only barrier)
    B->>F: mint(boardId, sB, sceneGeneration)
    F->>RT: check gate, generation, editor access, transaction new token
    F-->>B: connectionEpoch
    B->>RT: onDisconnect(token).remove(), onDisconnect(presence).remove()
    B->>RT: set(presence/b/generations/g/sB)
  end
  RT-->>A: presence of B (avatar appears)
  B->>RT: seed every scene element via transactions
  RT-->>A: child_added / child_changed, LWW apply
```

### First remote edit

```mermaid
sequenceDiagram
  participant A as Tab A
  participant RT as RTDB
  participant B as Tab B
  A->>A: onChange, broadcastChanges: version moved forward
  A->>RT: runTransaction(elements/e1): replace if candidate wins
  RT->>RT: rules check epoch, presence, gate, generation, fence
  RT-->>B: child_changed(e1)
  B->>B: compare with rendered e1, LWW, updateScene(NEVER)
  B->>B: onRemoteSceneApply('after'): new save baseline
  RT-->>A: child_changed(e1) echo, version and nonce equal, no-op
```

### Concurrent edits on the same element

```mermaid
sequenceDiagram
  participant A as Tab A (v6, nonce 900)
  participant RT as RTDB
  participant B as Tab B (v6, nonce 300)
  A->>RT: txn e1 v6/900
  B->>RT: txn e1 v6/300
  Note over RT: stored v6/900, B's candidate wins (300 < 900), replaced
  RT-->>A: child_changed v6/300, remote wins, A renders B's copy
  Note over A,B: if A's late write arrives after B's, the txn sees v6/300 and aborts (A loses)
  Note over A,B: if a peer holds v6/300 and receives v6/900, it re-broadcasts v6/300
```

### Disconnect and reconnect

```mermaid
sequenceDiagram
  participant T as Tab
  participant RT as RTDB server
  participant P as Peers
  Note over T,RT: socket drops
  RT->>RT: onDisconnect removes epoch token, presence and activeSessions record
  RT-->>P: presence gone, lobby count drops (peer may go solo)
  T->>T: .info/connected false: epoch = null, history.clear()
  Note over T,RT: socket returns
  T->>RT: lobby onDisconnect + set (sharing-service)
  T->>T: onConnectionChange(true): read-only, loadFresh
  alt generation changed or dirty local edits
    T->>T: Conflict state, stays read-only
  else clean
    T->>T: replace scene from canonical head
    T->>RT: mint new epoch, arm onDisconnect, set presence
    T->>RT: re-seed whole scene (LWW transactions)
  end
  Note over T,RT: queued writes from the old socket carry the old token and are denied
```

### Tab goes inactive

```mermaid
sequenceDiagram
  participant T as Tab
  participant RT as RTDB
  participant F as Functions
  T->>RT: visibilitychange hidden: update presence cursor = null
  Note over T: presence record stays, socket stays, no heartbeat
  T->>T: visibilitychange visible: goOnline()
  T->>F: mint (rotates token, epoch null meanwhile)
  T->>RT: onDisconnect re-arm, set presence
  T->>RT: full-scene re-seed (one txn per element)
```

### Undo while collaborating

```mermaid
sequenceDiagram
  participant A as Tab A
  participant RT as RTDB
  participant B as Tab B
  A->>A: delete e1, broadcastChanges: tombstone, version bumped to known+1
  A->>RT: txn e1 isDeleted v8
  RT-->>B: e1 hidden
  A->>A: Ctrl+Z (native history restores e1 at older version)
  A->>A: isResurrected: bump to max(v, known)+1 = v9, new nonce, updateScene(NEVER)
  A->>RT: txn e1 active v9
  RT-->>B: e1 visible again (B's history untouched)
```

### Board deleted while collaborating

```mermaid
sequenceDiagram
  participant O as Owner
  participant FS as Firestore
  participant FN as mirror trigger
  participant RT as RTDB
  participant E as Editor tab
  O->>FS: boardShares deletedAt set
  FS->>FN: onDocumentWritten
  FN->>RT: boardAccess blocked=true, ownerActive=false
  RT-->>E: listeners cancelled (permission denied), presence callback([])
  RT-->>E: activeSessions listener error: [] (retries 9x), lazy collab off
  E->>E: share listener: not allowed, read-only + accessDenied or "Project deleted"
  Note over RT: element records remain; compaction skips deleted shares (index.ts:136, 208)
```

### Maintenance fence kicking in (abandoned generation room)

```mermaid
sequenceDiagram
  participant RT as RTDB
  participant C as compactAbandonedGenerationRoom
  participant FS as Firestore
  participant J as Late joiner
  RT->>C: presence/b/generations/g/s deleted
  C->>RT: presence empty? wait 30 s, presence empty?
  C->>RT: txn compactionLocks/b (180 s lease)
  C->>RT: txn sceneMaintenance/b: admissionClosed, admissionEpoch+1, owner=lock
  J->>C: (mint) unavailable, client retries 8x up to 2 s apart
  C->>RT: presence/b and activeSessions/b empty?
  alt any session record exists
    C-->>C: return active-sessions (no work)
  else empty
    C->>FS: checkpointScene(base + mergeDeltas), up to 4 attempts
    C->>RT: re-verify head, room, presence, prune checkpointed records
  end
  C->>RT: finally: renew own lock, reopen FS control, gate open, release lock
  J->>C: next mint succeeds with the new admissionEpoch
```

## 7. Invariants and defended failure modes

| Invariant | Mechanism |
|---|---|
| No presence or element write without a fresh, server-authorized epoch for (uid, session, scene generation, admission epoch) | Callable (`scene-connection-epoch.ts:24-68`) and rules `:25`, `:50`, `:63`, `:70` |
| Writes queued on a dead socket cannot land after reconnect | Token removed on disconnect before presence (`collaboration-service.ts:203-205`); new token on each mint |
| A StrictMode or second instance cannot delete a newer instance's presence | Epoch-guarded transaction delete (`collaboration-service.ts:178-189`); module-level mint queue (`:21-32`) |
| Liveness means the record exists (no client clocks) | onDisconnect only. Research docs `docs/research/*` back this choice |
| RTDB holds the LWW winner per element | Transactional compare-and-set (`collaboration-service.ts:533-536`) |
| Tombstones and undo-resurrections always beat same-version peer copies | Forced bump (`use-collaboration.ts:607-627`) |
| Remote updates never enter local undo history, and undo never crosses a disconnect | `captureUpdate: 'NEVER'`; `history.clear()` on disconnect, offline, unmount |
| After reconnect, the editor stays read-only until the canonical head is checked | `board-editor.tsx:343-430` |
| A restore or generation switch makes old-room traffic inert | Rules generation and fence checks; listener generation guard (`collaboration-service.ts:552-558`); hook resets on `[boardId, generation]` (`use-collaboration.ts:138-145`) |
| Maintenance excludes writers | Gate close plus `admissionEpoch` bump, then a double check of both registries (`scene-collaboration-fence.ts:52-106`) |
| A slow fence cannot reopen a gate another worker owns | Lock renewal and owner-checked transactions in `finally` (`:109-158`) |
| Elements cannot exceed 256 KiB, and non-BMP text survives websocket framing | ASCII escaping plus a length check (`collaboration-service.ts:43-47`, `511-515`) |
| Incomplete patches never create elements | `isValidExcalidrawElement` (`collaboration-service.ts:717-731`); compaction does the same |
| One persister for legacy remote convergence | Deterministic non-owner leader (`board-editor.tsx:2850-2861`); disabled for history-protocol boards (`:658`) |

## 8. Cross-area touchpoints

- **Sharing and access** (`features/sharing/sharing-service.ts`, `functions/src/project-access.ts`): the lobby (`registerActiveSession`, `subscribeToActiveSessions`); the `boardAccess` and `projectAccess` mirrors read by every rule; `syncBoardAccessToRtdb`. Deployment order matters: rules before backfill means deny-all (`docs/plans/resilient-collab-deployment-order.md`).
- **Scene persistence and history** (`board-editor.tsx` save chain, `functions/src/board-scenes.ts`, `scene-generation-reset.ts`, `scene-deletion-ledger.ts`): `checkpointScene` and `mergeDeltas` in the compactors (`functions/src/index.ts:110-258`); the legacy-to-generation room migration (`board-scenes.ts:2181-2250`); generation reset shares the same `sceneMaintenance` gate and deletes `sceneConnectionEpochs` (`scene-generation-reset.ts:123`, `467`); `restoreFence` and `restoreOperationId` come from history restore.
- **Reconcile shared with functions**: `reconcile.ts:50-51` imports `functions/src/scene-deletion-ledger` by relative path, so the web bundle compiles server code.
- **Export** (`features/workspace/export-boards.ts:184`): merges live RTDB records into exported scenes with `mergeDeltaRecordsOntoBase`.
- **Presentation and slides**: presentation mode disables collaboration and the lobby (`board-editor.tsx:560`, `668`). `tests/slides-model.test.ts` uses `mergeDeltaRecordsOntoBase`.
- **Firebase bootstrap** (`lib/firebase`): `getFirebaseRtdb`, `getSyncAccessFunctionRegion`, emulator flags.
- **MCP bridge**: no direct use of collaboration found in `packages/mcp/src`.

## 9. Observed risks

Severity is a judgement. "Confirmed" means it was traced in code; "possible" means it depends on behaviour outside this scope.

### Rule and server holes

- **R1. Epoch hijack (confirmed).** `scene-connection-epoch.ts:59-62` overwrites `system/sceneConnectionEpochs/$b/$s` for *any* `sessionId` without checking `current.userId === input.uid`. Session ids are readable by every reader in presence (rules `:60`). So any editor can rotate another tab's token and change its `userId`. The victim's presence and element writes are then denied until the victim re-mints, and the client only re-mints on reconnect, visibility or online (R2). This is a targeted denial of service.
- **R2. No re-mint after permission denial (confirmed).** Element and presence failures are only logged (`collaboration-service.ts:396-398`, `537-540`). The fence bumps `admissionEpoch` *before* checking for active sessions (`scene-collaboration-fence.ts:52-69`, then `:102-106`). A peer admitted between the trigger's re-check (`functions/src/index.ts:121`, `181`) and the gate close keeps a stale `admissionEpoch`. Every write it makes is then denied silently until a socket or visibility event.
- **R3. Lobby records need no epoch (confirmed).** Any READER, including anonymous visitors on a `publicRead` link, can PUT arbitrary `activeSessions/$b/<any>` records with their own uid and no onDisconnect (rules `:80-81`). `tests/security-e2e.mjs:259-260` still expects HTTP 200. The effects:
  - Persistent fake records force lazy collab on for everyone.
  - They make the fence return `active-sessions` forever (`scene-collaboration-fence.ts:106`), so the room is never compacted.
  - They defer generation reset (`scene-generation-reset.ts:146`).
  - Nobody else can delete them (the write rule requires `data.userId === auth.uid`).
- **R4. Presence display fields are untyped (confirmed).** The validators (`:63`, `:70`) require `displayName`, `color` and so on to *exist* but not to be strings, and have no `$other` guard. The client only checks truthiness (`collaboration-service.ts:439`), then calls `displayName.startsWith` (`collaborator-bar.tsx:10`). Any editor can crash every peer's avatar bar (the crash class from `tests/security-e2e.mjs:255-270`, now limited to editors). An arbitrary `avatarUrl` is rendered as `<img>` (`collaborator-bar.tsx:39`), which leaks viewers' IP addresses to the URL's host.
- **R15. Generation-pinned read rules are no-ops (confirmed).** RTDB read grants cascade, so the parent READER rules (`:22`, `:60`) already expose every generation. The `$generation` `.read` conditions (`:47`, `:67`) cannot restrict anything.
- **R20. Record and payload versions are not tied (confirmed, editor-trust issue).** The validators do not tie record `version` to the version inside `data` (`:26`, `:51`). An editor can write a record with an enormous `version` that wins every compare-and-set (`collaboration-service.ts:35-41`) while peers render the payload's version.

### Leaks and lingering state

- **R5. Rooms are never compacted while a solo lobby record exists (confirmed).** The compactors trigger only on presence deletion (`functions/src/index.ts:110`, `171`). When a peer leaves and the other tab drops to solo, that tab's presence is removed but its lobby record remains, so the fence returns `active-sessions`. Closing that solo tab later deletes only the lobby record, so no trigger fires. Element records linger and are replayed by `child_added` on the next collab session. Whether the deletion ledger always prevents tombstone resurrection here was not verified.
- **R6. Epoch records leak (confirmed).** Every page load makes a new `sessionId` (`board-editor.tsx:232-236`). Disconnect removes only `token` (`collaboration-service.ts:205`), and whole subtrees are deleted only on generation reset (`scene-generation-reset.ts:467`). So `system/sceneConnectionEpochs` grows without bound.
- **R19. Unremoved unload listeners (minor, cross-area).** The `beforeunload` and `pagehide` listeners added in `registerActiveSession` are never removed on cleanup (`sharing-service.ts:631-634`). Cleanup is idempotent.

### Client correctness

- **R7. `joinedAt` drifts, and peers disagree on the editor cap (confirmed).** `resolveCollabUser` returns no `joinedAt` (`anonymous-user.ts:105-132`). The auth effect replaces the user (`use-collaboration.ts:212-213`, `223`, `229`), so each publish sends `Date.now()` (`collaboration-service.ts:227`), while local ranking uses the fixed `sessionJoinedAtRef` (`use-collaboration.ts:91`). Above 10 sessions, peers can disagree on who is a spectator, and a reconnecting editor drops to the back of the queue.
- **R10. Z-order can diverge (possible).** `reconcileElementsLWW` appends new remote elements and ignores fractional `index` (`reconcile.ts:40`). Peers can render a different z-order than the author until Excalidraw normalizes indices, and that normalization is a local mutation.
- **R11. `clearBoardElements` cannot succeed (confirmed).** It removes the whole `elements` node (`collaboration-service.ts:589-597`). No rule grants `.write` at that level, and generation rooms forbid client deletes (`:50`). It is exported from the hook (`use-collaboration.ts:811`) but unused.
- **R12. Viewers waste callables (confirmed).** View-only tabs join presence, fail the mint with `permission-denied`, and retry 8 times (`collaboration-service.ts:246-259`). That is wasted callable invocations per viewer. Viewers never appear in the avatar bar.
- **R13. The lobby count is not an editor count (confirmed).** It includes viewers and the same user's other tabs (`board-editor.tsx:559-602`), although the comment says "editor sessions". Persist-leader election (`:2855-2861`) can pick a view-only session. The viewer's `persistRemote` then returns early (`:2851`) and editors defer to it, so on legacy, non-history boards nobody mirrors remote convergence.
- **R14. Legacy rooms are denied by generation rules (possible).** The client always uses the generation path once `generation` is a positive integer (`board-editor.tsx:683`, default 1 at `:277`). The element listener requires it (`use-collaboration.ts:294`). But generation rules require `boards/$b/generation` to exist (`:47`, `:50`, `:69`), while the mint tolerates its absence (`scene-connection-epoch.ts:47`). An unmigrated room would deny all collaboration writes. Whether the migration in `board-scenes.ts` always runs first needs checking.
- **R17. Retry budget is shorter than the fence (confirmed).** The transient retry budget is about 12 s (`collaboration-service.ts:251-253`). A fence can hold the gate for up to the 180 s lock with 4 checkpoint attempts. A joiner that exhausts its retries stays unadmitted (no presence, no writes) until a visibility, online or reconnect event.
- **R18. The solo downgrade save has no guards (confirmed).** It runs on every remaining participant with no `isReadOnly` guard (`board-editor.tsx:2794-2815`). The handoff doc's version had `!isReadOnly`. Viewers rely on the server rejecting the save.

### Performance

- **R8. Every tab focus re-seeds the whole scene (confirmed).** Each `visible` or `online` event rotates the epoch (`collaboration-service.ts:291-320`), and each new epoch re-seeds the whole scene with one transaction per element (`use-collaboration.ts:279-287`). That is one callable plus N transactions per tab focus.
- **R9. Join is O(N²) (confirmed).** Each remote child event copies the full scene, runs a linear `find`, reconciles the full scene and calls `updateScene` (`use-collaboration.ts:304-359`). A join that replays N records costs O(N²) work and N re-renders.

### Doc and code disagreements (code wins)

| Doc claim | Code reality |
|---|---|
| Presence at `/boards/$id/presence`; records are raw elements (`docs/features/realtime-collaboration-architecture.md` §3) | Presence lives at `presence/$b[/generations/$g]/$s`. Element records wrap the element JSON string in `data` with epoch metadata (`types.ts:23-34`) |
| 24 cities and 12 colours | 20 cities and 10 colours (`anonymous-user.ts:5-39`) |
| `sessionId = ${uid}_${random}` (architecture §3, lazy-collab handoff §2) | `crypto.randomUUID()` per page load (`anonymous-user.ts:70-74`, `board-editor.tsx:232-236`) |
| User-scoped undo `performScopedUndo` and capture-phase interception (architecture §4A, implementation plan Phase 3) | Not present. Native undo plus version bumps (`use-collaboration.ts:607-627`). `tests/e2e-collab-suite.mjs:564` names it "Native Undo Propagates Without a Custom History Layer" |
| Stale presence pruner every 5 s with a 15 s timeout (architecture §5.2) | Removed; onDisconnect is authoritative (`collaboration-service.ts:419-422`) |
| Pointer throttled to 50 ms (architecture §7) | 33 ms (`use-collaboration.ts:548`) |
| 256 KB enforced by `cleanPayload` | Length check in `broadcastElementDeltas` (`collaboration-service.ts:511-515`). `cleanPayload` only strips undefined and non-finite values |
| Self excluded by `userId` | Excluded by `sessionId` (`collaboration-service.ts:437`), so your other tabs show as collaborators |
| Lobby in Firestore `boardShares/{id}/activeSessions` with a 3-minute stale threshold (lazy-collab handoff §7) | RTDB `activeSessions` with onDisconnect, no staleness (`sharing-service.ts:539-636`) |
| Delta patches via `createDeltaPatch` (lazy-collab handoff §7, resilient handoff §1) | Complete canonical elements (`collaboration-service.ts:477-484`). `createDeltaPatch` is used only by tests |
| Drag coordinates stream through presence while dragging | Presence carries only cursor and selection; peers see the shape jump on pointer up (`use-collaboration.ts:654-660`) |
| Spectators do not broadcast presence | Spectators still publish a presence record; only cursor and element writes are suppressed (`use-collaboration.ts:240-274`, `527`) |
| "Last person standing" purges RTDB with `clearBoardElements` (resilient handoff Task 2, plan Phase 4) | Not called, and it cannot succeed (R11). Purging is server-side after a checkpoint |
| Compactor writes `boardShares.scene` and purges all of `boards/$id/elements` | Uses `checkpointScene` into `boardScenes`, prunes only checkpointed records, is gated by the fence, and has a separate generation-room compactor (`functions/src/index.ts:110-258`) |
| `linkWithCredential` upgrades anonymous users (architecture §3) | Not referenced in `apps/whiteboard/src` |
| `CollaboratorBar` shows "(You)" | `isSelf` and `currentUser` exist but self is never rendered (`collaborator-bar.tsx:5`, `48-76`) |
