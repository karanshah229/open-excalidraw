# Workspace, projects, boards, export and sharing

Scope: the home screen (workspace), projects, board create/rename/delete, bulk ZIP export, and the sharing/permission model across the web client, Firestore rules and the access functions. Updated after the core rework (Phase 3, 2026-11-22): the workspace no longer syncs scenes, the share reader reads the v2 head, and the `activeSessions` lobby, shared-recipient drafts, history sync and `board-loading.ts` are gone. Line numbers are omitted because they drift; file and function names were checked against the tree.

## 1. Purpose and summary

The workspace is the signed-in (or "continue locally") landing page. It lists the user's own projects and boards from a local RxDB/IndexedDB store, plus projects and boards other people have shared, grouped by project with search, filters, sorting, thumbnails, and per-project actions (share, rename, download, archive, delete).

- **Ownership is path-based.** A board's private metadata always lives under its project owner: `users/{ownerId}/projects/{projectId}/boards/{boardId}`. Editors who create boards in someone else's project create them in the owner's namespace through a callable.
- **Access is policy-based.** Two server-owned collections, `projectShares/{projectId}` and `boardShares/{boardId}`, hold the access policy (general link access, link role, per-email invitations, inheritance flag, revision, pending flag, tombstone). Only the owner can read them. Everyone else reads the email-free projections `projectShareViews`/`boardShareViews` plus their own `members/{email}` record (security fix C2).
- **Roles:** `owner > editor > viewer > presentation`. A board's effective role is the strongest of its direct grant and, when `inheritProjectAccess` is on, the parent project's grant. Deletion and a pending policy change block every role except the owner.
- **Every policy change** goes through `manageProject` / `manageBoardAccess`, which write Firestore with `pending: true`, mirror the policy into the Realtime Database (RTDB), then clear `pending` and mirror again.
- **Scenes are not part of the workspace.** The workspace syncs metadata only; board content lives in `sceneHeads/{id}` and Storage ([board-editor-and-scenes.md](board-editor-and-scenes.md)).
- **Export** builds ZIP parts in the browser (Excalidraw JSON, SVG, PNG) from the committed head plus this device's pending edits, with retry for failed parts (`export-boards.ts`).

## 2. File inventory

