# Board version history, snapshots and restore

Scope: board version history, local and cloud snapshots, the history outbox and sync worker, preview, restore, restoration gating, sync-status indicators and the history backend (Cloud Functions plus scheduled cleanup). All references are relative to the repository root. Code was read on 2026-11-21 and wins over the docs it is compared with.

## 1. Purpose and summary

Every successful changed logical save of a board (canvas, name or speaker notes) becomes an immutable, complete version. Owners and editors can browse those versions, preview one in an isolated read-only canvas, and restore it. Restore replaces the whole board (scene, images by reference, name and notes) in a new **generation**, starts a new **branch**, and hides every version that came after the restore point.

The feature has three layers:

| Layer | Where | What it owns |
|---|---|---|
| Device history | `packages/storage/src/board-history.ts` (IndexedDB `agentic-whiteboard-history-v1`) | The current committed board, an immutable local version per save, content-addressed payloads and an upload **outbox**. It is the source of truth for local content; RxDB is a projection (`packages/storage/src/index.ts:417-428`). |
| Client sync and UI | `apps/whiteboard/src/features/workspace/history-sync.ts`, `apps/whiteboard/src/features/history/*`, wiring in `apps/whiteboard/src/routes/board-editor.tsx` | Draining the outbox to Firebase (head publication plus history-only imports), the history dialog, preview, restore initiation, the editing gate and restore hydration. |
| Cloud history | `functions/src/board-history*.ts` | Version and branch metadata on `boardScenes/{boardId}`, bounded authorized reads, history-only imports, the durable restore worker, and hourly/minutely cleanup and recovery jobs. |

An analogy: each version is a "photo" of the board, but the photo is stored as a list of numbered puzzle pieces (chunks). Two consecutive photos share every piece that did not change, so only the changed pieces cost new storage. Restore does not rewind the album; it starts a new album (generation G+1) whose first photo is a copy of the chosen one.

## 2. File inventory

| File | Lines | Responsibility | Key exports |
|---|---|---|---|
| `apps/whiteboard/src/features/history/history-model.ts` | 53 | UI types and pure helpers for grouping and pagination | `HistoryEntry`, `HistorySnapshot`, `HistorySource`, `groupHistory`, `mergeHistoryPages` |
| `apps/whiteboard/src/features/history/history-service.ts` | 246 | Calls the `boardHistory`/`restoreBoardVersion` callables; verifies manifests and chunk digests; hydrates images; persists pending restore identity; builds cloud and local `HistorySource`s | `readHistorySnapshot`, `readHistoryNotes`, `readCurrentHistoryContext`, `recoverPendingCloudRestore`, `cloudHistorySource`, `localHistorySource`, `toHistoryEntry`, `LegacySceneHistoryError` |
| `apps/whiteboard/src/features/history/history-dialog.tsx` | 248 | History dialog: day-grouped timeline, isolated preview canvas plus notes, restore button with reasons, data-loss confirmation | default `HistoryDialog` |
| `apps/whiteboard/src/features/history/history-editing-gate.ts` | 19 | Per-tab, per-board synchronous mutation fence with an epoch counter and DOM event | `historyEditingState`, `setHistoryEditingState`, `assertHistoryMutationAllowed` |
| `apps/whiteboard/src/features/history/restoration-progress.tsx` | 17 | Blocking "Restoring board" modal with retry | `RestorationProgress` |
| `apps/whiteboard/src/features/history/history-dialog.css` | 43 | Dialog, preview, confirm and progress styles (z-index 700-705) | none |
| `apps/whiteboard/src/features/workspace/history-sync.ts` | 440 | Outbox worker: legacy (protocol 0) path, fence refresh, history-only staging/import, field intents (rename/notes CAS), head commit, reconciliation | `syncBoardHistory`, `refreshHistoryFence` |
| `apps/whiteboard/src/components/use-history-sync-status.ts` | 97 | Reads outbox counts for the info popover | `useHistorySyncStatus` |
| `apps/whiteboard/src/components/sync-status-dropdown.tsx` | 461 | Info popover; history-aware status title/description | `SyncStatusDropdown`, `EditorStatus` |
| `packages/storage/src/board-history.ts` | 873 | Native IndexedDB store: atomic save, outbox, receipts, lineage binding, local and cloud restore, prune | `BoardHistoryStore`, `boardHistoryStore`, `setBoardHistoryIdentity`, types `LocalBoardVersion`, `HistoryOutboxEntry`, `HistoryReceipt`, `CommittedBoardContent` |
| `functions/src/board-history.ts` | 1174 | Callables `boardHistory` (list/manifest/current-scene/pages/chunks/notes/receipt/restore-status), `updateBoardContent` (rename), `restoreBoardVersion`, `importBoardVersion`; restore worker | the four callables, `restoreVersion`, `authorizeHistoryContext`, `authorizeHistoryAsset`, `RestoreWorkerOptions` |
| `functions/src/board-history-model.ts` | 144 | Write fence check, atomic version publication, branch eligibility, ancestry compaction | `HISTORY_RETENTION_MS`, `historyId`, `assertContentWritable`, `publishContentVersion`, `eligibleVersion`, `versionExpired`, `ancestorBranchPrefixes` |
| `functions/src/board-history-contract.ts` | 66 | Shared request/response types (client imports them) | `BoardHistoryEntry`, `BoardHistoryHead`, `BoardHistoryRequest`, `BoardHistoryManifest`, `BoardRestoreRequest`, `BoardRestoreResult` |
| `functions/src/board-history-assets.ts` | 120 | Image resource reservations, ready/deleting states, revision asset references | `reserveBoardAssetUpload`, `completeBoardAssetUpload`, `indexSceneAssets`, `validateSceneAssetResources`, `assetResourceId` |
| `functions/src/board-history-notes.ts` | 79 | Immutable paged speaker-note snapshots | `loadNoteSnapshot`, `writeNoteSnapshot`, `NoteSnapshot` |
| `functions/src/board-history-cleanup.ts` | 379 | Scheduled expiry, metadata TTL, resource mark-and-sweep, restore/migration recovery | `cleanupExpiredBoardHistory`, `recoverBoardRestores`, `cleanupHistoryPage`, `sweepBoardHistoryResources` |

