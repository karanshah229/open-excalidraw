# Deployed rules and functions on real dev (2026-11-27)

The deployed security rules, callables and triggers of the new core were checked on the real dev project `open-excalidraw-dev-2`. Two critical bugs were found; everything else behaves as designed.

- **Critical, security:** any signed-in user can take over another user's never-shared project id and gain read and write access to every board in it (F1).
- **Critical, functional:** clients cannot read or write any scene object or image in Storage. Real Cloud Storage rules may read at most two Firestore documents per evaluation, and the v2 Storage rules read five (F2; also found by another agent, fix in progress).

Every check acts through the Firebase JS client SDK (the same deployed rules and callables the browser hits). The Admin SDK was used only to read results, upload objects that the client upload would normally create (blocked by F2), and seed legacy (v1) data. Only `coretest-` users and their boards were used; anonymous actors are deleted at the end of each run. Nothing was deployed and no settings were changed.

## Results at a glance

| Suite | Checks | As expected | Unexpected allow | Unexpected deny | Other |
|---|---|---|---|---|---|
| `security-dev.mjs` (access matrix, revocation, tokens, squatting) | 746 | 690 | 10 | 37 | 9 |
| `server-dev.mjs` (inventory, callables, triggers, retention, deletion, migration) | 137 | 136 | 0 | 0 | 1 |

How the failures break down:

- **Unexpected allows (10).** 8 are F1. The other 2 were test bugs on the owner's own row (the "foreign" uid was the owner's own uid); fixed in the suite since.
- **Unexpected denies (37) and other (9).** 33 + 7 are F2: every Storage read, upload, `getDownloadURL` and missing-file check is denied for every role. The other 4 + 2 are F1 side effects: the victim loses their own access, and the attacker changed the victim's head.
- **Server (1).** Board deletion leaves all content in place (F3).

## Findings

| ID | Severity | Finding |
|---|---|---|
| F1 | Critical | Project-id squatting gives a stranger read and write access to another user's boards, and lets them lock the owner out |
| F2 | Critical (functional) | Storage rules exceed the two-document cross-service limit, so all client Storage access is denied |
| F3 | Low (retention) | Deleting a board or project removes access but never its content |
| F4 | Low | `image/*` uploads include `image/svg+xml` |
| F5 | Info | `projectShares/{id}` reads of a missing document are allowed to anyone |

### Status (2026-11-28)

| ID | Status | Where |
|---|---|---|
| F1 | Fixed in two steps. Access: since e625b70 a project policy applies to a board only when the board owner owns it (Firestore, RTDB, Storage, functions). Management: since backlog item 2, a server-written claim registry decides who owns a project id, so the residual squat below is closed too | `functions/src/v2/project-claims.ts`, `functions/src/project-access.ts` (`manageProject`, `createProjectBoard`), `firestore.rules` (`projectClaims`) |
| F2 | Fixed in e625b70 (`storageAccess/{boardId}`) | `functions/src/v2/storage-access.ts` |
| F3 | Track A (deletion purge) | |
| F4 | Kept SVG, narrowed everything else (see below) | `storage.rules` (`imageType`) |
| F5 | Accepted (info). A stricter rule was deployed and reverted on 2026-11-28 (see below) | `firestore.rules` |

**Residual F1 squat (closed).** After e625b70, `manageProject` still let a stranger publish the policy of a project id that no board used yet; the real owner then got "Only the project owner can manage this project" on share and delete. Now:

- `projectClaims/{projectId}` = `{ownerId, projectId, source, claimedAt}`. Only Cloud Functions write it; clients can neither read nor write it.
- **First owner wins.** The trigger `claimProjectOnCreate` (on `users/{uid}/projects/{projectId}` create) claims the id for that owner. An id becomes public only after this document exists: board documents require their live parent project, and board ids and project ids are disclosed through `boardShares`, created after that.
- `manageProject` (share, rename, delete) requires the caller to hold the claim. `createProjectBoard` requires the policy owner to hold it.
- If the trigger has not run yet, or the project predates claims, these callables claim on first use, but only when the claim is unambiguous: the caller's private project exists, no `projectShares` document owned by someone else exists, and no other owner's `boardShares` or `sceneHeads` use the id.
- A `projectShares` document owned by someone other than the claim owner (a squatter policy published before claims existed) is replaced on the owner's next manage call. Its access revision keeps increasing, so the RTDB mirror accepts the new policy.
- `manageBoardAccess` does not require the claim. A board policy only covers its owner's own board, and the case below must keep working.
- Claims are never moved or removed by functions. A deleted project keeps its claim, so nobody else can reuse the id.
- **Backfill.** `scripts/v2/backfill-project-claims.mjs` (dry run by default, `--apply`, production guard) claims every existing id. The winner is the owner whose private project document was created first. Contested ids are reported for review. Run it with `--apply` **before** deploying the functions, so no lazy claim lands on an ambiguous legacy id first, and once more after the deploy.