| File | Lines | Responsibility | Key exports |
|---|---|---|---|
| `apps/whiteboard/src/features/workspace/workspace-home.tsx` | 475 | Home and `/projects/$projectId` page: grouping, filters, "Last 7 days", modals, project actions | `WorkspaceHome` |
| `apps/whiteboard/src/features/workspace/workspace-api.ts` | ~590 | Workspace facade: owner metadata sync loop, remote listeners, listing (owned + shared), board/project CRUD, deleted-project blocking, `ensureBoardInCloud` | `workspaceApi`, `workspaceStore`, `firestoreValue`, `workspaceValue`, `WorkspaceBoard` |
| `apps/whiteboard/src/features/workspace/workspace-filters.tsx` | 290 | Search box (`/` shortcut), filter and sort popovers, group header | `WorkspaceFilters`, `FilterCheck`, `GroupHeader`, `SortOrder` |
| `apps/whiteboard/src/features/workspace/workspace-empty-state.tsx` | 167 | Empty hero with quick-start name chips | `WorkspaceEmptyState` |
| `apps/whiteboard/src/features/workspace/create-board-modal.tsx` | 274 | New-board dialog with project picker and inline "create project" | `CreateBoardModal` |
| `apps/whiteboard/src/features/workspace/delete-board-modal.tsx` | 69 | Board delete confirmation | `DeleteBoardModal` |
| `apps/whiteboard/src/features/workspace/download-boards-modal.tsx` | 185 | Format picker, "include shared", progress, failures, retry | `DownloadBoardsModal` |
| `apps/whiteboard/src/features/workspace/export-boards.ts` | ~350 | Enumerate boards, capture scene (head + local pending edits), render formats, split into ZIP parts | `exportBoards`, `downloadExport`, `exportFormats`, `ExportResult` |
| `apps/whiteboard/src/features/workspace/project-actions.tsx` | 187 | Project menu; rename/delete dialog; project share modal wiring | `ProjectMenu`, `ProjectActionModal`, `ProjectAction` |
| `apps/whiteboard/src/features/workspace/board-preview.tsx` | 272 | Board card: lazy SVG thumbnail from the committed head (`sceneReader.load`), private badge, share/delete buttons, sync label | `BoardPreview` |
| `apps/whiteboard/src/features/sharing/sharing-service.ts` | ~400 | Policy reads through the views, share config cache, save via callable, shared-board read and live subscription on the v2 head | `sharingService`, `readSharePolicy`, `policyRole`, `strongestRole`, `BoardShareConfig`, `ShareRole` |
| `apps/whiteboard/src/features/sharing/project-service.ts` | 70 | Thin callable client for project/board access functions | `projectService`, `projectCall`, `ProjectPolicy`, `VisibleProject`, `VisibleBoard` |
| `apps/whiteboard/src/features/editor/persistence/v2/board-access.ts`, `policy-role.ts` | — | Role resolution when a board opens | `resolveV2BoardAccess`, `effectiveShareRole` |
| `apps/whiteboard/src/components/share-modal.tsx` | 808 | Board/project share dialog: invites, roles, general access, inheritance, copy link | `ShareModal` |
| `apps/whiteboard/src/components/access-denied.tsx` | 98 | "You need access" card with sign-in / switch account | `AccessDenied` |
| `firestore.rules` | 182 | Private workspace, policies (owner-only), views, `sceneHeads` | — |
| `functions/src/project-access.ts` | 724 | `manageProject`, `manageBoardAccess`, `listSharedProjects`, `createProjectBoard`; triggers `publishProjectBoard`, `mirrorProjectAccess`, `syncBoardShareView`, `syncProjectShareView`; RTDB projection | listed + `accessProjection`, `mirrorCurrentPolicy` |
| `functions/src/v2/rename.ts` | 48 | `renameBoardV2`: owner or editor rename of metadata + `boardShares.boardName` | `renameBoardV2` |
| `functions/src/v2/revoke-download-tokens.ts` | 137 | Strip Storage download tokens when read access narrows | `revokeBoardTokensOnAccessChange`, `revokeProjectTokensOnAccessChange` |
| `functions/src/access-role.ts` | 38 | Server role resolution | `policyRole`, `boardRole`, `strongestRole`, `roleRank`, `AccessRole` |
| `functions/src/backfill-board-access.ts` | 93 | Operator script: register legacy boards, bind `projectId`, backfill share views, re-mirror RTDB | (script) |

## 3. Data model

### Collections

| Path | Fields | Written by |
|---|---|---|
| `users/{uid}/projects/{projectId}` | `id`, `name`, `ownerId`, `members`, `createdAt`, `updatedAt`, `revision?`, `deletedAt?` | Client creates it on first sync; functions rename, delete (tombstone), repair |
| `users/{uid}/projects/{pid}/boards/{boardId}` | `id`, `projectId`, `name`, `active`, timestamps, local sync fields, `creatorId?`. Rules refuse client writes of `scene`/`sceneId` | Client owner sync (metadata only, `merge: true`); `createProjectBoard`; `renameBoardV2` |
| `users/{uid}/projectPreferences/{projectId}` | `archived` | Client only, plus a localStorage cache `project-archive:v1:{uid}` |
| `projectShares/{projectId}` | `projectId`, `name`, `ownerId`, `ownerName`, `ownerEmail`, `generalAccess` (`restricted`\|`anyone_with_link`), `generalRole` (`viewer`\|`editor`\|`presentation`), `collaborators`, `invitedEmails`, `accessRevision`, `pending`, `deletedAt?` | Functions only; owner-only reads |
| `boardShares/{boardId}` | `boardId`, `projectId`, `ownerId`, `ownerName`, `boardName`, `sceneId`, the same policy fields, `inheritProjectAccess`, `accessRevision`, `pending`, `deletedAt?`; legacy `scene?` on backfilled documents | Functions only (`manageBoardAccess`, `createProjectBoard`, `publishProjectBoard`, `renameBoardV2`); owner-only reads |
| `projectShareViews/{id}`, `boardShareViews/{id}` (+ `members/{email}`) | The policy without emails; each member's own record | `syncProjectShareView`, `syncBoardShareView` |
| `sceneHeads/{boardId}` (other area) | Scene head, bound to `ownerId`/`projectId` | Clients (CAS), `migrateBoardToV2` |
| RTDB `projectAccess/{id}`, `boardAccess/{id}` | `version`, `ownerId`, `projectId`, `inheritProjectAccess`, `blocked`, `ownerActive`, `publicRead`, `publicWrite`, `readerEmails` `\|a\|b\|`, `editorEmails` | Functions |
| RTDB `rooms/{boardId}` (other area) | Live room: sessions, presence, element records | Clients; see [realtime-collaboration.md](realtime-collaboration.md) |