Tests that encode intent: `tests/board-history-local.test.mjs` (native IndexedDB), `tests/board-history-backend.test.mjs` (emulator backend), `tests/board-history-model.test.ts` (grouping), and the Puppeteer suites `tests/board-history-{ui,cloud-ui,outbox-ui,chaos-ui,divergence-ui,image-ui,legacy-ui,rollout-ui,sync-status-ui,timeline-ui}.test.mjs`, plus `tests/board-history-rules.test.mjs`.

## 3. Data model

### 3.1 Local (IndexedDB) history

Database `agentic-whiteboard-history-v1`, version 1, four object stores, each keyed by `key` (a JSON array starting with the identity) and indexed by `identity` (`packages/storage/src/board-history.ts:133-155`). Identity is the signed-in uid or `local-user` (`packages/storage/src/board-history.ts:871-873`). One readwrite transaction always spans all four stores (`packages/storage/src/board-history.ts:157-174`).

| Store | Record | Notes |
|---|---|---|
| `current` | `Current`: committed `BoardDocument`, notes, `headVersionId`, `branchId`, `generation`, `fence`, `sequence`, `contentDigest`, `restoring` (`:69-82`) | The editor-visible board. Pinned: never pruned. |
| `versions` | `StoredVersion` = `LocalBoardVersion` + document metadata (without scene) + `pageIds` + `importPublication` (`:25-43`, `:83-89`) | One per changed save. `uploadStatus` `pending`/`published`; `active`; `expiresAt` = capture + 30 days, replaced by the server expiry on acknowledgement (`:519-520`). |
| `payloads` | `{ key, identity, text }` (`:91`) | Content-addressed by SHA-256. |
| `outbox` | `HistoryOutboxEntry` (`:44-66`) | Same key as its version. Carries `captureMutationId` (stable), `headMutationId` (per attempt), `generation`, `expectedFence`, `publicationIntent` (`head` or `history-only`), `changedFields`, `fieldBases` (name/note CAS bases), `retryState` (`pending`/`blocked`), `receipt`, `headAcknowledged`, `importPublication`. |

Packing (`packages/storage/src/board-history.ts:186-219`): the scene is split into records (`header`, one per `element`, one per `file`, one per note). Each record is stringified with sorted keys and cut into 64K-character blocks (surrogate-safe); each block is stored under its SHA-256. Records are grouped 128 per "page", and the version stores only page IDs. This is a complete snapshot by reference with block-level dedup, not a diff chain. File records include whatever the descriptor holds, so local history stores image `dataURL` bytes when present (deduped by digest). `get()` re-verifies every block digest and the whole-content digest before returning (`:497-500`).

### 3.2 Cloud (Firestore, RTDB, Storage)

```mermaid
flowchart TB
  Head["boardScenes/{boardId}<br/>headRevisionId, generation, historyProtocolVersion,<br/>currentVersionId, currentBranchId, branchSequence, contentSequence,<br/>branchCeilings, historyEpoch, historyAcceptedAt,<br/>boardName, nameRevision, notesRevisionId,<br/>restoreOperationId, restoreFence, historyCleanupLease*"]
  Head --> V["versions/{versionId}<br/>sceneRevisionId, sceneGeneration, notesRevisionId, boardName,<br/>branchId, branchSequence, contentSequence, parentVersionId,<br/>actorUid, reason, origin, serverCreatedAt, expiresAt (+30d),<br/>restoreOf?, replacedHeadVersionId?, capturedAt?, sourceBaseVersionId?"]
  Head --> B["branches/{branchId}<br/>kind canonical|local-import, generation,<br/>parentBranchId, forkSequence, forkVersionId,<br/>ancestorCeilings, admittedHistoryEpoch?, lastSequence?"]
  V --> R["revisions/{revisionId} + pages/{000000..}<br/>chunk references, candidateDigest, assetResourceIds"]
  R --> C["chunks/{chunkId}<br/>payload, digest, generation, uploadId, slot"]
  R --> CR["chunkReferences/{chunkId}/revisions/{revisionId}"]
  V --> N["noteRevisions/{id}/pages/{n} -> noteChunks/note_{sha}<br/>noteChunkReferences/..."]
  R --> AR["assetReferences/{assetId}/revisions/{revisionId}<br/>assetResources/{sha(path)}: state uploading|ready|deleting, objectGeneration"]
  AR --> S["Cloud Storage<br/>users/{owner}/boards/{id}/assets/* or boards/{id}/assets/*"]
  Head --> X["readContexts/{uuid} (5 min) · uploads/{commitId}+pages (23 h, purpose history-only)<br/>importReceipts/{captureMutationId} · contentReceipts/{mutationId}<br/>restoreOperations/{operationId} · cleanupJournals · deletionJournals"]
  Head -.-> RT["RTDB boards/{boardId}: generation, restoreFence, restoreOperationId,<br/>generations/{g}/elements · presence/{boardId}/generations/{g}"]
```

Version ID conventions (all produced by `publishContentVersion`, `functions/src/board-history-model.ts:22-84`, except imports):

| Origin | Version ID | Reason | Created at |
|---|---|---|---|
| Scene save or collaboration checkpoint | the scene `revisionId` | `scene-save` / `collaboration-checkpoint` | `functions/src/board-scenes.ts:769-781` |
| Rename | `name_{mutationId}` | `rename` | `functions/src/board-history.ts:376-390` |
| Speaker note write | `note_{mutationId}` | `speaker-note` | `functions/src/slide-notes.ts:102-111` |
| Protocol migration baseline | `baseline_{uuid}` | `history-baseline` | `functions/src/board-scenes.ts:2129-2141` |
| Restore | `restore_{operationId}` | `restore` | `functions/src/board-history.ts:638-660` |
| Offline / history-only import | `local_{captureMutationId}` | `local-save`, `origin: offline-import` | `functions/src/board-history.ts:1134-1150` |

Branch IDs: `initial_{generation}` for the first canonical branch (`functions/src/board-history-model.ts:34`, `:55-64`), `restore_{operationId}` per restore (`functions/src/board-history.ts:638`, `:661-669`), and `import_{sha256(uid:localBranchId)[0:40]}` per device branch (`functions/src/board-history.ts:821`).