**When the id leaked before the owner created the project.** The attacker's document is first, so the attacker wins the claim. The owner's boards are unaffected: access rules ignore foreign project policies. The owner can still share boards one by one. The owner cannot share, rename or delete the project ("Only the project owner can manage this project"). This requires the owner's random UUID to leak from their device before the project syncs. The fix is an operator reassignment (edit the claim) or moving the boards to a new project.

**F4 decision.** SVG stays allowed. Excalidraw inserts and pastes SVG images (`IMAGE_MIME_TYPES`), and the client uploads `file.mimeType`, so blocking SVG would make every inserted SVG fail to upload: the image would be missing for collaborators and after a reload. The stored script cannot reach the app:

- the app never renders a stored image from the Storage origin: it fetches the bytes (`getBytes`) and shows them through a data URL in an `<img>` or the canvas, where SVG scripts do not run;
- opening an object URL directly runs on `firebasestorage.googleapis.com`, not the app's origin.

The rule now accepts exactly Excalidraw's image types (svg, png, jpeg, gif, webp, bmp, x-icon, avif, jfif) instead of `image/.*`. Optional further hardening needs a client change in `firebase-cloud-backend.ts`: upload SVG with `Content-Disposition: attachment`, then require it in the rule.

**F5 decision (revised 2026-11-28).** A rule allowing a missing `projectShares/{id}` only to the owner of a private project with that id was deployed to dev and reverted the same day. On real Firebase, a non-owner's read of a missing policy under that rule never settled. The Firestore SDK holds every listener's updates until all its targets are consistent, so the presentation audience page stopped receiving live head updates, with no error. This was reproduced and isolated on dev: the old rule gave updates in 4/4 runs, the stricter rule in 0/4, both measured 2 minutes after deploy. The finding stays accepted (info): anyone can learn whether a project has a policy. With project claims this knowledge cannot be used to squat. `boardShares` / `boardShareViews` keep the same pattern by design. Lesson: rules changes must be checked against live listeners on real Firebase, not only one-shot reads.

### F1: project-id squatting (critical)

**Steps.** All of these were observed on dev through the deployed rules and callables (`security-dev.mjs --only=squat`).

1. A stranger reads `boardShareViews/{board}` of any link-shared board. Its `projectId` field gives the victim's project id `Q`.
2. The stranger creates `users/{stranger}/projects/Q` with `ownerId: stranger`. The rules allow any project id (`firestore.rules:33`).
3. The stranger calls `manageProject {projectId: Q, action: 'share', policy: {generalAccess: 'anyone_with_link', generalRole: 'editor'}}`. **Allowed.** The function computes `ownerId = projectShares.ownerId ?? caller` (`functions/src/project-access.ts:286-291`). With no `projectShares/Q`, the caller becomes the owner of the victim's project policy.
4. On a board in `Q` that the victim never shared, the stranger can now:
   - read the head and the versions;
   - CAS-write the head (revision 1 → 2 observed);
   - read the share view;
   - write live-room elements in RTDB.

   Anonymous users can read the head too.
5. The victim's own `renameBoardV2` and `slideNotes` are now **denied**. The functions do check that the project owner equals the board owner (`functions/src/access-role.ts` `boardRole`), so they refuse everyone, the owner included.
6. The stranger calls `manageProject delete` on `Q`. **Allowed.** Afterwards the victim cannot read their own board metadata or head, and link viewers of the victim's boards in `Q` lose access. `privateParentLive` and `parentLive` now use the attacker's tombstone.

