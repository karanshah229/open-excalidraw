# v2 board core: client half

Client half of [ADR 008](../decisions/008-simple-board-core.md), written in Phase 2. Everything lives in `apps/whiteboard/src/features/board-core/` (TypeScript strict, framework-free core, one thin React adapter). Nothing imports `functions/src`. Since Phase 3 (`69bfa2c`) it is the only client core: the editor uses it through `features/editor/persistence/use-board-persistence.ts` (see [v2-integration.md](v2-integration.md)); there is no `VITE_BOARD_CORE` flag any more.

## Module map

```mermaid
flowchart LR
  HOOK[use-board-session.ts<br/>React adapter] --> S[v2-board-session.ts<br/>BoardSession]
  S --> LS[local-scene-store.ts<br/>IndexedDB / memory]
  S --> CS[cloud-scene-store.ts<br/>CAS save loop]
  S --> LR[live-room.ts<br/>lazy collaboration]
  S --> H[history-client.ts]
  CS --> CB[cloud-backend.ts port] --> FCB[firebase-cloud-backend.ts<br/>Firestore + Storage]
  LR --> RT[room-transport.ts port] --> FRT[firebase-room-transport.ts<br/>RTDB]
  S & CS & LR & H --> M[merge.ts / dirty.ts / format.ts]
  SV[services.ts] --> FCB & FRT & LS
```

| File                                              | Job                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `format.ts`                                       | Mirror of `functions/src/v2/format.ts`: constants, path builders (`sceneHeadPath`, `versionPath`/`sceneVersionPath`, `sceneObjectPath`, `fileObjectPath`, room paths), head/version/object types, gzip codec (`CompressionStream`), `packSceneObject` (bytes + sha256). `tests/v2-backend/format-contract.test.mjs` passes against it. |
| `merge.ts`                                        | Pure LWW (`mergeElements`, `winsOver`), `pruneTombstones`, `rebaseStaleLocal`, `replaceSceneTransform` (restore/import), version index helpers, `VersionGuard` (monotonic versions for deletions/resurrections), `canonicalStringify`, `contentSignature`. Self-contained; Excalidraw's `reconcileElements` is not used.               |
| `dirty.ts`                                        | Content-based dirtiness vs the persisted head (transport fields ignored, signatures cached per element object).                                                                                                                                                                                                                        |
| `board-session.ts`                                | The seam: `BoardSession`, `LoadedBoard`, `SyncStatus`, `RemoteSceneUpdate`, `LiveRoom`, `BoardHistory`. Types only.                                                                                                                                                                                                                    |
| `runtime.ts`                                      | `ValueStore` (Subscribable), injectable `Clock`, `Connectivity`, backoff, error classification, data-URL helpers.                                                                                                                                                                                                                      |
| `cloud-backend.ts`, `firebase-cloud-backend.ts`   | Port + Firebase implementation: head read (server/cache), head listener, CAS as one write (rules enforce `revision + 1`), object put/get/delete, versions query.                                                                                                                                                                                                       |
| `cloud-scene-store.ts`                            | Single-flight save loop, debounced 450 ms with a 3 s maximum wait and a 2 s minimum interval between saves (`flush()` bypasses both): compose (merge pending onto the downloaded head, prune tombstones), upload files once, upload object, CAS, conflict → delete upload, adopt newer head, retry with jitter (bounded, 6), transient errors → backoff, denial → `blocked`.                                                     |
| `local-scene-store.ts`                            | Minimal key-value port (IndexedDB / memory): one record per (uid or `local`, board) with scene + bytes, content-based `pending`, `downloaded`, base revision/time; capped local checkpoints.                                                                                                                                           |
| `history-client.ts`                               | Cloud history (list by revision desc with cursor, preview, restore, named checkpoint) and local history for local-only boards.                                                                                                                                                                                                         |
| `room-transport.ts`, `firebase-room-transport.ts` | Port + RTDB implementation: sessions with `onDisconnect`, LWW element transactions (cold `null` safe), version-checked cleanup, presence; listener counters for tests.                                                                                                                                                                 |
| `live-room.ts`                                    | `LiveRoomController`: solo/collab switching, element dedupe vs rendered scene, re-assert lost races, presence throttle and idle/blur clearing, reconnect detection.                                                                                                                                                                    |
| `v2-board-session.ts`                             | Composes the above; keeps a `view` of the editor scene so echoed remote applies are no-ops.                                                                                                                                                                                                                                            |
| `services.ts`                                     | `defaultBoardCoreServices()` (app Firebase singletons, import only) and `connectEmulatorServices()` (isolated app on emulators, `demo-*` only).                                                                                                                                                                                        |
| `use-board-session.ts`                            | `useBoardSession(boardId, options)`: one session per (board, uid, mode, project, collaboration); role applied live; remote updates and undo resets via callbacks in refs; status via `useSyncExternalStore`; reconcile on focus, flush on `pagehide`.                                                                                  |