Speaker notes are never stored in scene chunks. A note snapshot is a `noteRevisions/{notes_uuid}` root with up to 100 pages of at most 200 KiB, each pointing to a deduplicated `noteChunks/note_{sha}` (`functions/src/board-history-notes.ts:50-79`). Total notes per snapshot are capped at 4 MiB (`:51`). A missing `notesRevisionId` falls back to the mutable `slideNotes/{boardId}/notes` collection (`:13-26`).

### 3.3 Checkpoints vs diffs

There are no diffs. Both tiers store complete snapshots by reference:

- Local: content-addressed blocks/pages (section 3.1).
- Cloud: a revision manifest lists every chunk; unchanged chunks within a generation are reused (`apps/whiteboard/src/features/workspace/history-sync.ts:143-148`, server reuse check `functions/src/board-history.ts:925-929`). Restore copies all target chunks into the new generation under new IDs `restore_{op}_{slot}` (`functions/src/board-history.ts:562-580`), because chunks are generation-bound.
- "Checkpoint" in this codebase means a server `checkpointScene` publication (collaboration-checkpoint reason), including the drain of accepted RTDB deltas at the start of a restore (`functions/src/board-history.ts:523-555`).

### 3.4 Retention and cleanup

| Item | Retention | Enforced by |
|---|---|---|
| Cloud version | 30 days from server acceptance (`HISTORY_RETENTION_MS`, `functions/src/board-history-model.ts:5`, `:51`) | Read-time `versionExpired` (`:118-120`); hourly deletion `cleanupHistoryPage` (`functions/src/board-history-cleanup.ts:11-50`). The current version is always kept (`functions/src/board-history.ts:158`, cleanup `:31`). |
| Local version | 30 days from capture, or the server expiry once acknowledged (`packages/storage/src/board-history.ts:4`, `:519-520`) | `list`/`get` filter (`:459-460`, `:472`); `prune()` turns expired non-head versions into payload-less stubs and deletes their outbox entries (`:834-863`). |
| Read context | 5 min (`functions/src/board-history.ts:230`) | Metadata TTL loop, 100 rows per collection per hour (`functions/src/board-history-cleanup.ts:56-76`). |
| Upload candidate | 23 h (`apps/whiteboard/src/features/workspace/history-sync.ts:182`) | Sweep checks candidate expiry before reclaiming chunks/revisions (`functions/src/board-history-cleanup.ts:213-220`, `:244-245`). |
| Receipts, restore operations | 30 days (`functions/src/board-history.ts:401`, `:717`, `:1080`) | Metadata TTL loop. |
| Revisions, chunks, note revisions, note chunks, assets | Until unreferenced plus a 24 h grace | `sweepBoardHistoryResources` (`functions/src/board-history-cleanup.ts:141-379`), 10 boards per hourly run (`:80`). |
| Old RTDB generations | Until the room is unlocked at the head generation | Sweep, two generations per run (`functions/src/board-history-cleanup.ts:341-360`). |

### 3.5 What a version includes

Elements (with tombstones), persisted appState header, file descriptors (images by `storagePath` locator, hydrated to `dataURL` through the asset gateway on preview: `apps/whiteboard/src/features/history/history-service.ts:120-131`), board name, and the speaker-note snapshot. Sharing policy, project and ownership are not versioned; restore keeps current grants and only rewrites the name in owner metadata and `boardShares` (`functions/src/board-history.ts:670-675`).

## 4. When snapshots are created, and by whom

```mermaid
flowchart LR
  E1["Canvas onChange<br/>450 ms idle"] --> S["boardHistoryStore.save<br/>(one atomic IDB txn)"]
  E2["Note edit<br/>600 ms debounce"] --> S
  E3["Rename commit<br/>(Enter/blur)"] --> S
  E4["Guest editor first save<br/>seed baseline"] --> S
  S --> O["outbox entry (head intent)<br/>older head entries demoted to history-only"]
  O --> W["syncBoardHistory worker"]
  W --> H["sceneService.commit / updateBoardContent / slideNotes<br/>server publishContentVersion"]
  W --> I["importBoardVersion<br/>history-only offline-import"]
  R["restoreBoardVersion"] --> P["server publishContentVersion reason restore"]
  M["initializeBoardHistory"] --> Q["server baseline version"]
```

| Trigger | Debounce / threshold | Creates | File:line |
|---|---|---|---|
| Canvas edit | 450 ms after the last change (`saveTimer`) | Local version via `WorkspaceStore.saveBoard` → `boardHistoryStore.save` | `apps/whiteboard/src/routes/board-editor.tsx:2819-2846`, `:2558-2600`; `packages/storage/src/index.ts:417-428` |
| Canvas edit by a guest/shared editor (no owned document) | Same 450 ms; seeds a local baseline from the cloud head on first save | Local version, then `board-history-local-save` event | `apps/whiteboard/src/routes/board-editor.tsx:2606-2661` |
| Speaker note | 600 ms retry/debounce | `boardHistoryStore.saveNotes` | `apps/whiteboard/src/features/slides/slide-notes.tsx:71-90`, `:205`; `apps/whiteboard/src/features/slides/notes-store.ts:118` |
| Rename | On commit | Local version with `changedFields.name`; if online also an immediate `updateBoardContent` | `apps/whiteboard/src/routes/board-editor.tsx:919-974` |
| Accept remote note (conflict) | Explicit | Local version with `reason: notes` | `packages/storage/src/board-history.ts:265-315` |
| Local restore (never-cloud board) | Explicit | Local version `reason: restore`, generation +1, with head outbox entry | `packages/storage/src/board-history.ts:743-755` |
| Cloud restore applied on this device | On generation advance | Local version `reason: restore`, `published` (no outbox) | `packages/storage/src/board-history.ts:757-767` |
| Unchanged content | n/a | Nothing: same content digest returns the existing head | `packages/storage/src/board-history.ts:408-411` |
| Remote LWW convergence on protocol-1 boards | n/a | Nothing (not re-persisted) | `apps/whiteboard/src/routes/board-editor.tsx:655-658`, `:2847-2851` |

Who creates cloud versions:

- Client never writes version documents. It stages chunks and pages directly into `boardScenes/{id}/chunks` and `uploads/{commitId}` (`apps/whiteboard/src/features/workspace/history-sync.ts:176-208`).
- Functions publish every cloud version in the same transaction that changes the head (`functions/src/board-history-model.ts:22-84`) or, for imports, in the import transaction without moving the head (`functions/src/board-history.ts:1044-1172`).
- The outbox worker wakes on `board-history-local-save`, `board-history-fence-refreshed` and `online` (`apps/whiteboard/src/features/workspace/workspace-api.ts:466-482`), on workspace sync for owned boards (`:253-271`), and on board open when any outbox entry exists (`:589-591`). Shared-board retries back off 15 s to a 30 s cap with jitter (`:416-428`). Workspace sync spaces board writes by 1 s (`MIN_WRITE_INTERVAL_MS`, `:83`).
- History volume equals the number of local saves, not the number of server commits: every queued non-latest entry is uploaded as a history-only import (`apps/whiteboard/src/features/workspace/history-sync.ts:367-384`).

## 5. User-visible features

| Feature | Behavior | File:line |
|---|---|---|
| History button | Right-sidebar footer button; hidden for read-only and presentation; disabled during restore or until a protocol-1 head is confirmed ("requires a server update") | `apps/whiteboard/src/routes/board-editor.tsx:3716-3727`; source selection `:1104-1135` |
| History dialog | Radix dialog, cannot be dismissed while restoring; copy says versions are kept 30 days and restore keeps sharing | `apps/whiteboard/src/features/history/history-dialog.tsx:190-199` |
| Timeline | Day groups in a multi-open accordion with counts; rows show local time, "Current", "Saved on device" or "Saved to cloud"; "Load more versions" pagination (50 per page server-side) | `apps/whiteboard/src/features/history/history-dialog.tsx:200-221`; `history-model.ts:31-53`; `functions/src/board-history.ts:140-172` |
| Pending device entries | When online, only local `pending` versions are prepended as `local:{id}` with `restorable: false`; offline shows all local versions and skips the server | `apps/whiteboard/src/features/history/history-service.ts:185-195` |
| Auto-select newest | Opening the dialog previews the newest entry by capture time | `apps/whiteboard/src/features/history/history-dialog.tsx:121-130` |
| Preview | Separate view-only Excalidraw instance with zen mode, no export/load/clear, plus per-slide speaker notes; cached per entry id; stale loads aborted via epochs and `AbortController` | `apps/whiteboard/src/features/history/history-dialog.tsx:22-55`, `:76-108` |
| Integrity checks | Manifest bounds (≤6 pages, ≤512 chunks, ≤100 note pages), unique chunk IDs, manifest digest, per-chunk SHA-256 | `apps/whiteboard/src/features/history/history-service.ts:67-118` |
| Restore button and reasons | Disabled with an explanation: in progress, no selection, read-only/locked, current version, device-only | `apps/whiteboard/src/features/history/history-dialog.tsx:138-143`, `:224-227` |
| Data-loss confirmation | Shown when `isDirty()`: pending scene, editing name, unsynced document, dirty note drafts or any outbox entry | `apps/whiteboard/src/features/history/history-dialog.tsx:179-187`, `:233-245`; `apps/whiteboard/src/routes/board-editor.tsx:3244-3252` |
| Restoration progress | Blocking modal in every connected tab while `restorationBlocked`; shows retry on hydration error | `apps/whiteboard/src/features/history/restoration-progress.tsx:4-17`; `apps/whiteboard/src/routes/board-editor.tsx:3282-3286` |
| Editing gate | Canvas switches to view mode, keyboard handling off; `restoreGateRef` aborts saves/imports; `assertHistoryMutationAllowed` fences async producers via epoch | `apps/whiteboard/src/routes/board-editor.tsx:304-321`, `:3642-3645`, `:2821`, `:2836`; `apps/whiteboard/src/features/history/history-editing-gate.ts:7-19` |
| Collaborator lock | Firestore head snapshot with `restoreOperationId` blocks every tab; generation or fence advance triggers hydration | `apps/whiteboard/src/routes/board-editor.tsx:1301-1412`; RTDB rules reject writes while `restoreOperationId` exists (`database.rules.json:25`, `:50-51`) |
| Restore hydration | Loads the new head, applies it locally (discarding old-generation pending work), resets undo, notes drafts and canvas, waits up to 15 s for the new canvas | `apps/whiteboard/src/routes/board-editor.tsx:1137-1299` |
| Failed restore recovery | Same-generation abort keeps drafts, refreshes the outbox fence (`board-history-fence-refreshed`) and unblocks | `apps/whiteboard/src/routes/board-editor.tsx:1166-1178`, `:1380-1390`, `:3255-3278`; `apps/whiteboard/src/features/workspace/history-sync.ts:26-54` |
| Lost restore reply | Operation identity kept in `sessionStorage`; `restore-status` resolves it without issuing a second restore | `apps/whiteboard/src/features/history/history-service.ts:159-180`, `:206-224` |
| Sync-status indicator | Info popover: "Board synced; history pending/upload failed/status unavailable/checking", pending and blocked counts, `data-history-pending` and `data-history-failed` attributes; polls every 2 s while open | `apps/whiteboard/src/components/sync-status-dropdown.tsx:190-220`, `:266-268`, `:344-354`; `apps/whiteboard/src/components/use-history-sync-status.ts:30-93` |
| Divergence handling | Offline edits are merged into the head by LWW; if the merged cloud tuple differs from the exact local tuple, the local tuple is uploaded as a labeled `offline-import` branch; same-field rename/note conflicts stop and ask the user | `apps/whiteboard/src/features/workspace/history-sync.ts:224-261`, `:385-406`; `packages/storage/src/board-history.ts:265-332` |
| Conflict state | Generation mismatch marks the board `Conflict` with keep-local, save-as-new-board and download options | `apps/whiteboard/src/features/workspace/workspace-api.ts:283-289`; `apps/whiteboard/src/components/sync-status-dropdown.tsx:301-335` |
| Local-only boards | `localHistorySource` lists/previews/restores from IndexedDB; restore retains the target's ancestors | `apps/whiteboard/src/features/history/history-service.ts:228-246`; `packages/storage/src/board-history.ts:743-755`, `:791-802` |
| Legacy mode (protocol 0) | Cloud history disabled; the worker publishes head fields through old APIs and keeps captures without receipts | `apps/whiteboard/src/features/workspace/history-sync.ts:292-336`; `functions/src/board-history.ts:203` |