**Root cause.** Inheritance trusts `projectShares/{projectId}` without checking that the project policy's owner is the board's owner:

- `readBoard` / `editBoard` / `parentLive` in `firestore.rules:15-27` and `storage.rules:12-17`;
- every `projectAccess` branch in `database.rules.json`.

On top of that, `manageProject` lets anyone create the global policy for a project id they merely put in their own namespace.

**Fix.**

- **Rules:** inherit only when `project(data).ownerId == data.ownerId`, in Firestore, Storage and the RTDB `projectAccess` expressions (`projectAccess.ownerId === boardAccess.ownerId`). `privateParentLive` should ignore a `projectShares` document owned by someone else.
- **`manageProject`:** refuse to create `projectShares/{id}` when a `boardShares` or `sceneHeads` document already names that project id with a different owner. Better still, key project policies by owner or generate project ids on the server.
- Reported to the coordinator during the run; the fix is being folded into the rules change. The `squat` section of the suite verifies it.

**Not affected.** Board-id collisions are safe. A stranger who creates their own board document with a victim's board id gets no policy change (`publishProjectBoard` keeps the victim's `boardShares`). `manageBoardAccess` and `migrateBoardToV2` through that collision are denied.

### F2: Storage rules exceed the cross-service limit (critical, functional)

Cloud Storage rules may access at most two Firestore documents per evaluation (Firebase docs, "Create Cloud Storage Security Rules conditions with Firestore data"). `v2CanAccess` (`storage.rules:35-56`) reads five: `sceneHeads`, the private project, the private board, `boardShares` and `projectShares`. The emulator does not enforce the limit, so the emulator suites pass.

On dev, every client Storage call is denied for every role, owner included:

- scene object read and upload;
- image read, upload and `getDownloadURL`;
- `getMetadata` of a missing file on a board with a head.

The only rule that still works is the one-document path: a missing-file check on a board without a head returns not-found.

The deployed rules are byte-identical to the repo, and the Storage service agent has `roles/firebaserules.firestoreServiceAgent` (both checked read-only). The app therefore cannot save or open any board on real infrastructure. The size, content-type and immutability checks of the Storage rules could not be verified live until this is fixed.

**Fix (in progress by the coordinator).** Evaluate Storage access from at most two documents. One option is a server-maintained per-board access document that denormalizes the binding, the live flags and the merged board-plus-project grants, as the RTDB `boardAccess` mirror already does.

### F3: deletion does not purge content (low, retention)

Board deletion (`manageBoardAccess delete`) revokes access at once (head, room and callables are denied for owner and editor). After 60 s, all of the following are still present:

- `sceneHeads/{id}` and 2 versions;
- 3 Storage objects;
- the speaker notes;
- the RTDB room records;
- `boardShares` (soft-deleted).

Project deletion behaves the same way. No trigger removes the content, and `cleanupV2Scenes` keeps walking deleted boards' heads forever (open question 7 in [v2-backend.md](v2-backend.md#open-questions)). This is acceptable as a soft delete, but there is no purge path, which means storage cost and retention exposure.

### F4 and F5 (low and info)