### Why its own local store instead of `packages/storage`

`packages/storage`'s RxDB `WorkspaceStore` carries v1 concepts that Phase 3b will trim (string revision ids, history outbox projection, deletion ledger, `cloudScenePending`, per-board sync status), and its save path writes through the v1 history store. v2 needs only "latest scene + pending flag + base revision", so `local-scene-store.ts` is ~250 lines over an atomic `get/update` port. Workspace metadata (board list, names, projects) stays in `packages/storage`; `V2BoardSessionOptions.legacyLocalScene` imports a v1 local scene once.

## Behaviour contract coverage

Unit tests: `tests/v2-client/merge.test.ts` (M), `cloud-scene-store.test.ts` (C), `v2-board-session.test.ts` (S). Emulator tests: `emulator-sync.test.mjs` (ES), `emulator-room.test.mjs` (ER). "Editor" means the item is enforced by the editor using a session API listed in the code column; it gets an E2E test when the editor is wired (Phase 2).

| #     | Contract item                                                         | Code                                                                                                        | Test                                                             |
| ----- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| 1     | Delete all + reload shows empty canvas                                | tombstones persisted like any element; empty committed scene is a normal head (`cloud-scene-store` compose) | C "tombstones…", S status machine; reload E2E: editor            |
| 2     | Committed empty scene authoritative                                   | load uses the head object only; no legacy/local fallback when a head exists (`v2-board-session.load`)       | S offline/reload                                                 |
| 3     | Opening writes nothing                                                | nothing is enqueued until `saveLocal`; load writes only IndexedDB                                           | C "opening a board writes nothing", S status machine             |
| 4     | `restoreElements` on load                                             | Editor (session returns plain elements)                                                                     | editor                                                           |
| 5     | Import replaces as one LWW edit                                       | `replaceSceneTransform` + save reason `import`                                                              | M restore transform                                              |
| 6     | Saves serialized; never cross board/user                              | single-flight loop; `checkContext` (uid), `dispose` stops writes                                            | C single-flight, C "captured for one user"                       |
| 7     | Older ack never clears newer edit                                     | `acknowledge` clears only its snapshot; local `pending` is content-based                                    | C "older acknowledgement"                                        |
| 8     | Never-downloaded board not editable/saved                             | `readOnly: 'not-downloaded'`; save always merges onto a server-downloaded head                              | C "never saves without a downloaded base", S offline, ES offline |
| 9     | Accepted cloud scene stored locally                                   | `writeCloudScene` on load and on every adopted head                                                         | S offline/reload, ES offline                                     |
| 10    | Retry with backoff; status on mount/focus                             | `handleSaveError` backoff; `reconcile()` (hook calls on focus)                                              | C offline, C denied                                              |
| 11    | Remote merged per element, never rolls back                           | `applyRemote` LWW into view; editor merges with `mergeElements`                                             | M LWW, C adopt head                                              |
| 12    | CAS conflict merge + jitter; lost reply safe                          | conflict loop; `unconfirmed` map recognises a lost commit                                                   | C concurrent writers, C lost reply, ES concurrent saves          |
| 13    | Reconnect reads head from server                                      | `recover()` → `refreshFromServer()` (`getDocFromServer`), read-only meanwhile                               | S reconnect                                                      |
| 14    | First head write binds owner                                          | `HeadWrite.ownerId` (+ upload metadata) checked by v2 rules                                                 | ES concurrent saves (owner), ES stranger cannot claim            |
| 15    | Abandoned-room edits not lost                                         | `recoverRoomRecords` one-shot read on open; peer fallback; cleanup only records not newer than head         | S peer fallback, ER peer persists, ER cleanup                    |
| 16    | RTDB transactions: cold `null` + canonical                            | `writeElement`/`removeElementIfPersisted` return a value for `null`; numeric stamp compare                  | ER room LWW (cold client)                                        |
| 17    | No endless save loop                                                  | `sameObjectContent` no-op; echo detection in `saveLocal`                                                    | C tombstones/no-op, S echo                                       |
| 18    | Listing/preview never writes                                          | history only reads                                                                                          | S history, ES restore                                            |
| 19    | History never crashes offline                                         | cloud: `HistoryOfflineError`; local: works offline                                                          | editor shows message                                             |
| 20    | Restore never changes roles; viewers refused                          | `HistoryPermissionError`; role is an input                                                                  | S viewers, ES viewers                                            |
| 21    | Rename survives saves                                                 | N/A in board-core: scene heads carry no name                                                                | —                                                                |
| 22    | Remote never in undo                                                  | `RemoteSceneUpdate` contract: apply with `captureUpdate: NEVER`                                             | editor                                                           |
| 23    | Deletions/resurrections bumped                                        | `VersionGuard.normalize`                                                                                    | M VersionGuard, S lazy room, ER bumped deletion                  |
| 24    | Broadcast version = persisted; idempotent bumps                       | same normalized `view` broadcast and saved; guard records before returning                                  | S lazy room (persisted v3), M VersionGuard                       |
| 25    | No stale auto-restore; offline edits merge                            | restore is an LWW edit; offline pending merged on load/reconnect                                            | S history, ES restore + offline                                  |
| 26    | Remote apply never saves/cancels user save                            | `saveLocal` ignores echoes; remote updates never touch pending                                              | S echo, ER "B does not re-save"                                  |
| 27    | Pure LWW for live applies                                             | `mergeElements`, `drainIncoming`                                                                            | M                                                                |
| 28    | Dedupe vs rendered scene                                              | `getRenderedElements` in `drainIncoming`                                                                    | S lazy room                                                      |
| 29    | RTDB record is LWW winner, complete                                   | transaction + `parseElementRecord` rejects partial records                                                  | M wire, ER room LWW                                              |
| 30    | Late peer converges; joiner sees latest                               | seed unpersisted elements on entering collab + flush save                                                   | S lazy room                                                      |
| 31    | ASCII-escaped wire; no undefined/NaN                                  | `serializeElement`, `cleanPayload`                                                                          | M wire, ER Unicode                                               |
| 32    | Presence returns; no clock pruning; cursor cleared                    | republish on reconnect/visible; no pruner; blur/hidden/8 s idle                                             | S presence                                                       |
| 33    | Each session once; not self                                           | `receivePresence` filters own session                                                                       | S lazy room, ER presence                                         |
| 34    | Old cleanup never removes newer presence                              | session id per instance; remove only own key                                                                | design (fake + RTDB rules)                                       |
| 35    | No periodic Firestore writes; mirror lag not permanent                | presence in RTDB only; join/listener retry with backoff                                                     | design                                                           |
| 36    | No banner solo; solo streams nothing                                  | lazy room; `mode$` for the banner                                                                           | S lazy room, ER lazy                                             |
| 37    | Collab end persists merged scene                                      | `handleModeChange` collab→solo saves `view` (current appState and files)                                    | S lazy room                                                      |
| 38    | Viewers never persist                                                 | `canWrite()` gates save, peer fallback, broadcast                                                           | S viewers/peer fallback, ES viewers                              |
| 39    | Reload head before edits after reconnect; first event not a reconnect | `recover()`; `handleConnected` ignores first `true`                                                         | S reconnect                                                      |
| 40    | Undo scoped; ends on network loss                                     | `undoReset$` on disconnect/offline; new session per board                                                   | S reconnect                                                      |
| 41–43 | Fit-to-content, first-onChange edit, undo clears dirty                | Editor; 43 also in session (`discardPending` when content returns to head)                                  | S echo (undo to committed)                                       |
| 44    | Close warning on pending                                              | `SyncStatus.pending` (local-only: only while a device write is in flight)                                                             | S status machine, S local-only                                   |
| 45    | Guest drafts survive; viewer never replays                            | local record keyed by uid; viewers never write                                                              | S offline/reload                                                 |
| 46    | Fresh tab restores everything                                         | head + files hydration                                                                                      | ES offline (fresh device hydrates image)                         |
| 47    | Local boards without cloud reads                                      | `mode: 'local-only'` never touches the network                                                              | S local-only                                                     |
| 48    | Grants/revocations live                                               | `setRole()`; denial → `blocked`, `resume` on role change                                                    | C denied                                                         |
| 49    | Deleted project owner keeps read-only view                            | denied load keeps the downloaded local copy, `readOnly: 'blocked'`                                          | ES stranger (blocked)                                            |
| 50    | Images survive, upload once, no byte loss                             | `uploadFiles`/`putFileOnce`, `hydrateFiles`, `mergeFiles`                                                   | C images, ES images                                              |
| 51    | Shared-while-open saves to shared location                            | single location per board in v2                                                                             | —                                                                |
| 52    | No auto reload with open editor                                       | shell                                                                                                       | —                                                                |