## 6. Key flows

### 6.1 Edit → local history → outbox → cloud

```mermaid
sequenceDiagram
  autonumber
  participant Ed as Board editor
  participant St as boardHistoryStore (IndexedDB)
  participant W as syncBoardHistory
  participant FS as Firestore (client SDK)
  participant Fn as Functions
  Ed->>Ed: onChange, 450 ms idle (board-editor.tsx:2834)
  Ed->>St: save(document) (index.ts:424)
  St->>St: pack + SHA-256 outside txn, then one txn writes payloads, version, outbox(head), current; demote older head entries to history-only (board-history.ts:404-440)
  Ed-->>W: board-history-local-save or workspace sync
  W->>St: listOutbox (pending), prune (history-sync.ts:271-274)
  W->>FS: getDocFromServer boardScenes/{id} (head, generation, fence)
  W->>St: repairLegacyCloudLineage (history-sync.ts:347)
  loop each non-latest pending entry (parent-first)
    W->>Fn: boardHistory receipt (captureMutationId)
    alt already accepted
      W->>St: acknowledge(receipt)
    else not accepted
      W->>Fn: boardHistory manifest + pages + chunks (parent snapshot)
      W->>FS: create uploads/{commitId}, chunks, pages
      W->>Fn: importBoardVersion
      Fn-->>W: receipt (localSnapshotVersionId, expiresAt)
      W->>St: acknowledge
    end
  end
  W->>Fn: updateBoardContent / slideNotes (field intents with CAS bases)
  W->>Fn: sceneService.commit latest (expectedGeneration, expectedFence)
  Fn->>Fn: publishContentVersion in commit txn
  W->>Fn: readHistorySnapshot current
  alt local tuple equals cloud tuple
    W->>Fn: importBoardVersion with canonicalVersionId (alias, no new version)
  else differs
    W->>Fn: importBoardVersion (offline-import branch)
  end
  W->>St: acknowledgeHead, reconcileDocument, reconcileCloudNotes (history-sync.ts:407-426)
```

### 6.2 Open history and preview a version

```mermaid
sequenceDiagram
  autonumber
  participant U as User
  participant D as HistoryDialog
  participant S as cloudHistorySource
  participant Fn as boardHistory callable
  participant A as boardAsset callable
  U->>D: click History (board-editor.tsx:3722)
  D->>S: list()
  S->>S: local pending entries from IndexedDB (history-service.ts:187-189)
  S->>Fn: list (editor auth; eligible branch streams)
  Fn-->>S: up to 50 entries + opaque cursor
  D->>D: groupHistory, auto-select newest (history-dialog.tsx:121-130)
  D->>S: preview(id, signal)
  S->>Fn: manifest(versionId)
  Fn->>Fn: eligibility + create readContexts/{uuid} (5 min) in txn (board-history.ts:231-253)
  Fn-->>S: manifest + references + first 3 chunks
  S->>Fn: pages (if needed), notes pages, chunks in batches of 6
  S->>S: verify digests, assembleScene
  S->>A: read image by storagePath + contextId, 4 at a time
  S-->>D: HistorySnapshot (scene, notes)
  D->>D: render isolated read-only Excalidraw + notes
```

### 6.3 Restore a version (initiator and collaborators)

```mermaid
sequenceDiagram
  autonumber
  participant I as Initiating tab
  participant C as Collaborator tab
  participant Fn as restoreBoardVersion worker
  participant FS as Firestore head
  participant RT as RTDB room
  I->>I: isDirty? confirm discard (history-dialog.tsx:179-187)
  I->>I: setRestorationGate(true), save pending restore in sessionStorage
  I->>Fn: restoreBoardVersion(op, version, expectedGeneration, expectedFence)
  Fn->>FS: txn: create restoreOperations/{op} preparing, set head.restoreOperationId, fence+1 (board-history.ts:430-485)
  FS-->>C: onSnapshot restoreOperationId set, gate on, progress modal (board-editor.tsx:1360)
  Fn->>RT: transaction: restoreOperationId, restoreFence (writes now rejected by rules)
  Fn->>Fn: drain accepted RTDB deltas into checkpointScene (board-history.ts:523-555)
  Fn->>FS: copy target chunks to generation G+1, pages, revision, asset refs (bulkWriter)
  Fn->>FS: txn: recheck fence/lease/eligibility, publishContentVersion reason restore, new branch, historyEpoch+1, op published (board-history.ts:605-686)
  Fn->>RT: transaction: generation G+1, drop old generation, clear lock (board-history.ts:691-706)
  Fn->>FS: txn: clear head.restoreOperationId, op completed (board-history.ts:708-720)
  Fn-->>I: result
  I->>I: restoreHydrate: readHistorySnapshot, applyCloudRestore deletes pending versions and outbox, reload canvas
  FS-->>C: onSnapshot generation advanced
  C->>C: restoreHydrate: same discard of its unsynced work, reload, unblock
```

If the worker fails before publication it records `failed-unlock-pending`, releases the RTDB lock and then the head lock (`functions/src/board-history.ts:722-742`, `:748-788`); generation is unchanged but the fence advanced, so every tab refreshes its outbox fence and keeps its drafts. If the process dies, `recoverBoardRestores` takes over expired leases every minute (`functions/src/board-history-cleanup.ts:89-138`).

### 6.4 Offline, then reconnect

```mermaid
sequenceDiagram
  autonumber
  participant Ed as Editor (offline)
  participant St as IndexedDB history
  participant W as Worker
  participant Fn as Functions
  Ed->>St: save L1, L2, L3 (each a version + outbox; only L3 keeps head intent)
  Note over W: run() returns null while offline (history-sync.ts:265)
  Ed-->>W: window online (workspace-api.ts:477-482)
  W->>Fn: head from server
  alt head.generation differs from entries
    W-->>Ed: SceneGenerationError, board marked Conflict, or restore hydration discards old work
  else fence differs (failed restore while offline)
    W->>Fn: receipt lookups, reauthorizeOutbox with new fence (history-sync.ts:26-54)
  end
  W->>Fn: import L1 (branch seq 1), import L2 (seq 2, reuses L1 chunks)
  W->>Fn: commit L3 as head (LWW merge with collaborators)
  W->>Fn: alias or import L3's exact tuple
  W->>St: acknowledge all, reconcile
```

