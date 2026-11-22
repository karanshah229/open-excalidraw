# Workspace, projects, boards, export and sharing

Scope: the home screen (workspace), projects, board create/rename/delete, bulk ZIP export, and the sharing/permission model across the web client, Firestore rules and the access Cloud Functions. Code was read on `main` at `fcddd8b`; where docs disagree, the code is described and the disagreement is listed in [section 9](#9-observed-risks).

## 1. Purpose and summary

The workspace is the signed-in (or "continue locally") landing page. It lists the user's own projects and boards from a local RxDB/IndexedDB store, plus projects and boards other people have shared, grouped by project with search, filters, sorting, thumbnails, and per-project actions (share, rename, download, archive, delete).

- **Ownership is path-based.** A board's private record always lives under its project owner: `users/{ownerId}/projects/{projectId}/boards/{boardId}`. Editors who create boards in someone else's project create them in the owner's namespace through a callable.
- **Access is policy-based.** Two server-owned global collections, `projectShares/{projectId}` and `boardShares/{boardId}`, hold the access policy (general link access, link role, per-email invitations, inheritance flag, revision, pending flag and tombstone). Clients can never create, delete or change the access fields of these documents (`firestore.rules:55`, `firestore.rules:60`, `firestore.rules:67`).
- **Roles:** `owner > editor > viewer > presentation`. A board's effective role is the strongest of its direct grant and, when `inheritProjectAccess` is on, the parent project's grant. Deletion and a pending policy change block every role except the owner.
- **Every policy change** goes through `manageProject` / `manageBoardAccess`, which write Firestore with `pending: true`, mirror the policy into Realtime Database (RTDB), then clear `pending` and mirror again (`functions/src/project-access.ts:85-145`).
- **Export** builds ZIP parts in the browser (Excalidraw JSON, SVG, PNG) from local, cloud, and live RTDB data, with retry for failed parts (`apps/whiteboard/src/features/workspace/export-boards.ts`).

## 2. File inventory

| File | Lines | Responsibility | Key exports |
|---|---|---|---|
| `apps/whiteboard/src/features/workspace/workspace-home.tsx` | 475 | Home and `/projects/$projectId` page: grouping, filters, "Last 7 days", modals, project actions | `WorkspaceHome` |
| `apps/whiteboard/src/features/workspace/workspace-api.ts` | 1017 | Workspace facade: owner cloud sync loop, remote listeners, listing (owned + shared), board/project CRUD, deleted-project blocking, board hydration on open | `workspaceApi`, `workspaceStore`, `firestoreValue`, `workspaceValue`, `loadDeferredCloudNotes`, `WorkspaceBoard` |
| `apps/whiteboard/src/features/workspace/workspace-filters.tsx` | 290 | Search box (`/` shortcut), filter popover (ownership, archived, projects), sort popover, group header | `WorkspaceFilters`, `FilterCheck`, `GroupHeader`, `SortOrder` |
| `apps/whiteboard/src/features/workspace/workspace-empty-state.tsx` | 167 | Empty hero with quick-start name chips | `WorkspaceEmptyState` |
| `apps/whiteboard/src/features/workspace/create-board-modal.tsx` | 274 | New-board dialog with searchable project picker and inline "create project" | `CreateBoardModal` |
| `apps/whiteboard/src/features/workspace/delete-board-modal.tsx` | 69 | Board delete confirmation | `DeleteBoardModal` |
| `apps/whiteboard/src/features/workspace/download-boards-modal.tsx` | 185 | Format picker, "include shared", progress, failures, retry | `DownloadBoardsModal` |
| `apps/whiteboard/src/features/workspace/export-boards.ts` | 428 | Enumerate boards, capture scene (local + cloud + RTDB deltas), render formats, split into ZIP parts, download | `exportBoards`, `downloadExport`, `exportFormats`, `ExportResult` |
| `apps/whiteboard/src/features/workspace/project-actions.tsx` | 185 | Project kebab menu; rename/delete dialog; project share modal wiring | `ProjectMenu`, `ProjectActionModal`, `ProjectAction` |
| `apps/whiteboard/src/features/workspace/board-preview.tsx` | 272 | Board card: lazy SVG thumbnail, private badge, share/delete buttons, sync label | `BoardPreview` |
| `apps/whiteboard/src/features/workspace/board-loading.ts` | 21 | Lets an owner open a local copy when the cloud access lookup fails transiently | `resolveBoardSharing` |
| `apps/whiteboard/src/features/workspace/history-sync.ts` | 440 | (Workspace role only) the per-board worker the owner sync loop and shared editors call to publish queued history/head/name/notes | `syncBoardHistory`, `refreshHistoryFence` |
| `apps/whiteboard/src/features/sharing/sharing-service.ts` | 721 | Board share config cache, save via callable, shared-board read and role resolution, live subscription with retry, RTDB presence | `sharingService`, `policyRole`, `strongestRole`, `BoardShareConfig`, `ShareRole`, `ShareAccessLevel` |
| `apps/whiteboard/src/features/sharing/project-service.ts` | 70 | Thin callable client for project/board access functions | `projectService`, `projectCall`, `ProjectPolicy`, `VisibleProject`, `VisibleBoard` |
| `apps/whiteboard/src/features/sharing/shared-scene-drafts.ts` | 118 | IndexedDB drafts for non-owner editors (`agentic-whiteboard:shared-drafts`) | `readSharedSceneDraft`, `saveSharedSceneDraft`, `acknowledgeSharedSceneDraft`, `discardRestoredSharedSceneDraft` |
| `apps/whiteboard/src/components/share-modal.tsx` | 808 | Shared board/project share dialog: invites, roles, general access, inheritance, copy link | `ShareModal` |
| `apps/whiteboard/src/components/access-denied.tsx` | 98 | "You need access" card with sign-in / switch account | `AccessDenied` |
| `firestore.rules` | 173 | Authorization for private workspace, policies, scenes | — |
| `firestore.indexes.json` | 245 | Composite indexes and field exemptions (none specific to this area) | — |
| `functions/src/project-access.ts` | 611 | `manageProject`, `manageBoardAccess`, `listSharedProjects`, `createProjectBoard`, `publishProjectBoard` and `mirrorProjectAccess` triggers, RTDB projection | listed + `accessProjection`, `mirrorCurrentPolicy` |
| `functions/src/access-role.ts` | 38 | Server role resolution | `policyRole`, `boardRole`, `strongestRole`, `roleRank`, `AccessRole` |
| `functions/src/backfill-board-access.ts` | 66 | One-off admin script: register legacy boards, bind `projectId`, re-mirror RTDB | (script) |

## 3. Firestore data model

### Collections

| Path | Fields (type) | Written by |
|---|---|---|
| `users/{uid}/projects/{projectId}` | `id` str, `name` str, `ownerId` str, `members` `[{principalId, role}]`, `createdAt` ISO str, `updatedAt` ISO str, `revision?` int, `deletedAt?` ISO str | Client creates it on first sync (`workspace-api.ts:196-201`). Functions: rename (`project-access.ts:205`), delete tombstone (`project-access.ts:252`), legacy repair of `id`/`ownerId`/`members` (`project-access.ts:166-181`). Rules allow the client to update only `name`/`updatedAt`/`revision` (`firestore.rules:35-37`). |
| `users/{uid}/projects/{pid}/boards/{boardId}` | `id`, `projectId`, `name`, `active` bool, `createdAt`, `updatedAt`, `revision` int, `baseRevision` int, `syncStatus`, `syncAttempts`, `nextSyncAt`, `lastSyncError`, `formatVersion` 1, `sceneId` str, `cloud*` fields copied from the local `Board`, `creatorId?` (editor-created), legacy `scene?` map | Client owner sync: metadata only, `merge: true`, `name` only on first create (`workspace-api.ts:228-244`); legacy name write (`workspace-api.ts:255-258`). Functions: `createProjectBoard` (`project-access.ts:505-533`), `manageBoardAccess` delete sets `active:false` (`project-access.ts:315`). |
| `users/{uid}/projectPreferences/{projectId}` | `archived` bool | Client only (`workspace-api.ts:790`), plus a localStorage cache `project-archive:v1:{uid}` (`workspace-api.ts:31-38`) |
| `projectShares/{projectId}` | `projectId`, `name`, `ownerId`, `ownerName`, `ownerEmail`, `createdAt`, `updatedAt`, `generalAccess` (`restricted`\|`anyone_with_link`), `generalRole` (`viewer`\|`editor`\|`presentation`), `collaborators` `{email: {email, role, addedAt}}`, `invitedEmails` str[], `accessRevision` int, `pending` bool, `deletedAt?` | Functions only (`project-access.ts:130-141`, `206`). Created lazily on first project share or delete. |
| `boardShares/{boardId}` | `boardId`, `projectId`, `ownerId`, `ownerName`, `ownerEmail?`, `boardName`, `sceneId`, `createdAt`, `updatedAt`, same policy fields as above, `inheritProjectAccess` bool, `accessRevision`, `pending`, `deletedAt?`, legacy `scene?` | Functions: `createProjectBoard` (`project-access.ts:534-550`), `publishProjectBoard` trigger (`project-access.ts:591-607`), `manageBoardAccess` (`project-access.ts:292-314`), project delete pre-registration (`project-access.ts:214-227`), board-history rename (`functions/src/board-history.ts:396`, `675`), backfill (`backfill-board-access.ts:20-36`). Clients may update only `scene`/`updatedAt`/`boardName` as an editor on legacy boards (`firestore.rules:61-67`). |
| `boardShares/{boardId}/activeSessions/*` | legacy | Read-only in rules (`firestore.rules:68-71`); presence moved to RTDB (`sharing-service.ts:557-561`) |
| `boardScenes/{boardId}` (other area) | binding `ownerId`, `projectId`, `headRevisionId`, `generation`, `historyProtocolVersion`, … | Functions; its binding must match `boardShares` (`firestore.rules:91-95`) |
| RTDB `projectAccess/{id}`, `boardAccess/{id}` | `version`, `ownerId`, `projectId`, `inheritProjectAccess`, `blocked`, `ownerActive`, `publicRead`, `publicWrite`, `readerEmails` `\|a\|b\|`, `editorEmails` | Functions (`project-access.ts:54-80`) |
| RTDB `activeSessions/{boardId}/{sessionId}` | `userId`, `sessionId`, `sceneGeneration`, `joinedAt`, `lastSeen` | Client (`sharing-service.ts:539-637`) |
| IndexedDB `agentic-whiteboard:shared-drafts` / `drafts` | `key` (`uid:boardId`), `revision`, `scene`, `generation?` | Client (`shared-scene-drafts.ts`) |

### Indexes

`firestore.indexes.json` has no composite index for this area. Every query here uses one equality or `array-contains` filter, so automatic single-field indexes cover it:

- `projectShares` / `boardShares` filtered on `ownerId ==` (`project-access.ts:348-357`).
- `invitedEmails array-contains` (`project-access.ts:369-381`).
- `boards` filtered on `active == true` (`project-access.ts:391-395`, `workspace-api.ts:365`).
- `active in [true,false]` (`export-boards.ts:91`).
- An unfiltered `collectionGroup('projects')` in the backfill.

There is no field exemption for the legacy `boardShares.scene` map (see risk R14).

```mermaid
erDiagram
  USER ||--o{ PROJECT : "owns users/{uid}/projects"
  USER ||--o{ PROJECT_PREFERENCE : "users/{uid}/projectPreferences"
  PROJECT ||--o{ BOARD : "boards subcollection"
  PROJECT ||--o| PROJECT_SHARE : "projectShares/{projectId} (lazy)"
  BOARD ||--|| BOARD_SHARE : "boardShares/{boardId}"
  BOARD ||--o| BOARD_SCENE : "boardScenes/{boardId}"
  PROJECT_SHARE ||--|| RTDB_PROJECT_ACCESS : "mirrored projection"
  BOARD_SHARE ||--|| RTDB_BOARD_ACCESS : "mirrored projection"
  BOARD_SHARE }o--o| PROJECT_SHARE : "projectId + inheritProjectAccess"
  PROJECT {
    string id
    string name
    string ownerId
    array members
    string deletedAt
    int revision
  }
  BOARD {
    string id
    string projectId
    string name
    bool active
    string sceneId
    string creatorId
  }
  PROJECT_SHARE {
    string ownerId
    string name
    string generalAccess
    string generalRole
    map collaborators
    array invitedEmails
    int accessRevision
    bool pending
    string deletedAt
  }
  BOARD_SHARE {
    string ownerId
    string projectId
    string boardName
    bool inheritProjectAccess
    string generalAccess
    string generalRole
    map collaborators
    array invitedEmails
    int accessRevision
    bool pending
    string deletedAt
  }
  PROJECT_PREFERENCE {
    bool archived
  }
```

## 4. Permission model

### Roles and principals

| Principal | How obtained | Notes |
|---|---|---|
| Owner | `ownerId == auth.uid` on the policy, or private-path ownership | Always passes `live()` even while `pending` (`firestore.rules:10`); stays blocked by `deletedAt` |
| Editor / Viewer / Presentation (invited) | Verified email in `invitedEmails`, role from `collaborators[email].role` | Requires `email_verified` (`firestore.rules:6-9`, `project-access.ts:28-30`) |
| Editor / Viewer / Presentation (link) | `generalAccess == 'anyone_with_link'` plus `generalRole` | Rules need no sign-in for policy reads and legacy policy edits (`firestore.rules:11-14`). Scene uploads need sign-in (`firestore.rules:104`, `128`); the app signs visitors in anonymously. |
| Anonymous Firebase user | `sign_in_provider == 'anonymous'` | Rejected by every managing callable (`project-access.ts:22-27`). `listSharedProjects` allows anonymous callers without owned policies (`project-access.ts:319-374`). |
| Signed-out / "continue locally" | No auth; data owned by `local-user` | Workspace never activates cloud (`apps/whiteboard/src/app.tsx:43-51`) |

`presentation` is the lowest read role. Per ADR 005 it reads the full scene and assets but cannot edit; speaker notes are allowed for presentation and editor roles, not plain viewers (`functions/src/asset-policy.ts:23-38`). ADR 004 named in the brief is **superseded** by ADR 005 (`docs/decisions/005-live-presentation-sharing.md`).

### Role resolution

- **Project:** `policyRole(projectShares)` returns `null` if deleted; `owner` if uid matches; `null` if pending; otherwise the strongest of the invited role and the link role. Server: `functions/src/access-role.ts:10-18`. Client mirror: `sharing-service.ts:81-93`.
- **Board:** `boardRole(boardShare, …, parent)` returns `null` if the board is deleted/inactive/pending (non-owner) or the parent is deleted/pending/owned by someone else. Otherwise it returns `strongest(direct, inherit ? projectRole : null)` (`functions/src/access-role.ts:19-38`). The client computes the same in `getSharedBoardUncoalesced` (`sharing-service.ts:525-536`).
- **Rules** encode the same logic with `readBoard` / `editBoard` (`firestore.rules:18-21`). Rules check a role only at the **read vs edit** level: presentation and viewer both satisfy `readPolicy`.
- **Link sharing:** a board link is `${origin}/boards/{boardId}` (`share-modal.tsx:345`). A project link is `${origin}/?projectId={id}` (`project-actions.tsx:87`). The `/?projectId=` form skips the sign-in gate (`app.tsx:60-66`); `/projects/{id}` does not. Copy only writes the URL to the clipboard and calls no API (`share-modal.tsx:344-355`). Invitations do not send email; the owner must send the link.

### Permissions matrix

Effective role on the board/project. "Link-X" means `anyone_with_link` with role X. "Signed-in" means a non-anonymous Firebase user.

| Action | Owner | Project editor (invited or link, signed-in) | Viewer | Presentation | Anonymous link editor | No grant |
|---|---|---|---|---|---|---|
| See project on home | yes (local) | invited only; link via `?projectId=` | invited only | invited only | via `?projectId=` | no |
| Open / read board scene | yes | yes | yes | yes (presentation UI) | yes | AccessDenied |
| Edit scene | yes | yes | no | no | yes (needs anonymous auth for uploads) | no |
| Rename board | yes (history CAS) | yes (`updateBoardContent`) | no | no | legacy boards only, via `boardShares.boardName` (rule 61-67) | no |
| Delete board | yes | no (owner-only, `project-access.ts:263-275`) | no | no | no | no |
| Share / privacy of a board | yes | no | no | no | no | no |
| Create board in project | yes | yes (`createProjectBoard`) | no (button disabled) | server denies; UI allows (R5) | no (anonymous rejected) | no |
| Rename / share / delete project | yes | **yes**, including link editors (`project-access.ts:184-188`) | no | no | no | no |
| Archive (personal) | yes | yes | yes | yes | no (sign-in required) | — |
| Download project ZIP | yes | yes | yes | yes | — | no |

### How the rules enforce it (line refs in `firestore.rules`)

- **Private namespace:** read/create/update only by `uid == userId`, and only while the private project exists and is not tombstoned, and any `projectShares` is live (`22-27`, `31-50`).
  - Project create must set `ownerId` to self with no `deletedAt` (`33-34`).
  - Project update may change only `name`, `updatedAt`, `revision` (`35-37`).
  - Deletes are always denied (`38`, `49`).
  - Board updates require `active == true` and an unchanged `projectId`, and forbid changing `name`/`scene`/`sceneId` once history/chunked scenes are on (`42-48`).
- **`projectShares`:**
  - `get` if the doc is missing or `readPolicy` (`53`).
  - `list` only for the owner (`54`).
  - No client writes (`55`).
- **`boardShares`:**
  - `get` if the doc is missing or `readBoard` (`58`).
  - Owner-only `list` (`59`).
  - Create and delete are denied (`60`).
  - Editors may update only `scene`, `updatedAt`, `boardName`, and only for legacy / no-history boards (`61-67`).
- **`boardScenes` (scene reads):** `sceneAccess` re-checks that the share's `ownerId`/`projectId` match the scene binding and the private board is active (`78-96`, `111-112`).

## 5. User-visible features

| Feature | Where |
|---|---|
| Home vs project page (`/`, `/?projectId=`, `/projects/$projectId`) | `workspace-home.tsx:34-37`, `apps/whiteboard/src/router.tsx:18-30` |
| Workspace listing: owned local + shared callable + archive prefs, polled every 10 s and on `workspace-changed` | `workspace-home.tsx:82-96`, `workspace-api.ts:660-759` |
| Project grouping with board count, "Last edited", badges (Shared / Shared · Editor / Shared by you), collapsible | `workspace-home.tsx:295-341`, `workspace-filters.tsx:254-290` |
| "Last 7 days" group | `workspace-home.tsx:171-174`, `275-294` |
| Search boards (`/` focuses, Esc blurs) | `workspace-filters.tsx:45-109`, `workspace-home.tsx:443-454` |
| Filters: ownership (All/Owned/Shared), include archived, project checklist with search, reset | `workspace-filters.tsx:110-209`, `workspace-home.tsx:175-188`, `245-274` |
| Sort: latest/oldest/name A–Z/Z–A | `workspace-filters.tsx:10-16`, `210-226`, `workspace-home.tsx:455-460` |
| Empty states (first run with quick-idea chips, project, filtered) | `workspace-empty-state.tsx:9-167`, `workspace-home.tsx:241-243`, `343-371` |
| Create board (pick or create project, defaults to "General") | `create-board-modal.tsx:88-106`, `workspace-home.tsx:131-153`, `workspace-api.ts:818-835` |
| Create board in shared project (callable, owned by project owner) | `workspace-api.ts:820-825`, `project-access.ts:495-555` |
| Rename board (owner via history outbox; shared editor returns `null` and the editor uses `updateBoardContent`) | `workspace-api.ts:865-885` |
| Delete board (owner only; callable tombstone, then local delete) | `board-preview.tsx:240-251`, `delete-board-modal.tsx`, `workspace-api.ts:836-845`, `project-access.ts:288-315` |
| Move board between projects | **Not implemented**: there is no UI or API, and rules pin `projectId` (`firestore.rules:43`) |
| Project menu: Share/Rename/Download/Archive/Delete (managers) or Download/Archive (others) | `project-actions.tsx:11-44`, `workspace-home.tsx:321-329` |
| Rename project | `project-actions.tsx:99-117`, `workspace-api.ts:766-784`, `project-access.ts:194-207` |
| Archive / unarchive (personal, optimistic, rollback) | `workspace-home.tsx:116-130`, `workspace-api.ts:785-801` |
| Delete project (soft; blocks all child links; owner's local boards become read-only "Project deleted") | `project-actions.tsx:108-110`, `workspace-api.ts:802-817`, `54-67`, `project-access.ts:208-252` |
| Board thumbnails: lazy on intersection, SVG cache (200 entries), dark-mode invert, custom bg | `board-preview.tsx:56-193` |
| Sync label per card (Synced / Synced locally / Sync failed / Project deleted / Conflict) | `board-preview.tsx:12-18`, `260` |
| Private badge (board override, restricted, no invitees) | `workspace-api.ts:735-738`, `board-preview.tsx:218-223` |
| Bulk download: formats Excalidraw/SVG/PNG, include-shared (account scope only), progress, cancel, numbered ZIP parts ≤256 MB, manifest, per-board/format failures, retry failed | `download-boards-modal.tsx`, `export-boards.ts:12`, `220-381`, `385-428`; entry points `workspace-home.tsx:384-389`, `apps/whiteboard/src/features/settings/settings-page.tsx:42` |
| Share modal: add email (Viewer by default), change role Viewer/Editor/Present, remove, general Restricted/Anyone, link role, "Via project" rows, "Use project access", Copy Link, Done, help popover | `share-modal.tsx:212-375`, `454-803` |
| Stale-revision handling in Share (refreshes policy on `functions/aborted`) | `share-modal.tsx:189-205`, `project-access.ts:115-127` |
| Access denied, project page | `workspace-home.tsx:198` |
| Access denied, board route (sign in, switch account, go to workspace) | `access-denied.tsx:7-98`; used at `apps/whiteboard/src/routes/board-editor.tsx:3291-3302` |
| Owner offline fallback when the access lookup is transient | `board-loading.ts:2-21` |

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
    WA->>RX: bootstrap, claimLocalProjects(local-user to uid)
    WA->>FS: onSnapshot users/uid/projects, then boards where active==true per project
    FS-->>RX: upsertProject / upsertBoardMetadata (scene pending)
  end
  App->>WA: listWorkspace(projectId?)
  par
    WA->>Fn: includeOwnedPolicies (owned projectShares + boardShares, invited projects)
    WA->>FS: users/uid/projectPreferences
    WA->>RX: bootstrap
  end
  WA-->>App: owned projects (role owner) + shared projects/boards
  App->>App: render groups; BoardPreview lazily getSharedBoard on scroll
```

### Create board

```mermaid
flowchart TD
  A[Create board modal submit] --> B{new project name?}
  B -- yes --> C[workspaceStore.createProject + dirty]
  B -- no project at all --> C2[create 'General']
  C --> D
  C2 --> D
  B -- existing --> D{project.isShared?}
  D -- yes --> E[createProjectBoard callable]
  E --> E1[tx: private board in owner namespace + boardShares]
  E1 --> E2[ensureScene + mirror RTDB]
  E2 --> F[owner: upsert local copy]
  D -- no --> G[workspaceStore.createBoard local-only]
  G --> H[queueSync: project doc, board metadata, ensure scene, history publish]
  H --> I[publishProjectBoard trigger creates boardShares + RTDB mirror]
  F --> J[navigate /boards/id]
  I --> J
```

### Share a board by link or email

```mermaid
sequenceDiagram
  participant UI as ShareModal
  participant SS as sharingService
  participant Fn as manageBoardAccess
  participant FS as boardShares
  participant RT as RTDB boardAccess
  UI->>UI: optimistic config (+inheritProjectAccess:false if board in project)
  UI->>SS: saveShareConfig(config)
  SS->>Fn: action share, policy (no scene), expectedRevision
  Fn->>Fn: caller owns users/uid/projects/pid/boards/bid and is active
  Fn->>FS: tx revision+1, pending:true (stale revision aborts)
  Fn->>RT: mirror blocked projection
  Fn->>FS: tx pending:false if revision unchanged
  Fn->>RT: mirror final projection
  Fn-->>UI: committed policy; Copy Link = clipboard only
```

### Recipient opens a shared link

```mermaid
flowchart TD
  L[/boards/id/] --> S{signed in?}
  S -- no --> AN[anonymous Firebase auth used for collaboration]
  S -- yes --> V[Google user, verified email]
  AN --> G
  V --> G[getDoc boardShares/id]
  G -- permission-denied --> R[restricted -> AccessDenied: Sign in with Google]
  G -- missing --> NF[not-found]
  G -- ok --> P[getDoc projectShares/projectId if any]
  P --> E[effective = strongest direct, inherited]
  E -- null --> R2[AccessDenied: Switch account / Go to workspace]
  E -- presentation --> PV[PresentationView]
  E -- viewer/editor --> SC[sceneService.load + history context + assets]
  SC --> ED[Editor, read-only for viewer]
```

### Delete a project that has boards

```mermaid
sequenceDiagram
  participant UI as ProjectActionModal
  participant WA as workspaceApi
  participant Fn as manageProject delete
  participant FS as Firestore
  UI->>WA: deleteProject(id)
  WA->>WA: owner: flushCloud() twice
  WA->>Fn: manage(id,'delete')
  Fn->>FS: for each private board: create boardShares if missing / set projectId, mirror
  Fn->>FS: mutatePolicy projectShares deletedAt (pending bridge)
  Fn->>FS: users/owner/projects/id deletedAt
  FS-->>WA: projects listener sees deletedAt
  WA->>WA: blockProjectSync -> boards sync-blocked, read-only, retained locally
  Note over FS: rules parentLive/privateParentLive now deny all child board reads and writes
```

### Bulk download

```mermaid
flowchart LR
  M[DownloadBoardsModal] --> EN[enumerate: project via listWorkspace or local inventory; + cloud boards active in true,false; + shared/direct if opted]
  EN --> CAP[capture per board: local doc, private doc, sceneService.load, getSharedBoard, RTDB deltas overlay]
  CAP --> CF{conflict?}
  CF -- yes --> V2[local + cloud variants]
  CF -- no --> MERGE[LWW merge local edits]
  V2 --> R[render serially: JSON / SVG / PNG max 8192]
  MERGE --> R
  R --> P{part > 256MB?}
  P -- yes --> Z[flush ZIP part via fflate + manifest]
  P -- no --> R
  R --> F[failures list -> Retry failed exports]
```

## 7. Invariants and denormalisation

- **`boardShares` exists for every active board.** It is created by `createProjectBoard`, by the `publishProjectBoard` trigger after owner sync (`project-access.ts:558-611`), by project delete (`project-access.ts:210-229`), or by the backfill (`backfill-board-access.ts:10-38`).
- **`boardShares.deletedAt` tracks private `active:false`.** It is set by the trigger (`project-access.ts:574-580`) or by `manageBoardAccess` delete before the private flip (`project-access.ts:288-315`).
- **`boardShares.boardName` mirrors the private/head name.** It is updated by board-history rename/restore (`functions/src/board-history.ts:396`, `675`), but rules also let legacy editors write it directly (`firestore.rules:67`).
- **`projectShares.name` mirrors the private project name** on rename (`project-access.ts:206`).
- **`invitedEmails == keys(collaborators)`.** Emails are lowercased and maps are replaced, never merged (`project-access.ts:36-53`, `129-130`).
- **Private project `deletedAt` and `projectShares.deletedAt` are written in sequence:** policy first, private doc second (`project-access.ts:231-252`). Rules check both (`firestore.rules:22-27`).
- **RTDB projections follow `accessRevision`.** `version = accessRevision*2 + (pending?0:1)` and older versions are ignored (`project-access.ts:57`, `74-79`). Repair triggers re-mirror on every policy write (`project-access.ts:146-151`, `functions/src/index.ts:262`).
- **`boardShares.ownerId`/`projectId` must match the `boardScenes` binding** (`firestore.rules:91-95`). `projectId` is backfilled for legacy shares (`backfill-board-access.ts:40-57`).
- **Local ownership is claimed on sign-in.** `local-user` projects are rewritten to the signed-in uid on activation (`workspace-api.ts:928-929`). Legacy cloud project docs missing `id`/`ownerId` are repaired by `manageProject repair` (`workspace-api.ts:349-352`, `project-access.ts:163-183`).
- **Owner sync never sends the scene payload in board metadata.** Scenes go through `sceneService` / history (`workspace-api.ts:227-265`).
- **Workspace listing is metadata-only.** Remote boards are stored with `cloudScenePending` (`workspace-api.ts:379-391`).

## 8. Cross-area touchpoints

- **Scenes / chunked persistence:** `sceneService.ensure`/`load`/`commit`/`subscribeHead` (`workspace-api.ts:250`, `511`, `971`; `sharing-service.ts:51-78`); rules `boardScenes` (`firestore.rules:77-171`).
- **History:** `history-sync.ts`, `boardHistoryStore` outbox, `updateBoardContent`, `slideNotes`, `boardHistory` callables (`history-sync.ts:224-262`, `26-54`).
- **Assets:** `storeSceneAssets` / `restoreSceneAssets` (`sharing-service.ts:113-120`, `510`); `boardAsset` callable and `asset-policy.ts`.
- **Collaboration / RTDB:** presence (`sharing-service.ts:539-720`), live element deltas used by export (`export-boards.ts:158-187`), `syncBoardAccessToRtdb` repair (`functions/src/index.ts:274-291`), `database.rules.json` consuming the projections.
- **Board editor / chrome:** `board-editor.tsx` resolves access (`1483-1515`), renders `AccessDenied` / `PresentationView`, and hosts `ShareModal`.
- **Settings:** account-wide download (`settings-page.tsx:42`).
- **Storage package:** `RxDbWorkspaceStore` (`packages/storage/src/index.ts:322-520`).
- **MCP:** the agent can list/filter boards by project via the editor (`board-editor.tsx:2438`).

## 9. Observed risks

| # | Risk | Location | Why |
|---|---|---|---|
| R1 | Any signed-in user with a project **link-editor** URL can rename, re-share, or soft-delete the owner's project, and there is no restore path | `functions/src/project-access.ts:184-188`, `208-252`; `workspace-api.ts:48-49` | `canManage` accepts `policyRole === 'editor'` from `generalRole`. Docs confirm this is intended (`projects-and-bulk-download.md:95`), but `PROJECT_DELETED_MESSAGE` promises "Restore the project" and no restore action exists. Rules forbid updates once `deletedAt` is set (`firestore.rules:36`). |
| R2 | Link holders can read every invitee email and the owner email | `firestore.rules:53`, `58`; `sharing-service.ts:469-471`, `527` | `get` returns the whole policy doc, including `collaborators`/`invitedEmails`/`ownerEmail`, to anyone with the link (even unauthenticated). This undoes the redaction in `listSharedProjects` (`project-access.ts:409-420`). |
| R3 | Unauthenticated link-editors can write `boardShares.boardName`/`scene` on legacy boards | `firestore.rules:12-13`, `61-67` | `editPolicy` has no `signedIn()` for the public-editor branch. Security audit item 10 is still partly open. |
| R4 | A pending policy can stay stuck | `functions/src/project-access.ts:130-143` | If the function dies between the two transactions, `pending:true` stays. Triggers only re-mirror and never clear it, so non-owners stay locked out until the next successful mutation. |
| R5 | Projects where the user only has `presentation` are offered as targets for new boards | `workspace-home.tsx:232`, `378` | The filters exclude only `viewer`. `createProjectBoard` rejects the request and the modal swallows the error (`create-board-modal.tsx:101-102`). |
| R6 | Create and delete failures are silent | `create-board-modal.tsx:101-102`, `delete-board-modal.tsx:20-21` | Errors go only to `console.error`; the dialog stays open with no message. |
| R7 | In "continue locally" mode, guests' own projects show as "Shared" and cannot be renamed, shared or deleted; archive throws | `workspace-home.tsx:183`, `313-324`; `workspace-api.ts:787` | The code compares `project.ownerId` (`local-user`) with `user?.uid` (undefined), without the `local-user` fallback that `board-preview.tsx:53` uses. |
| R8 | Board delete fails for local-mode guests | `workspace-api.ts:839-842` | `getFirestoreDb()` is truthy whenever Firebase is configured, so it calls the `manageBoardAccess` callable, which rejects unauthenticated callers. The error is swallowed (R6). |
| R9 | Boards shared directly (not via project) never appear on the home screen | `workspace-api.ts:671` | `projectService.list` is called without `includeDirectBoards`; only export opts in (`export-boards.ts:57`). Docs describe a "Shared board" indicator. |
| R10 | Owned cloud boards discovered on a fresh device show "Empty board" thumbnails | `workspace-api.ts:387-389`; `board-preview.tsx:59-61` | Metadata upsert stores `scene: {elements: []}`, so `board.scene` is truthy and the lazy fetch never runs. |
| R11 | Wrong relative dates | `workspace-home.tsx:473-475`, `board-preview.tsx:266-272` | Anything at least 24 h old shows "yesterday", even if it is months old. |
| R12 | Home polling cost | `workspace-home.tsx:87`; `project-access.ts:346-361`, `386-446`, `448-460` | Every 10 s per tab: two owned-policy collection scans plus a sequential per-shared-project board query and `getAll`, with N+1 `getAll` for direct boards. Thumbnails call the full `getSharedBoard` (scene chunks + history context) per visible card. |
| R13 | Race in project delete | `functions/src/project-access.ts:211-227` | Check-then-`create` on `boardShares` outside a transaction can throw `ALREADY_EXISTS` if `publishProjectBoard` registers the same board concurrently, which aborts the delete. Retry works. |
| R14 | The backfill copies the full legacy `scene` into `boardShares` | `functions/src/backfill-board-access.ts:26` | This exposes the drawing via a plain policy `get`, risks the 1 MiB / index-entry limits (no exemption in `firestore.indexes.json`), and bypasses the chunked scene model. |
| R15 | Owners cannot create boards in a *shared* project while offline | `workspace-api.ts:820-825` | Always uses the callable. This contradicts "Offline creations remain local pending publication" (`projects-and-bulk-download.md:127`). |
| R16 | Sharing a never-synced project fails | `project-actions.tsx:88-96`; `project-access.ts:189-192` | Project share calls `manageProject` without `flushCloud`; the server requires the private project doc. Rename does flush (`workspace-api.ts:778-779`). Docs claim the first share flushes and publishes boards in batches of eight (`projects-architecture.md:121`, `159`); that code is gone. |
| R17 | Email case mismatch | `firestore.rules:7-8` vs `project-access.ts:29`, `sharing-service.ts:88` | Functions/client lowercase the token email; rules compare it raw. A mixed-case verified email passes callables but fails rules reads. |
| R18 | Presentation recipients get the full menu "Download", producing editable `.excalidraw` files | `project-actions.tsx:29` | Accepted by ADR 005 (full scene exposure), but worth a deliberate decision. |
| R19 | Dead or unused paths | `project-access.ts:277-290` (`capabilities`, `private`, `inherit` unused by client); `firestore.rules:68-75` (Firestore `activeSessions`/`history` subcollections) | Extra surface to maintain. |
| R20 | Filter list includes archived projects while they are hidden | `workspace-filters.tsx:36-39` vs `workspace-home.tsx:181` | Selecting one yields "No matching projects". |
| R21 | `createProjectBoard` is not idempotent | `project-service.ts:68-69` | A new UUID per call means a retried network failure can create duplicate boards. |

### Doc and code disagreements

- `docs/features/sharing-boards-and-projects.md` is a pre-implementation design:
  - It describes signed invitation tokens, `BoardMember`, editors sharing boards, and "no anonymous links".
  - The code has none of these: no invitation tokens or emails, board sharing is owner-only, and public links are allowed.
- `docs/features/projects-architecture.md:71` says `boardShares` "also contains the shared scene". Current boards use `boardScenes` chunks; only legacy and backfilled docs carry `scene`.
- `docs/features/board-sharing-permissions.md` / `.csv` model only Viewer/Editor and omit `presentation`.
- `docs/research/sharing-flow-audit-2026-10-09.md` describes rules that deny owners during `pending`. Current rules let owners through (`firestore.rules:10`).
- `docs/security-audit-2026-10-02.md` items 1, 2, 3, 6, 7 and 8 are fixed in code:
  - owner-only `list`;
  - collaborator maps replaced, not merged;
  - pipe-delimited RTDB emails;
  - no client `boardShares` create;
  - delete tombstones the share;
  - `email_verified` required.
- Item 10 (unauthenticated public-editor writes) is partly open (R3).
- The brief cites ADR 004; it is superseded by ADR 005.