## Tests and results (2026-11-22)

*Phase 2 results. Since then `tests/v2-client/parity.test.ts` was added, all four unit files run in `pnpm test:unit` and `pnpm test:v2-client`, and the emulator tests run in CI (`emulator-backend` job). Phase 3 fixed `cloud-scene-store.ts` twice (`fe2e2b0`: a CAS race reported as permission-denied is a conflict; `d70c5b5`: our own commit is never replayed as a remote head), each with a unit test or covered by the existing ones.*

| Suite                                                       | Command                                                                                | Result                            |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------- | --------------------------------- |
| Unit: merge, format, wire, dirty                            | `node packages/mcp/node_modules/tsx/dist/cli.mjs --test tests/v2-client/merge.test.ts` | 10/10                             |
| Unit: cloud store (in-memory backend)                       | same, `tests/v2-client/cloud-scene-store.test.ts`                                      | 13/13                             |
| Unit: session, history, room (fakes)                        | same, `tests/v2-client/v2-board-session.test.ts`                                       | 10/10                             |
| Format contract (backend's test)                            | `node --test tests/v2-backend/format-contract.test.mjs`                                | 2/2                               |
| Emulator: sync + room, two clients, Firebase JS SDK in Node | `node tests/v2-client/run-emulator-tests.mjs`                                          | 8/8, three consecutive green runs |

The emulator runner copies the **real repository rules** (via `tests/v2-backend/rules-files.mjs`; the Phase 2 fragments in `docs/rework/v2-rules/` were deleted in Phase 3) into `.system_generated/v2-client/rules/`. It starts auth, Firestore, RTDB and Storage on ports 9600–9640 (`v2-client.firebase.json`, project `demo-v2-client`, UI off) and seeds the workspace docs and RTDB access mirror that the rules check, using the emulator admin token.

- On Windows it uses Android Studio's JBR (Java 21+) and a short `TMP`/`TEMP` under `.system_generated/tmp`.
- It does not set `JAVA_TOOL_OPTIONS`: Java echoes it on stderr and firebase-tools then treats the Storage rules runtime as failed.
- The checkpoint trigger does not run here (the backend suite covers it); the restore test seeds the version document the trigger would write.

`tsc -b` for the whiteboard app and `eslint` are clean for these files.

## Integrating with the editor

**Phase 1** (seam around v1): implement `BoardSession` over the existing core using these types; keep the editor calling only `load / saveLocal / flush / reconcile / status$ / remote$ / undoReset$ / room / history / setRole / dispose`.

**Phase 2** (switch to v2 behind `VITE_BOARD_CORE=v2`, the flag Phase 3 removed; these steps are what `use-board-persistence.ts` and `v2/scene-adapter.ts` now do):

1. `useBoardSession(boardId, { mode, role, identity, ownerUid, boardOwnerId, projectId, collaboration, getRenderedElements, onRemote, onUndoReset })`. `mode: 'local-only'` for signed-out/guest-local boards.
2. Initial data: `loaded.scene` through `restoreElements` (B04). `loaded.readOnly` → view mode.
3. `onChange`: after real interaction only (B02/B65), call `session.saveLocal({ elements: getSceneElementsIncludingDeleted(), appState, files })`. If `bumped.length`, nothing else to do: the session also emits them on `remote$` as `local-bump`.
4. `onRemote(update)`: `api.updateScene({ elements: mergeElements(api.getSceneElementsIncludingDeleted(), update.elements), captureUpdate: CaptureUpdateAction.NEVER })`, `api.addFiles(Object.values(update.files ?? {}))`; apply `update.appState` if present. Keep the v1 before/after-apply guard for the next animation frame (the session's echo check is a second line of defence).
5. `onUndoReset` → clear Excalidraw history. Restore: apply `result.scene` with `NEVER`, then clear history (`result.clearUndo`).
6. Close warning: `status.pending`. `beforeunload`/in-app navigation: `await session.flush()`.
7. Cursor: `session.room.setCursor(pointer, selectedIds)`; collaborators: `room.peers$`; banner: `room.mode$` (only after 1 s solo, B55).
8. Role changes from the sharing helpers → `setRole` (no session recreation).

## Deviations from ADR 008 (and why)

- **Head has no `lastCheckpointAt`.** The backend rules allow exactly the keys in `functions/src/v2/format.ts`; the trigger tracks checkpoint age itself. The client writes only its own fields and never touches owner/project on update.
- **First head write binds the board's real owner**, not the caller: `HeadWrite.ownerId`/`projectId` come from `boardOwnerId`/`projectId` (an editor may create the first head of a shared board). Uploads carry `uploaderUid/ownerId/projectId` custom metadata because Storage rules need the binding before a head exists.
- **Named checkpoint = one forced `named` revision** carrying the current content (pending edits merged in); the backend trigger lists that object itself as `versions/{newRevision}` with the label and no expiry (v2-backend.md deviations).
- **Images swept during a long offline stretch**: a file not referenced by the current head is re-checked (and re-uploaded from local bytes) when our last confirmation is older than half the 1-day orphan grace.
- **onDisconnect ordering (B49)**: resolved. The merged RTDB rules allow arming `onDisconnect().remove()` on a missing session/presence record, and `firebase-room-transport.ts` now arms it before every session/presence write (no write-then-arm fallback).
- **Abandoned-room recovery (B21) is a one-shot `get` on open**, not a listener, so it does not break lazy collaboration (B56); the opener saves recovered records (a write on open, only when such records exist and only for editors).
- **Stale re-base**: ADR §2.1 says a client whose base is older than the horizon re-bases. Implemented as `rebaseStaleLocal`: elements the old base knew that are missing from the cloud are dropped (deleted and pruned meanwhile); elements created after the base are kept.
- **Oversized elements (B54)**: skipped live; peers receive them from the next head via the head listener.
- **Undo-to-committed (B66)**: dirtiness is content-based, so the session drops a pending save when content returns to the head, even though versions moved on.
- **Reconnect** makes the session read-only (`reconnecting`) until the server head is merged; the v1 conflict view remains only for an invalid scene object (`conflict`).

## Requests (files outside this ownership)

- Done: root `package.json` (CI agent): add `test:v2-client` = the three unit files above under tsx `--test`, and `test:v2-client:emulators` = `node tests/v2-client/run-emulator-tests.mjs`; add the unit command to `tests/run-unit-tests.mjs`.
- Done: `docs/rework/PROGRESS.md` port table: `v2-client.firebase.json` uses 9600–9640.
- An empty directory `D:\v2cj` was left from an earlier runner variant (the safety check blocked removing it); it can be deleted.

## Open questions

1. ~~RTDB rules: allow arming `onDisconnect` before the first write.~~ Resolved by the backend integration (strict B49 order).
2. Private (unshared) boards have no RTDB access mirror, so they must run without a room (`collaboration: false`, the hook default); two tabs of the same owner then sync through the head listener only. Passing a room for a private board would retry the denied session write forever (bounded backoff, 5 s cap).
3. ~~Storage rules deny `getMetadata` on a missing object.~~ Resolved: the merged storage rules allow an existence check of a missing file (`allow get: if resource == null ...`).
4. `firebase/storage` uploads retry up to 10 min by default; the store relies on `Connectivity` to avoid starting uploads offline. Consider lowering `maxUploadRetryTime` for v2.
5. ~~Local-only boards in a build without a Firebase configuration.~~ Fixed in `4e903c4`: `defaultBoardCoreServices()` returns `null` then, and `useBoardSession` falls back to `localKeyValueBackend()` for `mode: 'local-only'`.
6. ~~Live-room ranking.~~ Fixed in `4e903c4`: sessions carry `canEdit` (rules since `cbee537`), `isSpectatorSession` ranks only `canEdit === true` sessions, and `roleChanged()` re-publishes the record on a role flip.