Captures whose ancestry is expired or unverifiable are marked `blocked` rather than failing the head sync (`apps/whiteboard/src/features/workspace/history-sync.ts:82-92`, `:378-383`).

### 6.5 Divergence between local and cloud

```mermaid
sequenceDiagram
  autonumber
  participant W as Worker
  participant Fn as Functions
  participant St as IndexedDB
  W->>Fn: updateBoardContent(name, nameRevision base)
  alt base changed and value differs
    Fn-->>W: aborted "Board name changed"
    W-->>St: entry stays pending, error surfaced
  end
  W->>Fn: slideNotes write(revision base) per changed slide
  alt conflict true
    Fn-->>W: conflict
    W-->>St: throw; user picks use-remote (acceptRemoteNote) or keep-local (rebaseNoteIntent)
  end
  W->>Fn: commit scene (element LWW merge)
  W->>Fn: read current head tuple
  alt sameTuple(local, cloud)
    W->>Fn: import with canonicalVersionId (receipt points to canonical version)
  else
    W->>Fn: import exact local tuple as offline-import branch
  end
```

### 6.6 Cleanup job

```mermaid
sequenceDiagram
  autonumber
  participant Sch as Scheduler (hourly)
  participant CL as cleanupExpiredBoardHistory
  participant FS as Firestore
  participant GCS as Cloud Storage
  participant RT as RTDB
  Sch->>CL: run (timeout 120 s)
  CL->>FS: collectionGroup versions expiresAt <= now, 100 rows from journal cursor
  loop each row
    CL->>FS: txn: skip current, locked, or context-pinned; else delete version doc
  end
  CL->>FS: delete up to 100 expired readContexts, receipts, restoreOperations (completed/failed), legacyArchive each
  loop next 10 boards by name
    CL->>FS: acquire historyCleanupLease (120 s)
    CL->>FS: finish deletionJournals; reclaim unreferenced revisions (24 h grace), chunks (if chunkReferencesReady), noteRevisions, noteChunks
    CL->>FS: mark asset deleting under lease
    CL->>GCS: delete with ifGenerationMatch
    CL->>RT: remove two closed generations and their presence
    CL->>FS: save per-board cursors, release lease
  end
  Note over Sch: recoverBoardRestores runs every minute: migration leases and expired restore leases
```

## 7. Invariants and the contract

### 7.1 Invariants enforced in code

1. **One atomic local commit.** Content, immutable version and outbox entry are written in one IndexedDB transaction with a compare-and-retry against the previous head, revision, fence and restoring flag (`packages/storage/src/board-history.ts:404-441`).
2. **Exactly one head intent.** A new save demotes every earlier `head` entry of the board to `history-only` (`packages/storage/src/board-history.ts:414-416`). Only the newest capture can move the cloud head.
3. **Generation and fence on every write.** `assertContentWritable` rejects during cleanup leases, during restore, on generation mismatch and on fence mismatch (`functions/src/board-history-model.ts:11-19`). Locally, `save` rejects a fence mismatch and saves while `restoring` (`packages/storage/src/board-history.ts:355-362`). RTDB element writes must carry the room's current `restoreFence` (`database.rules.json:51`).
4. **Stable identities.** `captureMutationId` never changes per capture; `headMutationId` and the staging `commitId` rotate only through `reauthorizeOutbox` after the previous attempt is resolved (`packages/storage/src/board-history.ts:632-646`). Receipts are bound to actor and content fingerprint (`functions/src/board-history.ts:846-856`, `:1014-1018`).
5. **Eligibility by ancestry, not time.** A version is visible/restorable only if its branch prefix is within `branchCeilings` or it sits on an admitted `local-import` branch for the current generation and `historyEpoch` (`functions/src/board-history-model.ts:87-117`). Restore resets `branchCeilings` to the target's ancestors plus the new branch and bumps `historyEpoch` (`functions/src/board-history.ts:637-657`).
6. **Fixed read contexts.** A manifest call pins one immutable manifest for 5 minutes to one actor; page, chunk, note and asset reads must name that context and stay within it (`functions/src/board-history.ts:41-75`, `:298-344`). Contexts die on restore or epoch change (`:48-53`).
7. **Notes stay private.** Notes are only in `noteRevisions`/`noteChunks`. Current notes follow the presentation-note policy; historical notes require editor access (`functions/src/board-history.ts:254-261`, `:299-307`).
8. **Restore publication is the point of no return.** Before it, failure releases both locks and keeps drafts; after it, recovery only completes the unlock (`functions/src/board-history.ts:687-747`). A restore lease is 120 s, renewed every 30 s, bounded by a 30-minute operation deadline (`:478-479`, `:496-506`, `:616`).
9. **Cleanup never races a publication.** Publication transactions re-read chunk `deletionFence` and asset resource state (`functions/src/board-history.ts:622-636`, `:1100-1114`); cleanup holds a per-board lease that also blocks writes via `assertContentWritable`.
10. **Local reads are verified.** Every local block, page and whole tuple digest is checked on `get` (`packages/storage/src/board-history.ts:497-500`).

### 7.2 `board-history-contract.ts`

| Type | Meaning | Used by |
|---|---|---|
| `BoardHistoryEntry` (`:1-17`) | One listed version: IDs, name, scene revision/generation, notes revision, branch/sequence, actor, `origin` (`cloud` or `offline-import`), reason, server time, expiry, optional local capture time, `current` | Client `toHistoryEntry` (`apps/whiteboard/src/features/history/history-service.ts:9-12`) |
| `BoardHistoryHead` (`:18-28`) | Shape of the history fields on the head | Not imported anywhere |
| `BoardHistoryRequest` (`:29-39`) | `boardHistory` request; operations list/manifest/pages/chunks/notes/restore-status/receipt | Not imported anywhere |
| `BoardHistoryManifest` (`:40-51`) | Fixed read context: `contextId`, version and revision IDs, generation, name, page/chunk/note-page counts, `candidateDigest`, expiry | Client `readHistorySnapshot` (extended ad hoc, `history-service.ts:63`) |
| `BoardRestoreRequest` (`:52-58`) | `operationId` (client UUID), `versionId`, `expectedGeneration`, `expectedFence` | Client restore and its `sessionStorage` record |
| `BoardRestoreResult` (`:59-66`) | `completed` result with new generation, fence, version and revision | Client restore |