Decisions and fixes (2026-11-28): see [Status](#status-2026-11-28).

- **F4.** `storage.rules:91` accepts `image/.*`, so editors can store `image/svg+xml` with script. Served from `firebasestorage.googleapis.com`, it cannot reach the app's origin, so the impact is low. Consider an allowlist (png, jpeg, gif, webp).
- **F5.** `allow get: if !exists(projectShares/{id}) || owner` lets anyone learn whether a project has a policy.
- **Not a bug.** `boardShareViews.projectId` is public to every reader by design, but it is the information F1 needs.

## Access matrix (Firestore and RTDB)

Actors and their expected roles:

| Board | Actor | Role |
|---|---|---|
| A (project P) | owner | owner |
| A | invited editor | editor |
| A | invited viewer | viewer |
| A | invited presenter | presentation |
| A | project editor (via P) | editor |
| A | project viewer (via P) | viewer |
| A | signed-in stranger | none |
| A | anonymous stranger | none |
| A | link viewer of another board | none |
| A | revoked invitee | none |
| N (P, inheritance off) | project editor | none |
| N | project viewer | none |
| LE (link editor) | anonymous | editor |
| LV (link viewer) | anonymous | viewer |

Every actor ran the same resources on their board (713 matrix rows in total). All Firestore and RTDB rows matched the role, apart from the two owner test bugs.

| Resource | Rule observed |
|---|---|
| `sceneHeads` | Read by readers. CAS next revision only by owner and editors. Stale revision, revision jump, foreign `ownerId`, reason `migrate`, another board's object path and delete are denied for everyone |
| `versions` | Listed by readers. Create, rename (`label`) and delete are denied for everyone |
| `slideNotes/*` | Direct read and write denied for everyone (callable only) |
| `boardShares`, `projectShares` | Readable by the owner only. Writes denied for everyone |
| `boardShareViews` and members | Views readable by readers. A member record is readable only by that email and the owner |
| `users/{owner}/…` | Owner only (read, rename, create) |
| Other users' trees | Denied for everyone |
| RTDB room | Readers join, read sessions and elements, and write presence for their own session. Only owner and editors may set `canEdit: true` and write elements. A back-dated `joinedAt`, a session for another uid, the room root, and `boardAccess` / `projectAccess` read or write are denied for everyone |
| Revocation | Removing an invitee takes effect as soon as `manageBoardAccess` returns (3.1 s). The next head read, sessions read and stale-session update are all denied |
| Head create (board without a head) | Editor at revision 1 is allowed (by design; the app uses `migrateBoardToV2`). Stranger (claiming the owner or self), link viewer, revision 2, foreign owner and `lastCheckpointAt` are denied |

## Download-token revocation (#11)

Tokens were minted with Admin (the stand-in for a reader's `getDownloadURL`, which F2 blocks). Each token URL worked without auth before the policy change, and the trigger then removed `firebaseStorageDownloadTokens`.

| Access change | Callable returned | Old URL returns 403 after |
|---|---|---|
| Invitee removed from board A | 1.0 s | 3.4 s |
| Link sharing turned off (LV) | 0.9 s | 3.3 s |
| Project viewer removed (P → board A) | 0.9 s | 5.5 s |
| Role downgrade editor → viewer | — | URL still works after 15 s (correct: read access kept) |

## Callables

Authorization, all as expected:

| Callable | Allowed | Denied |
|---|---|---|
| `listSharedProjects` | anonymous `{}` (empty result) | anonymous `includeOwnedPolicies` |
| `manageProject` rename, share, delete | owner | project editor, stranger, anonymous |
| `manageBoardAccess` | owner | board editor, project editor, stranger, anonymous |
| `createProjectBoard` | project owner, project editor | project viewer, board-only editor, stranger, anonymous |
| `renameBoardV2` | owner, editor, project editor | viewer, presenter, project viewer, stranger, anonymous |
| `slideNotes` write | editor | viewer, presenter, stranger, anonymous |
| `slideNotes` list | owner, editor, presenter, project editor | viewer, project viewer, stranger, anonymous (viewers get no notes by design) |
| `migrateBoardToV2` | owner, editor, viewer, presenter | stranger, anonymous |

- **`listSharedProjects` contents:** a project editor gets no share policy or invitee emails, a stranger who names the project gets nothing, and a direct invitee sees "Shared boards" instead of the private project name.
- **`createProjectBoard` with an existing board id:** `already-exists`.
- **Validation:** the 600-character rename, the oversized note, bad ids and unknown actions all return `invalid-argument`; a stale note revision returns `conflict: true`.
- **Error hygiene:** the SDK errors plus 9 raw HTTP probes (wrong types, `$gt` objects, null data, no auth, malformed JSON) return a typed status and a short message. There were no stack traces, paths or internal names; malformed JSON gets Google's plain 400 page.

Latency in ms (dev, `us-central1`, from a Windows client in India):

| Callable | First call | Warm median | Warm max |
|---|---|---|---|
| `listSharedProjects` | 338 | 413 | 451 |
| `slideNotes` list | 444 | 385 | 392 |
| `renameBoardV2` | 400 | 424 | 442 |
| `migrateBoardToV2` (existing head) | 464 | 378 | 417 |
| `manageBoardAccess` capabilities | 299 | 344 | 416 |
| `createProjectBoard` | 711 | 531 | 719 |
| `migrateBoardToV2` (new board, first head) | 792 | 1285 | 1364 |

No cold start was observed: instances were already warm from setup and the concurrent agents. A fresh-instance cold start was not measurable without redeploying.

## Triggers

**`checkpointSceneHead`**, all as designed:

- An edit after migration keeps the migrated object as `versions/1` (`keptBecause: migrated`). The version appears in 1.6 s, with `expiresAt = createdAt + 30 days` exactly.
- A quick re-edit deletes the previous object within 0.6 s and creates no version.
- A named save appears as a version with its label and `expiresAt: null` within 1.5 s. The object before it is kept (30-day expiry), and so is the named object after the next edit.
- The version speaker-note snapshot is served by `slideNotes version`.
- A project viewer lists versions through the rules.

**`publishProjectBoard`:** private metadata write → `boardShares` in 0.3–0.9 s.

**Retention and room cleanup** were not triggered on dev: `cleanupV2Scenes` would walk every board in dev. The deployed library code (`functions/lib/v2/cleanup-board.js`) was run locally with Admin credentials on one test board at now + 31 days. It took 15 s and did exactly what it should:

- deleted the two expired automatic versions and their objects;
- kept the named version and the head object;
- deleted one orphan scene object and one orphan image;
- in the room, removed the record the head contains, kept a newer record and removed stale presence.

## Inventory

| Item | State |
|---|---|
| Deployed functions | 16, all in `us-central1`. They are exactly the exports of `functions/src/index.ts` and `functions/src/v2/index.ts`; none missing, none stale |
| TTL `receipts.expiresAt` | `ACTIVE` (matches `firestore.indexes.json`) |
| TTL `versions.expiresAt` | none; collection and collection-group indexes `READY`. This matches the repo: expiry is done by `cleanupV2Scenes`, not Firestore TTL |
| `cleanupV2Scenes` scheduler job | `ENABLED`, every 24 hours, no `lastAttemptTime` yet (status code -1: not yet run) |

## Legacy migration on real infrastructure

**Seed** (Admin, owner `coretest-`):

- a chunked v1 board with 3,000 elements (2,997 rectangles + 3 images), 6 revisions over 10 days, a named version with notes, and current notes. 259 chunks; seeding took 105 s;
- a small chunked board;
- an embedded (never-chunked) board with 201 elements and a data-URL image.

**Results**, all passed:

- **No client head over legacy content:** owner and editor are denied on both the chunked and the embedded board (`v2NoLegacyContent`).
- **Refused migrations:** stranger and anonymous are denied and no head is created.
- **Concurrent migration:** editor and viewer migrated at the same time (15.9 s and 17.7 s). Both succeeded, exactly one reports `migrated: true`, both return the same head, and no orphan objects are left (6 scene objects = head + 5 versions).
- **Idempotent:** the owner's re-call returns the same head with `migrated: false`.
- **Head:** revision 6, `reason: migrate`, bound to the owner and project. 3,000 elements byte-equal (canonical JSON) to the legacy head. The appState keeps the persisted subset only; the file metadata has no `storagePath` or `dataURL`.
- **Images:** all 3 copied byte-equal (2 from the legacy asset root, 1 from a data URL).
- **Versions:** 5 versions; each one's content, `createdAt` and expiry equal the legacy revision. The named version keeps its label and has no expiry.
- **Notes:** current notes and the named version's notes migrated. The legacy documents are untouched.
- **Owner, viewer, editor:** the owner migrated the small chunked board (2.5 s, 1 version). A viewer migrated the embedded board (2.8 s, image copied, elements equal). An editor then CAS-edited it.

## Re-running

```sh
node tests/v2-dev/security-dev.mjs                  # matrix, revocation, tokens, squatting (~12 min)
node tests/v2-dev/security-dev.mjs --only=squat     # F1 only
node tests/v2-dev/server-dev.mjs                    # inventory, callables, triggers, retention, deletion, migration (~10 min)
node tests/v2-dev/server-dev.mjs --only=migration
node tests/v2-dev/dev-env.mjs cleanup               # orchestrator, once every agent is done
```

Results are printed and written as JSON to `$V2_DEV_RESULTS` (default `<tmp>/v2-dev-results`). The shared helpers are in `tests/v2-dev/security-kit.mjs`.
