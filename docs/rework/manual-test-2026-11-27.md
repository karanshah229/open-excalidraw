# Manual feature test and real-v1 migration test (2026-11-27)

The new core was tested by hand in a browser against local Firebase emulators (`demo-*` projects only), with several users in separate tabs, and every board created by the real old app was migrated and compared with what the old app showed. Five bugs were found and fixed (`8193e95`, `3292b12`); everything listed below works after the fixes.

## How it was run

- App: `vite --mode v2` on 127.0.0.1:5190 against `v2.firebase.json` emulators (9900–9999).
- Users: each user in its own browser origin (`127.0.0.1`, `editor.localhost`, `guest.localhost`, …) so sign-ins are separate. Sign-in used the emulator's Google provider through `signInWithCredential`; the Google popup itself cannot run in the test browser.
- Old boards: 16 boards created through the real v1 app at `aa5fa0b` on its own emulators, exported, then imported into the v2 emulators (the deploy situation: new code, old data). Ground truth (`serializeAsJSON` from the v1 editor, image ids, notes, history) was captured from the v1 app. Comparison script: `.system_generated/manual/compare-v1.mjs`; data in `.system_generated/v1-seed-export` and `.system_generated/v1-seed-truth` (git-ignored); the v1 seeding tooling is in the agent worktree under `.claude/worktrees/agent-ac71367ce8fb49000/.seed/`.

## Bugs found and fixed

| Bug | Effect | Fix |
|---|---|---|
| Owner renames never reached the share policy | Collaborators saw the old board name, even after reload (regression from Phase 3, which removed v1's client write) | `8193e95`: `publishProjectBoard` carries the private board's name into the policy; open editors pick it up live |
| New policies named the owner "Owner" | Share dialogs and collaborators showed a placeholder | `8193e95`: owner's display name on create; sharing refreshes it |
| History "Current version" preview cached across opens | After a restore, the preview still showed deleted shapes; previews drew the live selection; a new board's first version read "Imported from the previous storage" | `8193e95` |
| "Make a copy" used the first visible project | A viewer's copy went to the shared project and failed silently (403); pre-existing in v1 | `8193e95`: uses a project the viewer owns, or creates one |
| A failed migration opened an old board empty | A 3,000-element v1 board showed 0 elements and "synced" after one aborted Storage upload during migration (data stayed safe in the legacy store; rules refuse a client head over it) | `3292b12`: retry once, then "Could not load board" with Retry |

## Feature results

| Area | Checked | Result |
|---|---|---|
| Shell | Sign-in (credential), local-only mode, settings (theme, MCP status, account) | Pass |
| Workspace | Create board and project, search and `/` shortcut, filters, sorting, thumbnails, project rename, board delete, project delete | Pass |
| Editor | All drawing tools, autosave, reload, board info popover, rename, image drop and cloud hydration on another user's device, `.excalidraw` import and one-step undo, Library | Pass |
| Sharing | Invite with Viewer, Editor and Present roles, link sharing for an anonymous visitor, project sharing and inheritance, live role upgrade, live link revoke, live project delete | Pass |
| Collaboration | Live shapes both ways, named cursors and selections, presence avatars, offline edit merged with a concurrent online edit | Pass (offline simulated by cutting Firestore and RTDB) |
| History | List, preview, restore (reaches the other user live) | Pass after the preview fix |
| Slides | Create, duplicate (copies notes), notes saved to the cloud, slideshow, presenter page | Pass; presenter-view popup not testable (popups blocked in the test browser) |
| Export | All three formats for all boards, including a board with a cloud image | Pass (called through `exportBoards`; no file saved) |
| MCP | Real MCP server over stdio: connect to the open board, read canvas, add elements, find, slides, list boards; edit saved to the head | Pass |

## Old (v1) boards after migration

All 16 boards, opened as their owner, match the v1 app element for element (ids, positions, text): Shapes (60, every element type), Big board (3,000, five v1 chunks), Images (PNG/JPEG/GIF/SVG/WEBP, all bytes load), History, Slides deck (notes per slide match), Team boards A/B, Link, Present (notes match), Collab, Editor-made, Renamed (new name kept), Archived-project board, Fonts (21 elements across bundled and system fonts). The soft-deleted board and the board in a deleted project show "You need access", as in v1.

Access on migrated boards matches v1: the editor edits the team and collab boards; the viewer gets the team board read-only, is refused on a private board, and edits the link board through the link; the presenter gets the presentation page; a non-presenter is refused on the present board.

**History is thinned on migration (by design).** v1 lists showed 5–29 entries per board; about half were "offline-import" entries held only in that browser's local store, which the server cannot see. Of the cloud entries, migration keeps one per 5 minutes of activity (`listLegacyVersionCandidates`, the same rule new versions use), so boards edited within a few minutes keep about 2 versions. Named versions are always kept; v1 had no way to name a version.

## Not covered by hand

- Google sign-in popup and presenter-view popup (blocked by the test browser).
- The 10-editor live cap and the leave-page warning (covered by the E2E suites).
- A real network cut (simulated instead; the E2E `offline` scenario uses one).

## Seen but not changed

- Thumbnails and history previews label slides "Frame" (pre-existing).
- The Slides panel closes after drawing a slide (pre-existing).
- Boards shared directly with someone do not appear in their workspace; only shared projects do (same in v1).
- The old app's "board stuck on Loading after a same-tab reload" was not reproduced in the new app (three quick reloads loaded every time).

Suites after the fixes: unit wire 24/24, client 40/40, v2-backend 50 + all phases, regression 27/27, projects 36/36 (one timing flake on the first run), v2-wire E2E 20/20.