The contract is one-directional: the client imports it, but `functions/src/board-history.ts` does not, so the server's response shapes are not type-checked against it. The server already returns fields outside the contract (`current-scene`, `metadataOnly`, `historyProtocolVersion`, `restoreFence`, `currentVersionId`, `nameRevision`, `references`, `chunks`: `functions/src/board-history.ts:203-296`).

## 8. Cross-area touchpoints

| Area | Touchpoint |
|---|---|
| Scene persistence (`functions/src/board-scenes.ts`, `apps/whiteboard/src/features/scenes/scene-service.ts`) | Scene commits call `publishContentVersion` (`board-scenes.ts:769`); `loadSceneManifest`/`loadSceneRevision`/`checkpointScene`/`validateAssets`/`initializeBoardHistory` are used by history; the worker uses `sceneService.ensure/load/commit/loadUnshared` and `SceneGenerationError`; `scene-service.ts:914-1070` checks the editing gate. |
| Scene codec (`functions/src/scene-codec.ts`) | Shared by client and server: `packScene`, `assembleScene`, `manifestDigest`, `paginateReferences`, `canonicalStringify`, `chunkDocumentBytes`. |
| Collaboration (RTDB) | Room fields `generation`, `restoreFence`, `restoreOperationId`, `generations/{g}/elements`, `presence/{id}/generations/{g}`; the hook receives `generation`/`expectedFence`/`restorationBlocked` (`apps/whiteboard/src/routes/board-editor.tsx:660-687`). |
| Speaker notes (`functions/src/slide-notes.ts`, `features/slides/notes-store.ts`, `slide-notes.tsx`) | Note writes publish versions; local note saves go through `saveNotes`, conflicts through `acceptRemoteNote`/`rebaseNoteIntent`, and all honor the gate. |
| Assets (`features/assets/scene-assets.ts`, `functions/src/board-assets.ts`) | `storeSceneAssets` takes `expectedGeneration/expectedFence`; asset reads with `contextId` go through `authorizeHistoryAsset` (`board-assets.ts:136`); uploads reserve via `reserveBoardAssetUpload` (`:161`). |
| Sharing (`features/sharing/sharing-service.ts`, `shared-scene-drafts.ts`) | `readCurrentHistoryContext` (`sharing-service.ts:61`); `updateSharedScene` commits directly (`:245-252`); `discardRestoredSharedSceneDraft` on restore (`board-editor.tsx:1231`). |
| Workspace sync and storage (`workspace-api.ts`, `packages/storage/src/index.ts`) | `WorkspaceStore` reads/writes through `boardHistoryStore` (`index.ts:399-428`, `:586-675`); `setBoardHistoryIdentity` on sign-in (`index.ts:119`); `claimLocalBoards` on claim (`index.ts:330`). |
| Rules and indexes | `firestore.rules`, `database.rules.json`, `storage.rules`; collection-group and composite indexes for versions, readContexts, restoreOperations, branches in `firestore.indexes.json`. |
| Functions entry | `functions/src/index.ts:30-31` exports the four callables and two schedulers. |
| MCP bridge | Canvas mutations reach the editor API; during restore the canvas is in view mode and imports are refused (`board-editor.tsx:3070-3086`, `:3642`). |

## 9. Observed risks

Severity is a judgment: **High** = plausible data loss, stuck state or unbounded cost; **Med** = degraded behavior or notable cost; **Low** = cosmetic or doc drift. "Verify" marks items that depend on code outside this area.

### 9.1 Bugs, races and stuck states

| # | Sev | Where | Why |
|---|---|---|---|
| 1 | High | `apps/whiteboard/src/features/history/history-service.ts:209-211` | After an ambiguous restore reply (timeout or network drop) the request stays in `sessionStorage`; any later restore of a different version throws "A previous restoration is still being verified" without re-querying status, so the tab cannot restore anything else until it is closed. |
| 2 | High | `functions/src/board-history.ts:104-113`; `functions/src/board-history-cleanup.ts` (no branch cleanup) | Listing throws `resource-exhausted` once more than 512 branches are admitted. Each non-alias import chain creates a new `local-import` branch (`history-sync.ts:124-126`), branch docs are never deleted, and they keep counting until the next restore bumps `historyEpoch`, so busy collaborative boards can lose history browsing entirely. |
| 3 | High | `functions/src/board-history-cleanup.ts:83-84`, `:54` | Boards are swept without a per-board try/catch and the cursor is saved only after all 10 succeed; one board whose sweep throws (lease expiry, non-412 storage error) blocks resource cleanup for every board, every hour. |
| 4 | Med | `functions/src/board-history.ts:790`; `functions/src/board-history-cleanup.ts:91`, `:120-128` | Both the restore callable and the recovery scheduler time out at 120 s, and recovery restarts staging from scratch; a board too large to restore in 120 s stays locked for all editors until the 30-minute deadline fails it (`board-history.ts:479`, `:616`). |
| 5 | Med | `apps/whiteboard/src/features/workspace/workspace-api.ts:456-463`; `history-sync.ts:275`, `:352` | On shared boards, outbox entries from an old generation raise `SceneGenerationError` and are rescheduled every ≤30 s forever while the app is open (each attempt calls `sceneService.ensure` and reads the head), until the board is opened and hydration discards them. |
| 6 | Med | `apps/whiteboard/src/routes/board-editor.tsx:3250`; `packages/storage/src/board-history.ts:659-665` | `blocked` captures are never retried or cleared until local expiry, so `isDirty` stays true and every restore shows the data-loss prompt; the popover shows "history upload failed" for up to 30 days. |
| 7 | Med | `packages/storage/src/board-history.ts:843-847`; `history-sync.ts:274` | `prune()` deletes the outbox entry of any expired non-head capture without resolving its receipt, and runs only inside a sync that already has pending work; this contradicts ADR §2/§7 (ambiguous uploads resolve receipts first; prune on startup/capture/reconnect). |
| 8 | Med | `apps/whiteboard/src/features/workspace/workspace-api.ts:558`, `:563-566` | When a board opens after someone else's restore, `applyCloudRestore` is called with the device's old local notes, so the new local restore version stores stale notes until deferred cloud notes reconcile (verify the reconcile always runs). |
| 9 | Med | `apps/whiteboard/src/routes/board-editor.tsx:2596`, `:2663`; `apps/whiteboard/src/features/sharing/sharing-service.ts:250` | Shared boards publish each save twice (direct `updateSharedScene` and the outbox worker); the direct path passes no `expectedFence`, so the server's fence check is skipped for it (`board-history-model.ts:17`). Verify `commitBoardScene` adds its own fence. |
| 10 | Low | `apps/whiteboard/src/routes/board-editor.tsx:1314`, `:1412` | The head `onSnapshot` handler reads `isReadOnly` from the closure, and `isReadOnly` is missing from the effect deps, so baseline seeding uses a stale read-only flag. |
| 11 | Low | `apps/whiteboard/src/components/sync-status-dropdown.tsx:193-195`; `use-history-sync-status.ts:46-47` | `pending` includes blocked entries, so the text says N versions "could not upload" and also counts them as "awaiting cloud history". |
| 12 | Low | `apps/whiteboard/src/features/history/history-service.ts:194`; `history-model.ts:31-49` | Local pending entries are prepended to the cloud page, and groups follow first appearance, so an older pending day can appear above today's cloud group. |