```mermaid
erDiagram
  USER ||--o{ PROJECT : "users/{uid}/projects"
  PROJECT ||--o{ BOARD : "boards"
  PROJECT ||--o| PROJECT_SHARE : "projectShares/{projectId}"
  BOARD ||--o| BOARD_SHARE : "boardShares/{boardId}"
  PROJECT_SHARE ||--|| PROJECT_SHARE_VIEW : "projectShareViews"
  BOARD_SHARE ||--|| BOARD_SHARE_VIEW : "boardShareViews"
  BOARD ||--o| SCENE_HEAD : "sceneHeads/{boardId}"
  PROJECT_SHARE ||--|| RTDB_PROJECT_ACCESS : "mirrored projection"
  BOARD_SHARE ||--|| RTDB_BOARD_ACCESS : "mirrored projection"
```

### Indexes

None specific to this area; see [backend-functions.md §4.4](backend-functions.md#44-firestoreindexesjson).

## 4. Permission model

### Roles and principals

| Principal | How obtained | Notes |
|---|---|---|
| Owner | `ownerId == auth.uid` on the policy, or private-path ownership | Passes while `pending`; blocked by `deletedAt` |
| Editor / Viewer / Presentation (invited) | Verified email in `invitedEmails`, role from `collaborators[email].role` | Requires `email_verified`; rules compare the lowercased token email |
| Editor / Viewer / Presentation (link) | `generalAccess == 'anyone_with_link'` plus `generalRole` | Scene uploads and room writes need sign-in; the app signs visitors in anonymously |
| Anonymous Firebase user | `sign_in_provider == 'anonymous'` | Rejected by every managing callable. `listSharedProjects` allows anonymous callers without owned policies |
| Signed-out / "continue locally" | No auth; data owned by `local-user` | Workspace never activates cloud |

`presentation` is the lowest read role. Per ADR 005 it reads the full scene and images but cannot edit; speaker notes are allowed for presentation and editor roles, not plain viewers (`asset-policy.ts`, used by `slideNotes`).

### Role resolution

- **Project:** `policyRole(projectShares)` returns `null` if deleted; `owner` if the uid matches; `null` if pending; otherwise the strongest of the invited role and the link role. Server: `access-role.ts`. Client: `sharing-service.ts` `policyRole` and `policy-role.ts`.
- **Board:** `boardRole(boardShare, …, parent)` returns `null` if the board is deleted, inactive or pending (non-owner) or the parent is deleted, pending or owned by someone else; otherwise `strongest(direct, inherit ? projectRole : null)`. The client computes the same in `resolveV2BoardAccess` from `readSharePolicy`.
- **Rules** encode the same logic with `readBoard` / `editBoard`, and check a role only at the read vs edit level: presentation and viewer both read.
- **Link sharing:** a board link is `${origin}/boards/{boardId}`; a project link is `${origin}/?projectId={id}`. The `/?projectId=` form skips the sign-in gate; `/projects/{id}` does not. Copy only writes the URL to the clipboard.

### Permissions matrix

| Action | Owner | Project editor (invited or link, signed-in) | Viewer | Presentation | Anonymous link editor | No grant |
|---|---|---|---|---|---|---|
| See project on home | yes (local) | invited only; link via `?projectId=` | invited only | invited only | via `?projectId=` | no |
| Open / read board scene | yes | yes | yes | yes (presentation UI) | yes | AccessDenied |
| Edit scene | yes | yes | no | no | yes (anonymous auth) | no |
| Rename board | yes (`workspaceApi.renameBoard` + share policy) | yes (`renameBoardV2`) | no | no | yes (`renameBoardV2`; App Check in production) | no |
| Delete board | yes | no (owner-only) | no | no | no | no |
| Share / privacy of a board | yes | no | no | no | no | no |
| Create board in project | yes | yes (`createProjectBoard`) | no (button disabled) | server denies; UI allows (R5) | no (anonymous rejected) | no |
| Rename / share / delete project | yes | **yes**, including link editors | no | no | no | no |
| Archive (personal) | yes | yes | yes | yes | no (sign-in required) | — |
| Download project ZIP | yes | yes | yes | yes | — | no |

### How the rules enforce it (`firestore.rules`)

- **Private namespace:** read/create/update only by `uid == userId` while the private project exists, is not tombstoned and any `projectShares` is live. Project updates may change only `name`, `updatedAt`, `revision`. Board writes require `active == true` and an unchanged `projectId`, and never carry `scene`/`sceneId`. Deletes are denied.
- **`projectShares`, `boardShares`:** `get` only when missing or by the owner; owner-only `list`; no client writes.
- **Views:** `get` of `*ShareViews/{id}` for anyone the policy lets read; `members/{email}` only for that verified email or the owner.
- **`sceneHeads`:** the single `v2Access` helper checks the private board is live, the `boardShares` binding matches, and `readBoard`/`editBoard` (or owner-only without a share).

## 5. User-visible features

| Feature | Where |
|---|---|
| Home vs project page (`/`, `/?projectId=`, `/projects/$projectId`) | `workspace-home.tsx`, `router.tsx` |
| Workspace listing: owned local + shared callable + archive prefs, polled every 10 s and on `workspace-changed` | `workspace-home.tsx`, `workspaceApi.listWorkspace` |
| Project grouping, badges (Shared / Shared · Editor / Shared by you), collapsible; "Last 7 days" group | `workspace-home.tsx`, `workspace-filters.tsx` |
| Search, filters (ownership, archived, projects), sort | `workspace-filters.tsx` |
| Empty states | `workspace-empty-state.tsx` |
| Create board (pick or create project, defaults to "General") | `create-board-modal.tsx`, `workspaceApi.createBoard` |
| Create board in a shared project (callable, owned by the project owner) | `workspaceApi.createBoard` → `projectService.createBoard` → `createProjectBoard` |
| Rename board (owner locally + metadata sync; editors via `renameBoardV2`) | `workspaceApi.renameBoard`, `use-board-persistence.ts` |
| Delete board (owner only; callable tombstone, then local delete) | `board-preview.tsx`, `delete-board-modal.tsx`, `workspaceApi.deleteBoard` |
| Move board between projects | Not implemented; rules pin `projectId` |
| Project menu: Share/Rename/Download/Archive/Delete (managers) or Download/Archive (others) | `project-actions.tsx` |
| Delete project (soft; blocks child links; owner's local boards become read-only "Project deleted") | `project-actions.tsx`, `workspaceApi.deleteProject`, `blockProjectSync` |
| Board thumbnails: lazy on intersection from the committed head, SVG cache, dark-mode invert | `board-preview.tsx` |
| Sync label per card (Synced / Synced locally / Sync failed / Project deleted / Conflict) | `board-preview.tsx` (workspace metadata sync state, not the scene) |
| Bulk download: Excalidraw/SVG/PNG, include shared, progress, cancel, ZIP parts ≤ 256 MB, manifest, failures, retry | `download-boards-modal.tsx`, `export-boards.ts` |
| Share modal: invites, roles Viewer/Editor/Present, general access, link role, "Via project" rows, "Use project access", Copy Link | `share-modal.tsx` |
| Access denied (project page; board route with sign in, switch account) | `workspace-home.tsx`, `access-denied.tsx`, `board-status-screens.tsx` |
| Owner opening a board when the share-policy read times out (B70): the owner's local copy opens in cloud mode with `policyUnavailable` (no live room), and the editor retries the policy every 15 s; non-owners are refused | `resolveV2BoardAccess`, `use-board-persistence.ts` |

## 6. Key flows

### First visit to the workspace

```mermaid
sequenceDiagram
  participant App as app.tsx
  participant WA as workspaceApi
  participant RX as RxDB
  participant FS as Firestore
  participant Fn as listSharedProjects
  App->>App: user? anonymous?
  alt signed-out and not local mode
    App-->>App: SignInScreen (unless /?projectId= or /boards)
  else Google user
    App->>WA: activateCloudWorkspace(uid)
    WA->>RX: bootstrap, claim local-user projects for uid
    WA->>FS: onSnapshot users/uid/projects, then boards where active==true
    FS-->>RX: metadata only (scenes live in sceneHeads)
  end
  App->>WA: listWorkspace(projectId?)
  par
    WA->>Fn: owned policies + invited projects
    WA->>FS: users/uid/projectPreferences
  end
  WA-->>App: owned + shared projects and boards
  App->>App: render; BoardPreview loads the head lazily (sceneReader.load)
```

### Create board

```mermaid
flowchart TD
  A[Create board modal submit] --> B{new project?}
  B -- yes --> C[workspaceStore.createProject]
  C --> D
  B -- existing --> D{shared project?}
  D -- yes --> E[createProjectBoard callable]
  E --> E1["tx: private board in owner namespace + boardShares"]
  E1 --> F[upsert local copy]
  D -- no --> G[workspaceStore.createBoard local]
  G --> H[queueSync: project doc + board metadata]
  H --> I[publishProjectBoard trigger: boardShares + views + RTDB mirror]
  F & I --> J[navigate /boards/id]
  J --> K["first open: no head → migrateBoardToV2 writes an empty head"]
```

### Share a board by link or email

```mermaid
sequenceDiagram
  participant UI as ShareModal
  participant SS as sharingService
  participant Fn as manageBoardAccess
  participant FS as boardShares
  participant RT as RTDB boardAccess
  UI->>SS: saveShareConfig(config)
  SS->>Fn: action share, policy, expectedRevision
  Fn->>FS: tx revision+1, pending:true (stale revision aborts)
  Fn->>RT: mirror blocked projection
  Fn->>FS: tx pending:false if revision unchanged
  Fn->>RT: mirror final projection
  FS-->>FS: triggers: share views, RTDB mirror, token revocation if read access narrowed
  Fn-->>UI: committed policy
```

The editor that shared the board calls `markShared`, which re-resolves access and starts the live room. `saveShareConfig` sends the policy only; since `4e903c4` it no longer copies a local scene into the payload (the scene lives in `sceneHeads` + Storage).

### Recipient opens a shared link

```mermaid
flowchart TD
  L["/boards/id"] --> S{signed in?}
  S -- no --> AN[anonymous Firebase auth]
  S -- yes --> V[Google user]
  AN & V --> G["readSharePolicy: boardShareViews/id (+ members/email)"]
  G -- permission-denied --> R[AccessDenied]
  G -- missing --> NF[not-found or owner-only]
  G -- ok --> P[project view if inheriting]
  P --> E[effective = strongest of direct and inherited]
  E -- null --> R
  E -- presentation --> PV[PresentationView: subscribeToSharedBoard]
  E -- viewer/editor --> M{head exists?}
  M -- no --> MIG[migrateBoardToV2]
  M -- yes --> SC[BoardSession load]
  MIG --> SC
  SC --> ED[Editor, read-only for viewer]
```

While the board is open, the editor watches `boardShareViews/{id}`, the caller's `members/{email}`, and (when inheriting) `projectShareViews/{pid}` and its member record, plus the `workspace-changed` event. Any change, or a listener closed by the rules, re-resolves access after 250 ms (B72, B73); an unchanged result is a no-op. This costs about 2–5 extra small reads per open of a shared board.

### Delete a project that has boards

```mermaid
sequenceDiagram
  participant UI as ProjectActionModal
  participant WA as workspaceApi
  participant Fn as manageProject delete
  participant FS as Firestore
  UI->>WA: deleteProject(id)
  WA->>WA: owner: flushCloud()
  WA->>Fn: manage(id,'delete')
  Fn->>FS: boardShares for each private board (create or bind projectId)
  Fn->>FS: projectShares deletedAt (pending bridge), then users/owner/projects/id deletedAt
  FS-->>WA: projects listener sees deletedAt
  WA->>WA: blockProjectSync: boards sync-blocked, read-only, retained locally
  Note over FS: rules now deny child board reads and writes; token revocation runs
```

### Bulk download

```mermaid
flowchart LR
  M[DownloadBoardsModal] --> EN["enumerate: listWorkspace or local inventory; + shared if opted"]
  EN --> CAP["capture per board: sceneReader.load (head) + local v2 record"]
  CAP --> MERGE{local pending edits?}
  MERGE -- yes --> LWW[merge LWW onto the head]
  MERGE -- no --> R
  LWW --> R[render serially: JSON / SVG / PNG]
  R --> P{part > 256 MB?}
  P -- yes --> Z[flush ZIP part + manifest]
  P -- no --> R
  R --> F[failures list → Retry failed exports]
```

A board with no head and no local record is migrated through `ensureV2Head` and re-read; if no head can be made, the workspace's legacy local scene is used, then an empty scene. Offline, such a board fails with a clear message; a permission-denied migration reports revoked access; guest boards never touch the network. A board whose visible elements need an image that neither cloud nor local bytes supply fails, retryably (`unavailableImageIds`, B80).

## 7. Invariants and denormalisation

- **`boardShares` exists for every active board** with a share or in a shared project: created by `createProjectBoard`, by `publishProjectBoard` after owner sync, by project delete, or by the backfill.
- **`boardShares.deletedAt` tracks private `active:false`.**
- **`boardShares.boardName` mirrors the private name**: owners update it with `saveShareConfig` after a rename; editors through `renameBoardV2`, which writes both documents.
- **`invitedEmails == keys(collaborators)`.** Emails are lowercased and maps are replaced, never merged.
- **Policy first, private document second** for project deletion; rules check both.
- **RTDB projections follow `accessRevision`** (`version = accessRevision*2 + (pending?0:1)`); older versions are ignored.
- **`sceneHeads.ownerId`/`projectId` must match the `boardShares` binding** (rules `v2Access`).
- **Owner sync never sends a scene.** Board metadata carries no `scene`/`sceneId` (rules refuse them); the workspace listing is metadata-only.
- **Local ownership is claimed on sign-in.** `local-user` projects are rewritten to the signed-in uid on activation.

## 8. Cross-area touchpoints

- **Scenes:** `sceneReader.load` for thumbnails and export; `ensureBoardInCloud` before the first head of a new private board; `migrateBoardToV2` on first open.
- **Board editor:** `resolveV2BoardAccess` resolves the role; `AccessDenied`, `PresentationView` and `ShareModal` are rendered by the editor route.
- **Collaboration / RTDB:** `database.rules.json` consumes the `boardAccess`/`projectAccess` projections; the live room exists only for boards with a share.
- **Storage:** `revokeBoardTokensOnAccessChange` / `revokeProjectTokensOnAccessChange` on narrowing policy writes.
- **Settings:** account-wide download (`settings-page.tsx`).
- **Storage package:** `RxDbWorkspaceStore` (`packages/storage/src/index.ts`).
- **MCP:** `list_projects`, `list_boards`, `create_board`, `rename_board`, `switch_board` through the editor's bridge.

## 9. Observed risks

| # | Risk | Status |
|---|---|---|
| R1 | Any signed-in user with a project **link-editor** URL can rename, re-share or soft-delete the owner's project, with no restore path (`canManage` accepts `generalRole` editor). Documented as intended | Open |
| R2 | Link holders could read invitee and owner emails from the policy documents | **Fixed** by C2 (owner-only policies, email-free views) |
| R3 | Unauthenticated link editors could write `boardShares.boardName`/`scene` | **Fixed**: `boardShares` is functions-only (`eb8c8c1`) |
| R4 | A pending policy can stay stuck if the function dies between its two transactions; triggers only re-mirror | Open |
| R5 | Projects where the user only has `presentation` are offered as targets for new boards; `createProjectBoard` rejects and the modal swallows the error | Open |
| R6 | Create and delete failures are silent (console only) | Open |
| R7 | In "continue locally" mode, guests' own projects show as "Shared" and cannot be renamed, shared or deleted | Open |
| R8 | Board delete fails for local-mode guests when Firebase is configured (the callable rejects unauthenticated callers) | Open |
| R9 | Boards shared directly (not via a project) never appear on the home screen; only export passes `includeDirectBoards` | Open |
| R11 | Relative dates: anything at least 24 h old shows "yesterday" | Open |
| R12 | Home polling: every 10 s per tab, owned-policy scans plus per-project board queries. Thumbnails now download one head object each (no callables) | Reduced |
| R13 | Race in project delete: check-then-create on `boardShares` can throw `ALREADY_EXISTS` against `publishProjectBoard`; a retry works | Open |
| R14 | `backfill-board-access.ts` copies a legacy `scene` into `boardShares` (owner-only readable now; size limits remain) | Open |
| R15 | Owners cannot create boards in a shared project while offline (always the callable) | Open |
| R16 | Sharing a never-synced project fails: project share calls `manageProject` without `flushCloud` | Open |
| R18 | Presentation recipients can download editable `.excalidraw` files (accepted by ADR 005) | Accepted |
| R19 | Unused callable options (`capabilities`, `private`, `inherit`) in `project-access.ts`. The Firestore `activeSessions`/`history` rules are gone | Reduced |
| R20 | The filter list includes archived projects while they are hidden | Open |
| R21 | `createProjectBoard` is not idempotent: a retried network failure can create duplicate boards | Open |
| R22 | Download tokens leaked before the revocation functions are deployed stay valid until the board's next access narrowing | Open (deploy note) |

R10 (fresh-device thumbnails showed "Empty board") and R17 (rules compared the token email without lowercasing) no longer apply: thumbnails always read the head, and the rules lowercase the email.

### Doc and code disagreements

- `docs/features/sharing-boards-and-projects.md` is a pre-implementation design (invitation tokens, `BoardMember`, editors sharing boards, no anonymous links); the code has none of these.
- `docs/features/projects-architecture.md` says `boardShares` "also contains the shared scene". Scenes live in `sceneHeads` + Storage; only backfilled documents carry `scene`.
- `docs/features/board-sharing-permissions.md` / `.csv` model only Viewer/Editor and omit `presentation`.
- `createProjectBoard` still writes `sceneId` and an empty embedded `scene` on the private board document and `sceneId` on `boardShares`, although rules forbid clients those fields and nothing reads them. The empty scene does not count as legacy content for `v2NoLegacyContent`, so the first head can still be created.
- `docs/security-audit-2026-10-02.md` items 1, 2, 3, 6, 7, 8 and 10 are fixed in code.
- ADR 004 is superseded by ADR 005.
