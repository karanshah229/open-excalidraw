# Board version history, snapshots and restore

Scope: board version history, local and cloud checkpoints, preview, restore, retention and version notes. Rewritten after the core rework (Phase 3, 2026-11-22): the v1 history store as source of truth, the upload outbox, `history-sync.ts`, `history-service.ts`, the history editing gate, generations, branches, restore fences and every `boardHistory` callable are deleted. Design: [ADR 008 §2.2](../decisions/008-simple-board-core.md); backend details: [v2-backend.md](../rework/v2-backend.md). Updated for `95fbb76` (the dialog's state moved to `use-history-versions.ts`), `caa06c2` (the v1 history store was split into `history-*` modules) and `08fba71` (the purge of deleted boards was split and made opt-in). File and function names were checked against the tree; line numbers are omitted.

## 1. Purpose and summary

A version is an old scene object that the server decided to keep. Clients never write versions: every save moves `sceneHeads/{boardId}` to a new immutable object, and the `checkpointSceneHead` trigger decides whether the **previous** object becomes `sceneHeads/{boardId}/versions/{revision}` or is deleted. Versions are kept 30 days (named versions have no expiry); the daily `cleanupV2Scenes` deletes expired ones.

| Layer | Where | What it owns |
|---|---|---|
| Server | `functions/src/v2/checkpoint-trigger.ts`, `versions.ts`, `cleanup-board.ts`, `cleanup-scheduled.ts`, `notes.ts` | Keep-or-delete decision, version documents, version notes, retention |
| Client core | `features/board-core/history-client.ts` | `BoardHistory`: list, preview, restore, named checkpoint; cloud and local variants |
| Editor and UI | `features/editor/persistence/v2/history-source.ts`, `features/history/*` | Adapts `BoardHistory` to the dialog; version list, preview canvas and restore flow |

An analogy: the head is the current page of a notebook. Every five minutes of activity (or on a restore, import or named save) the server tears out the page being replaced and files it, instead of throwing it away.

## 2. File inventory

| File | Responsibility | Key exports |
|---|---|---|
| `functions/src/v2/checkpoint-trigger.ts` | Firestore `onDocumentWritten sceneHeads/{boardId}` (retry on) | `checkpointSceneHead`, `processHeadWrite`, `decideKeepPrevious` |
| `functions/src/v2/versions.ts` | Head and version refs, version document builder, reference queries | — |
| `functions/src/v2/cleanup-board.ts`, `cleanup-scheduled.ts` | Daily retention: expired versions, orphan objects and files, abandoned rooms | `cleanupBoard`, `cleanupV2Scenes`, `runSceneCleanup` |
| `functions/src/v2/notes.ts` | Version notes under `slideNotes/{id}/versions/{versionId}/pages/*` | `storeVersionNotes`, `snapshotVersionNotes`, `loadVersionNotes`, `loadCurrentNotes` |
| `functions/src/v2/legacy-notes.ts` | Migration: copies legacy note snapshots into version notes | — |
| `functions/src/slide-notes.ts` | `slideNotes` callable with `read`, `write`, `list` and `version` operations | `slideNotes` |
| `features/board-core/history-client.ts` | Cloud history (versions by `revision desc`, cursor) and local history (checkpoints) | `createCloudHistory`, `createLocalHistory`, `HistoryOfflineError`, `HistoryPermissionError` |
| `features/board-core/local-scene-store.ts` | Local checkpoints for local-only boards (`LOCAL_CHECKPOINT_CAP` = 50) | `addCheckpoint`, `maybeCheckpoint`, `listCheckpoints`, `getCheckpoint` |
| `features/editor/persistence/v2/history-source.ts` | `BoardHistory` → `HistorySource`; synthetic "Current version" entry; notes in preview and restore | `createV2HistorySource`, `toHistoryEntry`, `CURRENT_VERSION_ID` |
| `features/history/history-dialog.tsx` | Dialog layout: version groups, preview pane, restore confirmation (default export) | `HistoryDialog` |
| `features/history/use-history-versions.ts` | The dialog's state since `95fbb76`: paged version list, selected-version preview, restore | `useVersionList`, `useVersionPreview`, `useRestore` |
| `features/history/history-model.ts`, `restoration-progress.tsx` | Day grouping, page merging, restore block reason, error text; blocking restore modal | `HistorySource`, `groupHistory`, `mergeHistoryPages`, `restoreBlockReason`, `RestorationProgress` |
| `features/slides/notes-store.ts` | `readCurrentBoardNotes`, `readVersionBoardNotes`, `restoreBoardNotes`; local note log for local-only boards | — |
| `packages/storage/src/board-history.ts`, `history-*.ts` | The v1 local history store, split in `caa06c2` into `history-database.ts`, `history-outbox.ts`, `history-content.ts`, `history-records.ts` and `history-types.ts`, with the writes left in `board-history.ts`. Still in the package but no longer a source of truth; the app reads it only to import unsynced v1 edits once (`legacy-draft.ts`). Removal is Phase 3b | `boardHistoryStore` |

## 3. Data model

### 3.1 Cloud

| Location | Shape |
|---|---|
| `sceneHeads/{boardId}/versions/{revision}` | `{ formatVersion, revision, objectPath, sha256, sizeBytes, elementCount, fileIds, createdAt, createdBy, reason, keptBecause, label, expiresAt }`; written by functions only, readable by board readers |
| Storage `boards/{boardId}/scenes/{revision}-{uuid}.json.gz` | The version's scene object (the same object the head pointed at) |
| `slideNotes/{boardId}/versions/{revision}` + `pages/*` | Speaker notes at that version, written by the trigger before the version document |

`createdAt` is the previous object's `updatedAt`. `fileIds`, `sha256`, size and element count are read from the object, not from the client-written head.

### 3.2 Local (local-only boards)

IndexedDB `open-excalidraw-board-core-v2`, store `checkpoints`: newest-first list per board, at most 50. `maybeCheckpoint` keeps the previous scene when the newest checkpoint is older than 5 minutes, or on `restore` and `import`. Notes for local-only boards come from a per-slide note log (`appendNoteLog`, `readLoggedNotesAt`).

### 3.3 Checkpoint decision (`decideKeepPrevious`)

When the head moves from object P (revision r) to Q, P is kept as `versions/{r}` if any of these holds, otherwise it is deleted:

| Condition | `keptBecause` |
|---|---|
| The new write's reason is `restore`, `import` or `named` | that reason |
| P was written with reason `named` | `named` |
| P was written by the migration | `migrated` |
| The board has no version yet | `first` |
| The new write's `updatedAt` is at least 5 minutes after the newest version's `createdAt` | `interval` |

A `named` write also creates `versions/{newRevision}` at once (label kept, no expiry).

### 3.4 Retention and cleanup

`cleanupV2Scenes` runs daily with a cursor over `sceneHeads`, per-board limits (200 expired versions, 2,000 listed objects, 500 deletions) and a run budget (7 minutes, 5,000 boards). Per board it deletes expired versions (object first, then document), orphan scene objects older than 1 day, and image files older than 1 day that neither the head nor a retained version references (B30). It fails closed: if the head object or a version's file list cannot be read, the board is skipped.

Deleted boards are handled by a separate daily job, `purgeDeletedV2Boards`, which is off unless the project sets `V2_PURGE_ENABLED=true`. When on, it deletes the head, every version, the version notes and the Storage objects of boards deleted more than 30 days ago ([backend-functions.md §3.6](backend-functions.md#36-purge-of-deleted-boards-and-projects)).

### 3.5 What a version includes

The full scene object (elements including tombstones, persisted appState, file metadata and `fileIds`) plus its notes. Image bytes are not copied; the sweep keeps every file a retained version references. The board name is not versioned.

## 4. When versions are created, and by whom

| Trigger | Who | Result |
|---|---|---|
| Ordinary save (`edit`) | Any editor's client moves the head | Previous object kept if ≥ 5 min since the newest version (or no version yet), else deleted |
| Restore | Client saves with reason `restore` | Previous object always kept |
| Import of a `.excalidraw` file | Client saves with reason `import` | Previous object always kept |
| Named checkpoint | `BoardHistory.checkpoint(label)` saves with reason `named` | Previous and new objects kept, label, no expiry. No UI calls it yet |
| Migration | `migrateBoardToV2` | Converted legacy versions `1..K`; the migrated head object is kept when first replaced |

## 5. User-visible features

| Feature | Behaviour | Code |
|---|---|---|
| History button | Footer of the Slides sidebar; hidden while read-only (viewers) and for the Present role; disabled during a restore | `board-canvas.tsx` |
| History dialog | Cannot be dismissed while restoring | `history-dialog.tsx` |
| Timeline | Day groups with counts; first entry "Current version"; "Load more versions" pagination | `history-dialog.tsx`, `use-history-versions.ts` (`useVersionList`), `history-model.ts`, `history-source.ts` |
| Preview | Separate view-only Excalidraw with the version's speaker notes; never writes (B26) | `history-dialog.tsx` `SnapshotPreview`, `use-history-versions.ts` (`useVersionPreview`), `readVersionBoardNotes` |
| Offline | Cloud history rejects with `HistoryOfflineError` and the dialog shows the message (B27); local history works offline | `history-client.ts` |
| Restore | Owners and editors; viewers get `HistoryPermissionError` (B28) | `history-client.ts` |
| Data-loss prompt | Never shown: `isDirty()` returns false, because pending edits merge by LWW instead of being discarded | `use-board-persistence.ts` |
| Restoration progress | Blocking modal for the initiator only, until the restore is durable; collaborators just receive the new revision | `restoration-progress.tsx`, `use-history-versions.ts` (`useRestore`), `restorationBlocked` |

## 6. Key flows

### 6.1 Save → version

```mermaid
sequenceDiagram
  participant C as Client (CloudSceneStore)
  participant ST as Storage
  participant H as sceneHeads/{id}
  participant T as checkpointSceneHead
  participant V as versions/{r}
  C->>ST: upload boards/{id}/scenes/{r+1}-{uuid}.json.gz
  C->>H: transaction: revision r → r+1, objectPath
  H-->>T: onDocumentWritten (before: r, after: r+1)
  T->>T: decideKeepPrevious(reason, previous reason, newest version)
  alt keep
    T->>T: snapshotVersionNotes (slideNotes/{id}/versions/{r})
    T->>V: create versions/{r} (only if absent)
  else delete
    T->>H: fresh head read; never delete the head's object or a versioned one
    T->>ST: delete previous object
  end
```

### 6.2 Open history and preview

`history.source.list()` → `createCloudHistory.list` queries `versions` by `revision desc` with a cursor → `toHistoryEntry`. Selecting an entry calls `load(versionId)`: download and decode the object, hydrate files from `boards/{id}/files/*`, read notes with the `slideNotes` `version` operation.

### 6.3 Restore

```mermaid
flowchart TD
  A["Restore this version"] --> B["onRestoreStart → restorationBlocked"]
  B --> C["history.restore(versionId): load version"]
  C --> D["replaceSceneTransform: version elements win LWW;<br/>current elements absent from it tombstoned"]
  D --> E["save with reason 'restore' (normal CAS path)"]
  E --> F["applyRestore: applyScene with NEVER, clear undo"]
  F --> G["restoreBoardNotes(version notes)"]
  G --> H["wait until durable → onRestoreComplete"]
  E -.-> P["collaborators: newer head → merge LWW"]
```

A restore is an ordinary edit. Edits made offline after the restore still merge by LWW instead of being discarded, and undo cannot reverse the restore because history is cleared.

### 6.4 Offline, then reconnect

Saves stay in the local record. On reconnect the session re-reads the server head and merges by LWW; there is no divergence branch, no `offline-import` version and no conflict prompt.

## 7. Invariants

1. Listing and previewing never write (B26).
2. Version ids are previous revisions and are created only if absent; retries are idempotent.
3. The trigger never deletes the object the head points at or any object a version references.
4. Viewers never restore or checkpoint (B28).
5. Restore never changes roles or sharing.
6. Expired versions are deleted object first, then document; files referenced by any retained version survive (B30).

## 8. Cross-area touchpoints

- **Scene persistence**: restores and named checkpoints use the normal save path ([board-editor-and-scenes.md](board-editor-and-scenes.md)).
- **Slides and notes**: version notes are written by the trigger and read through `slideNotes` ([slides-presentation-mcp.md](slides-presentation-mcp.md)).
- **Migration**: `migrateBoardToV2` converts legacy history newer than 30 days into versions `1..K` and copies their notes ([backend-functions.md](backend-functions.md)).
- **Rules**: `versions/*` read by board readers, writes denied (`firestore.rules`).

## 9. Observed risks

The v1 risks (stuck restore locks, outbox growth, branch divergence, per-chunk reference documents, minutely recovery jobs) referred to deleted code and no longer apply (`eb8c8c1`).

| # | Risk |
|---|---|
| H1 | **Dialog copy** said every saved version is kept 30 days and that restoring hides later versions. Fixed after Phase 3: it now says versions are saved as you work and kept 30 days, named versions never expire, and restoring adds a new version and keeps later ones. |
| H2 | **Versions kept before the notes change have no notes.** Versions created before the trigger stored notes show empty notes in preview. |
| H3 | **Named checkpoints have no UI.** `BoardHistory.checkpoint` exists and the backend supports it, but no button or MCP tool calls it. |
| H4 | **A deleted head orphans its objects.** The daily sweep walks `sceneHeads`, so objects of a board whose head document is deleted are never visited. The purge deletes a board's Storage content together with its head, so this happens only if a head is deleted some other way. |
| H5 | **Restore of a large board** uploads the whole scene once, like any save; no extra cost, but no progress indicator beyond the modal. |

### Doc/code disagreements

| Doc | Claim | Code |
|---|---|---|
| ADR 007 (version history and restore), `docs/plans/board-history-*` | Generations, branches, restore fences, outbox, `boardHistory` callables | Historical; superseded by ADR 008 |
| `history-dialog.tsx` description text | "Every saved version is kept for 30 days. Restoring hides later versions" (old text) | Fixed after Phase 3; see H1 |