### 9.2 Data-loss paths (most are by design)

| # | Where | Why |
|---|---|---|
| 13 | `packages/storage/src/board-history.ts:803-810`; `apps/whiteboard/src/routes/board-editor.tsx:1224`; `workspace-api.ts:563-566` | A successful cloud restore deletes every pending local version and outbox entry on every device when it learns the new generation, including offline collaborators who were never asked. This is the agreed behavior (ADR 007 L48, L483), but it is the largest silent-loss path. |
| 14 | `packages/storage/src/board-history.ts:843-846` | Device-only captures older than 30 days are dropped at the next sync (see #7). |
| 15 | `apps/whiteboard/src/features/workspace/history-sync.ts:82-92` | Captures whose base expired are kept locally as `blocked` and never reach cloud history. |

### 9.3 Cost risks

| # | Where | Why |
|---|---|---|
| 16 | `functions/src/board-history.ts:229-253`; `functions/src/board-history-cleanup.ts:56-68` | Every `manifest`/`current-scene` call writes a `readContexts` doc (board loads, previews, each sync step), but the TTL loop deletes only 100 per hour across all boards, so the backlog grows without bound. |
| 17 | `apps/whiteboard/src/features/workspace/history-sync.ts:135-137`, `:247`, `:372`, `:396` | Each pending entry triggers one or two full current or parent snapshot downloads (all chunks plus notes) and a new read context; N offline captures cost about 2N full board reads. The plan log recorded 556 `boardHistory` calls in one divergence run (`docs/plans/board-history-implementation-log.md:286`). |
| 18 | `functions/src/board-history.ts:121-137`, `:159` | Every list page refills every admitted branch stream (up to 512 queries of up to 50 docs) from the cursor, so one page can read many thousands of documents. |
| 19 | `functions/src/board-history-cleanup.ts:80`, `:184` | The sweep covers 10 boards per hour and 20 docs per collection per visit; with thousands of boards a full pass takes weeks, so storage grows well past the 30-day estimate. |
| 20 | `functions/src/board-history.ts:492-494`, `:509-517`, `:691-704`; `:756-765` | The restore worker subscribes to and transactionally rewrites the whole RTDB `boards/{id}` node, which can be large for busy rooms. |
| 21 | `functions/src/board-history.ts:915-934` | Import reads up to 512 chunks sequentially, one `get` per chunk. |
| 22 | `apps/whiteboard/src/features/history/history-dialog.tsx:71`, `:100`, `:125-130` | Opening the dialog always downloads the newest version including every image, and the preview cache keeps hydrated `dataURL`s for every viewed version with no eviction. |
| 23 | `functions/src/board-history-cleanup.ts:89-91` | `recoverBoardRestores` runs every minute (about 43k invocations a month) even when idle. |
| 24 | `apps/whiteboard/src/features/workspace/history-sync.ts:292-336`; `workspace-api.ts:166-185` | On a protocol-0 backend, captures never get receipts, so synced boards re-enter workspace sync on each pass (metadata transaction, `ensure`, load), and the popover shows "history pending" indefinitely. |

### 9.4 Doc/code disagreements

| # | Doc | Code | Disagreement |
|---|---|---|---|
| 25 | `docs/decisions/007-board-version-history-and-restore.md:3` | whole area | Status says "No runtime changes implemented"; the appendix (L782+) and code show it is implemented. |
| 26 | ADR L299 (show actor, local/pending/cloud origin) | `history-service.ts:9-12`; `history-dialog.tsx:210-211` | `actorUid` is dropped, so `actorLabel` is never set; `offline-import` versions are labeled "Saved to cloud" like canonical ones. |
| 27 | ADR L455, L435 (journal retiring versions before removal; dry-run mode) | `board-history-cleanup.ts:40` | Expired version docs are deleted directly; reachability is derived later; no dry-run exists. |
| 28 | ADR L465 (`pruneExpiredLocalBoardHistory` on startup, capture and reconnect) | `history-sync.ts:274` | Only `prune()` inside a sync that has pending entries. |
| 29 | ADR L789 (operations list) | `functions/src/board-history.ts:203`, `:281`; `board-history-contract.ts:31` | The `current-scene` operation and `metadataOnly` flag exist but are in neither the ADR list nor the contract. |
| 30 | ADR L128-130 (`targetPinId`, `resultingVersionId`) | `functions/src/board-history.ts:468-481`, `:676-684` | The operation embeds the full `target` doc and a `result` object instead. |
| 31 | `docs/research/version-history-feasibility.md` | n/a | Already marked superseded (30 s checkpoints, manual versions); not a live disagreement. |
