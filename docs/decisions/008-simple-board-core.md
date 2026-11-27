# ADR 008: Simple board core (scenes, history, collaboration)

- **Status:** Accepted (2026-11-22). Implemented on branch `rework/simple-core`; Phase 3 (deleting the v1 core) is done (`69bfa2c`, `eb8c8c1`, `d698374`). Not deployed yet; see [§5](#5-implementation-status-phase-3-done). Supersedes the storage parts of ADR 006 (chunked Firestore persistence), ADR 007 (board version history and restore) and ADR 007 (scene maintenance and safe GC), and the epoch/fence parts of the resilient-collaboration design.
- **Context docs:** [codebase guide](../codebase/README.md), [risk register](../codebase/risk-register.md), [bug ledger](../rework/bug-ledger.md), [baseline metrics](../rework/baseline-metrics.md).

## 1. Context

The current core keeps one board consistent across IndexedDB, Firestore and the Realtime Database using about 15 interacting protocol concepts: generations, restore fences, admission / maintenance / connection epochs, read pins, leases, receipts, content-addressed chunks with reverse references, a deletion ledger, and two independent deleters (history cleanup and maintenance GC). This is about 14k of the app's 30k lines, holds most of the known data-loss and stuck-board risks, and needs ~60 KB of security rules.

The product is a self-hostable Excalidraw+ alternative on Firebase, used by individuals and small teams. Boards are typically under a few MB. The design must stay on Firebase (decision 2026-11-22).

## 2. Decision

Replace the core with three small mechanisms that each have one job.

```mermaid
flowchart LR
  subgraph Browser
    ED[Board editor] --> BS[BoardSession]
    BS --> LS[(IndexedDB<br/>local scene + pending flag)]
    BS --> CS[Cloud scene store]
    BS --> RT[Live room]
    BS --> HS[History]
  end
  CS -->|upload gzip object| ST[(Storage<br/>boards/{id}/scenes/*)]
  CS -->|CAS on revision| HD[(Firestore<br/>sceneHeads/{id})]
  HS -->|list| VS[(Firestore<br/>sceneHeads/{id}/versions)]
  RT <-->|LWW element records,<br/>presence| DB[(RTDB rooms/{id})]
  HD -->|onWrite trigger| FN[checkpointScene]
  FN --> VS
  SCH[daily cleanup] --> VS & ST
```

### 2.1 Scenes: one immutable object per revision + a head document

- **Head:** Firestore `sceneHeads/{boardId}`:
  `{ formatVersion: 2, ownerId, projectId, revision: int, objectPath, sha256, sizeBytes, elementCount, updatedAt, updatedBy, lastCheckpointAt }`.
- **Scene object:** Storage `boards/{boardId}/scenes/{revision}-{uuid}.json.gz`, gzip of `{ formatVersion: 2, elements, appState (persisted subset), files: {id → metadata only} }`. Immutable; never overwritten (the UUID avoids two writers colliding on the same revision).
- **Images:** Storage `boards/{boardId}/files/{fileId}` (Excalidraw's file id is already a content hash). Uploaded once, read directly. No callable gateway.
- **Write path (no callables):**
  1. Upload the new scene object.
  2. Firestore transaction: read head; if `head.revision !== baseRevision` → abort with conflict; else set `revision = baseRevision + 1` and the new object fields. Firestore rules enforce `revision == resource.revision + 1` and that the object path belongs to this board.
  3. On conflict: download the newer head scene, merge with plain last-writer-wins (`mergeElements` in `features/board-core/merge.ts`; `reconcile.ts` was deleted in Phase 3: higher `version` wins, ties go to the lower `versionNonce`), and retry from step 1. Excalidraw's own `reconcileElements` is **not** used anywhere: it keeps half-finished gesture frames (bug ledger B39). The failed upload is deleted by the client (best effort; the daily sweep catches the rest).
- **Save guards (bug ledger B02, B07, B09, B10):** opening a board writes nothing; a board whose cloud scene was never downloaded is never saved; an acknowledgement for an older save never clears or overwrites a newer local edit; a cloud refresh never discards pending local edits (they are merged by LWW and stay pending).
- **Read path:** read head (or subscribe with `onSnapshot`), download the object with the Storage SDK, gunzip with `DecompressionStream`.
- **Tombstones:** deleted elements stay as `isDeleted: true` (Excalidraw's normal behaviour). At save time, tombstones whose `updated` is older than 30 days are dropped. A client whose local base is older than that horizon re-bases on the cloud scene (its stale tombstoned ids are not resurrected because LWW compares versions). This replaces the deletion ledger.
- **Access:** Storage and Firestore rules check the existing share model (`boardShares`, `projectShares` and the owner-only member data introduced by the C2 fix) via cross-service `firestore.get()`.

### 2.2 History: checkpoints of the immutable objects

- A Firestore `onDocumentWritten` trigger on `sceneHeads/{boardId}` decides what happens to the **previous** object:
  - If the previous checkpoint is older than 5 minutes (or the write's reason is `restore`, `import` or `named`), keep it as a version: create `sceneHeads/{boardId}/versions/{revision}` `{ revision, objectPath, createdAt, createdBy, elementCount, sizeBytes, reason, label?, expiresAt: +30 days (none for named) }`.
  - Otherwise delete the previous object.
- **List:** query `versions` ordered by `revision desc`, paginated. **Preview:** download the object.
- **Restore = a normal edit, applied atomically.** Load the version's elements; give every restored element `version = max(current version of that id, restored version) + 1`; tombstone current elements absent from the version the same way; save through the normal write path with reason `restore`. The initiator applies it with `captureUpdate: NEVER` and clears undo history, so Ctrl+Z cannot undo a restore (ADR 007 decision kept). Collaborators simply receive a newer revision and merge it. Offline edits made after the restore still merge by LWW instead of being discarded (intentional improvement over ADR 007).
- **Retention:** a scheduled daily function deletes versions past `expiresAt` (object first, then document) and sweeps orphaned scene objects older than 1 day that are referenced by neither the head nor a version.
- **Images in history (B30):** a version object lists the file ids it references. The daily sweep deletes a file under `boards/{id}/files/` only if it is older than 1 day and referenced by neither the head nor any retained version, so previews and restores of any retained version keep their images.
- **Local-only boards** (no sign-in) keep the same model in IndexedDB: a capped list of local checkpoints.

### 2.3 Collaboration: LWW element records + presence, nothing else

- **Lazy collaboration (B56, user requirement 2026-10-04):** a solo board subscribes only to a tiny session list `rooms/{boardId}/sessions/{sessionId}` = `{ uid, joinedAt }` (with `onDisconnect().remove()`). Element records, presence and cursors are subscribed and written only while that list has ≥2 sessions, and torn down when it drops back to 1.
- RTDB `rooms/{boardId}/elements/{elementId}` = `{ version, versionNonce, data (JSON string), updatedBy, updatedAt }`, written by transaction that only accepts a higher `(version, versionNonce)`.
- RTDB `rooms/{boardId}/presence/{sessionId}` = `{ uid, name, color, avatarUrl?, cursor, selectedIds, role, lastSeen }` with `onDisconnect().remove()`, active only in collaboration mode.
- Remote applies use `captureUpdate: NEVER` (never enter local undo). Local undo that resurrects an element bumps its version so peers accept it.
- **Persistence while collaborating:** a client saves when its scene contains element versions newer than the last persisted head (tracked from the head snapshot). The author saves first; if the author disappears, a peer notices the unpersisted versions after 5 s plus jitter and saves. CAS + merge makes concurrent saves safe.
- **Room cleanup:** element records whose version is ≤ the persisted head version are removed by the saver with a version-checked transaction; a daily job removes rooms with no sessions and no records newer than the head. Every conditional RTDB transaction must treat an initial `null` (cold cache) as "retry with the server value", never as abort, and compare records canonically (B22).
- **Reconnect (B18, B60, B62):** after a disconnect the client re-reads the head from the server (not cache) before accepting edits; pending local edits are then merged by LWW and saved. This replaces today's read-only conflict view (intentional behaviour change; the conflict view remains only for a scene that fails validation). Undo stays scoped to one tab and one board session and is cleared on disconnect, `offline`, board change and unmount; a solo → collab upgrade keeps it.
- **Rules:** element and presence writes require board edit (or read for presence) access via the RTDB access mirror, validate types and sizes, and require `presence.uid == auth.uid`.

### 2.4 The seam: `BoardSession`

The editor talks only to one interface (introduced in Phase 1 around the old core, then re-implemented on the new core):

```ts
interface BoardSession {
  load(): Promise<LoadedBoard>            // scene, role, revision, metadata
  saveLocal(scene: BoardScene): void      // debounced; local first
  status$: Subscribable<SyncStatus>       // Synced locally / Saving / Synced / Conflict / Offline / Error
  remote$: Subscribable<RemoteSceneUpdate>// newer head or live element records to merge
  room: LiveRoom                          // presence, cursors, broadcast(elements)
  history: BoardHistory                   // list(page), load(versionId), restore(versionId), checkpoint(label)
  dispose(): void
}
```

A feature flag `VITE_BOARD_CORE=v1|v2` selected the implementation during Phase 2 so both could be measured with the same harness. Phase 3 removed the flag and the v1 implementation; v1 can be measured from git history (`--ref aa5fa0b`).

## 2.5 Behaviour contract

The new core must satisfy every **Preserve** invariant in the [bug ledger's behaviour contract](../rework/bug-ledger.md) (52 items, distilled from 94 fixed bugs). The ledger's carry-forward test list is the acceptance suite for the `v2` implementation.

## 3. Migration

- **Lazy, per board:** on open, if `sceneHeads/{boardId}` is missing but the legacy `boardScenes/{boardId}` exists, the client calls `migrateBoardToV2`. The function reads the legacy head with the existing server-side reader, writes the v2 object and head (`revision: 1`), and converts history versions newer than 30 days into v2 version documents.
- **Batch:** an admin script runs the same function for all boards before the legacy code is deleted.
- The legacy read path stays until every board is migrated (Phase 3), then the chunked storage, maintenance/GC, generation reset, history protocol, epoch/fence code and their rules are deleted.

## 4. Consequences

- **Simpler:** about 10 concepts removed; target core ≈ 4–6k lines instead of ≈ 14k; rules shrink substantially.
- **Cheaper per save:** one Storage upload + one Firestore transaction; no callables, no per-chunk reference docs.
- **Restore no longer discards offline work** and no longer needs a cross-store lock.
- **Trade-offs:** a save uploads the whole compressed scene (fine for boards up to tens of MB; revisit with delta objects if real boards exceed that). Tombstones older than 30 days are forgotten, so a client offline for longer than that re-bases rather than merging deletions. Version granularity is one checkpoint per 5 minutes of activity rather than every save.

## 5. Implementation status (Phase 3 done)

As of 2026-11-22 on branch `rework/simple-core` (nothing deployed):

| Phase | Commits | Result |
|---|---|---|
| 2: new core behind a flag | `515f573`, `e135f98`, `8d81e1c`, `67ee536`, `a68dfa1`, `aefbc8e` | v2 client (`features/board-core`), backend (`functions/src/v2`), merged rules, editor wiring, parity gaps closed |
| 3: delete v1 | `69bfa2c` (client), `eb8c8c1` (server and rules), `d698374` (tests and CI) | v2 is the only core; about 10k client and 7.7k server source lines and about 60 KB of rules removed; the migration path stays until every environment has run `scripts/v2/migrate-all.mjs --apply` |
| Fixes found while verifying | `fe2e2b0`, `d70c5b5`, `ca0c937`, `cbee537`, `4e903c4` | CAS race reported as permission-denied; own commit replayed as remote; hidden-tab remote-apply guard; Storage token revocation (#11) and server-time room `joinedAt` (#13); local-only without Firebase, live access changes (B72/B73), owner fallback (B70), export of unmigrated boards and missing images (B80), `canEdit`-ranked room sessions |

Implementation details and deviations from this ADR: [v2-backend.md](../rework/v2-backend.md#deviations-from-adr-008), [v2-client.md](../rework/v2-client.md#deviations-from-adr-008-and-why), [v2-integration.md](../rework/v2-integration.md). Deploy order: [phase3-plan.md](../rework/phase3-plan.md#deploy-order-for-the-user-nothing-is-deployed-from-this-branch).

### Behaviour changes users can notice (compared with v1)

- **Restore** is a normal edit. It no longer discards offline or pending work (those edits merge by LWW), it is not undoable (undo is cleared), and only the person restoring sees the blocking modal; collaborators receive the new revision.
- **Reconnect** makes the board read-only ("Refreshing board…") only until the server head is re-read; pending edits then merge and save. The conflict view remains only for a scene object that fails validation, with a single "Keep Local Version" action; the v1 "save as new board" and "download draft" actions are gone.
- **History granularity** is one version per 5 minutes of activity, plus every restore, import and named save, instead of every save. Versions expire after 30 days; named versions do not.
- **The collaboration banner** is informational; the canvas stays editable while it shows.
- **Spectator cap**: the first 10 editing sessions (`canEdit: true`) by server join time edit; viewer sessions do not count. A reconnecting editor gets a new join time and can lose its slot. Since `cbee537` the rules refuse back-dated `joinedAt`.
- **Viewers of unmigrated boards** trigger the server migration on open; there is no client-side legacy reader. If the migration fails, the viewer gets "Could not load board".
- **Private (unshared) boards** have no live room; two tabs of the owner sync through the head listener only.
- **Speaker notes** are stored only under `slideNotes/{id}`; history previews show each version's notes and a restore writes them back.
- **Storage download tokens** under `boards/{id}/` are revoked whenever the board's read access narrows.

The client issues the ported suites found (local-only boards without Firebase, live access changes, owner fallback on a share-policy timeout, export of unmigrated boards and missing images, `canEdit`-ranked room sessions) were fixed in `4e903c4`. Open items: Phase 3b (trim the outbox, receipts and lineage from `packages/storage`); the legacy-data purge after migration.
