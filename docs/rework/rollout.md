# Production rollout runbook: old core → new core

How to move production (`open-excalidraw-b2ab4`) from the old board core to the new one (ADR 008, branch `rework/simple-core`). The sequence comes from what was done on dev (`open-excalidraw-dev-2`) on 2026-11-27, with the bugs found there fixed and the order corrected.

**Nothing in this file has been run against production.** Each step says whether it was verified on dev:

- **Verified on dev**: the same command ran on dev and gave the expected result.
- **Verified on dev, different order or form**: the command ran on dev, but not in this position or not in exactly this form. The reason is given.
- **Not yet verified**: never run anywhere real.

Rules for every command below:

- Every command names the project with `--project` (or `GCLOUD_PROJECT` where a script has no flag; see step 6). Never rely on `.firebaserc`: its default is dev, and production is one alias away.
- Every operator script refuses `open-excalidraw-b2ab4` unless `--i-understand-production` is also given. Scripts are dry runs unless `--apply` is given.
- Run from the repository root at the release commit, in Git Bash. PowerShell equivalents are given where environment variables are set.

```sh
P=open-excalidraw-b2ab4      # production
D=open-excalidraw-dev-2      # dev, for the rehearsal
STAMP=$(date -u +%Y%m%d-%H%M)
```

## Overview

The old functions, rules and client cannot run beside the new ones: the functions deploy deletes the old callables. So the switch is a **maintenance window**: old clients stop working at step 5, and the new client goes live at step 11. The owner is the only production user, so the window is whenever the owner chooses, with no user notice (decision 1 below). Dev went through the same steps in one window, without a staged path.

```mermaid
flowchart TD
  subgraph Before["Before the window (read-only)"]
    A0[0 Preconditions] --> A1[1 Rehearse on dev at the release commit] --> A2[2 Production dry runs]
  end
  subgraph Window["Maintenance window"]
    B3[3 Backups] --> B4[4 Project claims, pass 1] --> B5[5 Functions --force]
    B5 --> B6[6 Share-view backfill] --> B4b[7 Project claims, pass 2] --> B7[8 storageAccess backfill]
    B7 --> B8[9 Rules + indexes] --> B9[10 migrate-all dry run, then apply] --> B10[11 Hosting]
  end
  subgraph After["After the window"]
    C11[12 Download-token revocation] --> C12[13 Purge stays off] --> C13[14 Post-deploy checks]
  end
  Before --> Window --> After
```

| # | Step | Writes to production | Reversible | Status |
|---|---|---|---|---|
| 0 | Preconditions | no | — | partly verified on dev |
| 1 | Rehearse on dev | no | — | not yet verified at the final commit |
| 2 | Production dry runs | no | — | not yet verified (scripts verified on dev) |
| 3 | Backups | backup bucket only | — | not yet verified |
| 4 | Project-claims backfill, pass 1 | `projectClaims/*` (new) | yes (additive) | not yet verified |
| 5 | Functions, deleting the old ones | yes | yes, by redeploying old functions | verified on dev |
| 6 | Share-view backfill | `boardShareViews`, `projectShareViews` (new) | yes (additive) | verified on dev |
| 7 | Project-claims backfill, pass 2 | `projectClaims/*` | yes (additive) | not yet verified |
| 8 | storageAccess backfill | `storageAccess/*` (new) | yes (additive) | verified on dev, different order |
| 9 | Firestore, RTDB, Storage rules and indexes | yes | yes, by redeploying old rules | verified on dev |
| 10 | Migrate every board | `sceneHeads`, versions, `boards/{id}/scenes`, `boards/{id}/files` (new) | yes (additive; legacy data untouched) | verified on dev |
| 11 | Hosting | yes | yes (hosting rollback) | done on production 2026-12-22 |
| 12 | One-off download-token revocation | object metadata | no (but harmless) | not yet verified (emulator-tested) |
| 13 | Purge job stays off (`V2_PURGE_ENABLED` unset) | no | — | switch emulator-tested |
| 14 | Post-deploy checks | no | — | — |

## Owner decisions (2026-11-28)

| # | Decision | Effect on this runbook |
|---|---|---|
| 1 | **Maintenance window**: not needed in practice. The owner is the only production user, so the switch happens whenever the owner chooses. No user notice. | Steps 3–11 run back to back at a time the owner picks; the user messages are dropped (step 2, [While old clients are still open](#while-old-clients-are-still-open)). |
| 2 | **Purge**: off on production (confirmed 2027-01-01: the owner keeps deleted boards, perhaps for later analysis; they cost almost nothing to store). On for dev since 2027-01-01. | `purgeDeletedV2Boards` is deployed but does nothing unless `V2_PURGE_ENABLED=true` is in `functions/.env.open-excalidraw-b2ab4`, which it is not. Step 13: enable later only on the owner's word, after reviewing the step 2 dry-run list. |
| 3 | **App Check**: rehearse on dev first. | A precondition (step 0): the owner registers a reCAPTCHA key for dev in the console, dev is deployed with enforcement on, `pnpm test:dev` passes (after fixing anything it finds), then production. |
| 4 | **Regions**: keep production's (`asia-south1` Firestore triggers, `asia-southeast1` callables and schedules). | No multi-region test on dev; regions are verified only during the switch (step 5). The client's `VITE_FIREBASE_SYNC_ACCESS_FUNCTION_REGION` (`asia-southeast1`) matches `SYNC_ACCESS_FUNCTION_REGION`. |
| 5 | **Backup bucket**: a new bucket in the same location as production Firestore, named `<project>-backups`. | Step 3 has the commands. |
| 6 | **Share-view backfill**: views-only. | Step 6 runs `--views-only`, now the script's only mode. |

## 0. Preconditions

Status: verified on dev (2026-11-27), except where noted.

| Need | Check | Expected |
|---|---|---|
| Release commit checked out, clean tree | `git status --short` | no output |
| Node 22, pnpm 10 | `node -v; pnpm -v` | `v22.x`, `10.x` |
| Dependencies | `pnpm install --frozen-lockfile` | exits 0 |
| Built `functions/lib` (every script and the functions deploy use it) | `pnpm --filter @agentic-whiteboard/functions build && git status --short functions/lib` | exits 0; `functions/lib` matches the commit (no diff) |
| Firebase CLI | `pnpm exec firebase --version` | 15.x |
| CLI signed in as an account that can deploy to production (Owner, or Firebase Admin + Cloud Functions Admin + Service Account User) | `pnpm exec firebase projects:list` | lists `open-excalidraw-b2ab4` |
| Application Default Credentials (operator scripts) | `gcloud auth application-default login`, then `gcloud auth application-default print-access-token >/dev/null && echo ok` | `ok` (never print the token) |
| **App Check rehearsed on dev** (decision 3) | step 1, App Check rehearsal | `pnpm test:dev` passed with enforcement on. Done 2026-12-22 (below). |
| Backup permissions (step 3): `roles/datastore.importExportAdmin` on the project, write access to the backup bucket | `gcloud projects get-iam-policy $P --flatten=bindings --filter="bindings.members:$(gcloud config get-value account)" --format="value(bindings.role)"` | includes the role, or Owner. Not yet verified. |
| Production function params | `functions/.env.open-excalidraw-b2ab4` exists (git-ignored) and sets `FIRESTORE_FUNCTION_REGION`, `SYNC_ACCESS_FUNCTION_REGION`, `ASSET_ENFORCE_APP_CHECK`, and does **not** set `V2_PURGE_ENABLED` (decision 2) | present. It still sets `RTDB_FUNCTION_REGION` and `SCENE_TOMBSTONE_COMPACTION_ENABLED`, which nothing reads any more (harmless). |
| Production web config | `apps/whiteboard/.env.production` exists (git-ignored) and contains `VITE_FIREBASE_PROJECT_ID=open-excalidraw-b2ab4` | present |
| Java 21+ (only for the emulator suites in step 1, not for deploys) | `JAVA_HOME="C:/Program Files/Android/Android Studio/jbr"`, its `bin` first on PATH, `JAVA_TOOL_OPTIONS` unset | `java -version` shows 21 |
| Record what production runs now | `pnpm exec firebase functions:list --project $P > prod-functions-before-$STAMP.txt`; note the commit production was deployed from (`main`, `fcddd8b` at the time of writing) and the current hosting release (console: Hosting → Release history) | saved; needed for every rollback below |

## 1. Rehearse on dev at the release commit

Status: verified 2026-12-22. Dev runs the release code (functions at `aa36bc7`, server code unchanged since; hosting at `1f87d75`) with App Check enforced on the callables: `V2_DEV_APP_CHECK=1 pnpm test:dev` passed (server 142/142, browser end-to-end 25/25, security 975/975); emulator suites all phases at `a82a757`; chaos sync stress 20 clean runs in a row (proof-report.md).

Deploy the release commit to dev with exactly the commands of steps 5–11 (`--project $D`, no production flag), then:

```sh
pnpm test:dev                                  # E2E 20/20, security ~760/760, server 136/136 on 2026-11-27
node tests/v2-backend/run.mjs                  # emulator suites (take the emulator lock first)
```

Expected: every suite passes, as on 2026-11-27 ([PROGRESS.md](PROGRESS.md)).

**App Check rehearsal (required, decision 3).** Production enforces App Check on `migrateBoardToV2`, `renameBoardV2` and `slideNotes`. Before production:

1. The owner registers a reCAPTCHA Enterprise key for dev in the console (domains `localhost` and `open-excalidraw-dev-2.web.app`) and puts it in `apps/whiteboard/.env.development`.
2. Set `ASSET_ENFORCE_APP_CHECK=true` in `functions/.env.open-excalidraw-dev-2` and redeploy the dev functions.
3. Run `pnpm test:dev`, fix whatever fails, and open and rename an old board from the hosted dev app.
4. Only then continue with production.

Done 2026-12-22, with the owner's go-ahead: the App Check and reCAPTCHA Enterprise APIs enabled on dev; a reCAPTCHA Enterprise site key (domains `localhost`, `127.0.0.1`, `open-excalidraw-dev-2.web.app`, `open-excalidraw-dev-2.firebaseapp.com`) registered as the web app's App Check provider; a debug token registered for local tests; both in `apps/whiteboard/.env.development` (`VITE_RECAPTCHA_SITE_KEY`, `VITE_FIREBASE_APPCHECK_DEBUG_TOKEN`); `ASSET_ENFORCE_APP_CHECK=true` in `functions/.env.open-excalidraw-dev-2`. Node test clients send tokens with `V2_DEV_APP_CHECK=1` (the debug token exchanged, as the web SDK does; the Admin SDK's `createToken` is refused for this app). Checked: a signed-in callable without a token answers 401, with one it reaches its own checks. Not checked: the hosted dev site's reCAPTCHA path with a signed-in user (needs the owner's Google sign-in).

## 2. Production dry runs (read-only)

Status: not yet verified against production. Each script was verified on dev or on the emulators, as noted.

Run these a day or two before the window and again at its start. They size the window and show what the apply steps will do. They only read.

```sh
node scripts/v2/migrate-all.mjs --project $P --i-understand-production --include-embedded --report migrate-dry-$STAMP.json
node scripts/v2/backfill-project-claims.mjs --project $P --i-understand-production
node scripts/v2/purge-deleted.mjs --project $P --i-understand-production --report purge-dry-$STAMP.json
node scripts/v2/revoke-all-download-tokens.mjs --project $P --i-understand-production --report tokens-dry-$STAMP.json
```

| Script | Expected output | Look for |
|---|---|---|
| `migrate-all` (verified on dev) | `[migrate-all] bucket=open-excalidraw-b2ab4.firebasestorage.app`, one `would-migrate` line per board, `summary {"would-migrate":N,...}` | N sizes step 10. Old health-check boards (`scene_maintenance_canary_*`) failed on dev and may fail here; that is expected. |
| `backfill-project-claims` (emulator-tested; track B) | one line per project id, a JSON total | contested ids (more than one owner). Review them before step 4. |
| `purge-deleted` (emulator-tested; track A) | `would-purge` / `in-grace` / `live` lines, `summary` | the would-purge list is what an enabled purge would delete, permanently. Nothing is purged on production (step 13); keep the report for the owner's later review. |
| `revoke-all-download-tokens` (emulator-tested) | `would-revoke <board> objects=a/b tokens=n` lines, `summary {...}` | none in particular; it sizes step 12 |

`backfill-storage-access.mjs` and the share-view backfill have no dry run. They are additive and idempotent.

No message to users (decision 1). Before step 3 the owner waits until each open board shows it is saved, then closes it.

## 3. Backups (start of the window)

Status: not yet verified. Dev was migrated without a backup; only an emulator export of test boards exists.

The backup bucket is new and lives in the same location as production Firestore (decision 5). Create it once, before the window. Read the location first (console: Firestore → Database), then set `LOCATION` to exactly what was printed:

```sh
gcloud firestore databases describe --database='(default)' --project=$P --format='value(locationId)'
LOCATION=<locationId printed above>          # copy it; do not guess
gcloud storage buckets create gs://$P-backups --project=$P --location=$LOCATION --uniform-bucket-level-access --public-access-prevention
```

Then, at the start of the window:

```sh
BACKUP=gs://$P-backups/rollout-$STAMP
gcloud firestore export $BACKUP/firestore --project=$P
gcloud storage cp --recursive "gs://$P.firebasestorage.app/*" $BACKUP/storage/ --project=$P
pnpm exec firebase database:get / --project $P --output rtdb-$STAMP.json
pnpm exec firebase functions:list --project $P > prod-functions-before-$STAMP.txt
```

Verify:

- `gcloud firestore operations list --project=$P --filter="metadata.outputUriPrefix:$BACKUP"` shows the export as `SUCCESSFUL`.
- `gcloud storage du --summarize "gs://$P.firebasestorage.app"` and `gcloud storage du --summarize $BACKUP/storage` agree.
- `rtdb-$STAMP.json` is non-empty valid JSON: `node -e "JSON.parse(require('fs').readFileSync('rtdb-$STAMP.json','utf8'));console.log('ok')"`.

Rules need no backup: the old ones are in git at the production commit.

## 4. Project-claims backfill, pass 1 (before the functions)

Status: not yet verified on dev (the script is new, from track B).

The new functions enforce `projectClaims/{projectId}` and claim lazily. Claiming legacy ids first means no lazy claim goes to the wrong owner.

```sh
node scripts/v2/backfill-project-claims.mjs --project $P --i-understand-production --apply
```

- **Expected:** one line per project id and a JSON total with no `failed`. Contested ids are listed, not changed.
- **Verify:** run it again without `--apply`. Every id should now be reported as already claimed.
- **Rollback:** none needed. The old functions ignore `projectClaims`, and clients can neither read nor write it.

## 5. Functions, deleting the old ones

Status: verified on dev (16 new functions deployed, the 38 old ones deleted; later deploys added `refreshProjectStorageAccessOnProjectWrite`). The release adds `claimProjectOnCreate` and `purgeDeletedV2Boards` (tracks A and B), which were not yet on dev when this was written.

**From this step on, old clients cannot save, open or share boards.** Their callables no longer exist.

```sh
pnpm --filter @agentic-whiteboard/functions build
export FUNCTIONS_DISCOVERY_TIMEOUT=90   # on this Windows machine discovery takes over the 10 s default
pnpm exec firebase deploy --only functions --project $P --force
```

`--force` deletes, without prompting, every deployed function that is not in the source (the old v1 callables, triggers and schedules).

- **Expected:** `Loaded environment variables from functions\.env.open-excalidraw-b2ab4`; a `Successful create/update operation` line for each function; `Successful delete operation` for each old one; `Deploy complete!`.
- **Verify:** `pnpm exec firebase functions:list --project $P`. It should list exactly the exports of `functions/src/index.ts` and `functions/src/v2/index.ts` (19 at the time of writing). Firestore triggers are in `asia-south1`; callables and schedules in `asia-southeast1`. Nothing from `prod-functions-before-*.txt` is left that is not exported.
- **Rollback:** check out the production commit in a separate worktree (`git worktree add ../oe-prod <commit>`), copy `functions/.env.open-excalidraw-b2ab4` into it, `pnpm install --frozen-lockfile`, `pnpm --filter @agentic-whiteboard/functions build`, then `pnpm exec firebase deploy --only functions --project $P --force` from there. This recreates the old functions and deletes the new ones (about 10 minutes). Also roll back rules (step 9) and hosting (step 11) if they were deployed. Edits users made in the new core after step 11 exist only in `sceneHeads`, which the old core does not read, so a rollback after users start editing loses those edits from the old app's point of view. Restore by re-running the migration later, not by deleting anything.

## 6. Share-view backfill

Status: verified on dev (103 boards, 2 projects).

`functions/lib/backfill-board-access.js` takes the project from `GCLOUD_PROJECT` (it refuses to run when unset) and refuses production without `--i-understand-production`. Views-only is its only mode (decision 6): it refuses to run without `--views-only`; the old full mode (registering legacy private boards in `boardShares`) was removed.

```sh
GCLOUD_PROJECT=$P GOOGLE_CLOUD_PROJECT=$P node functions/lib/backfill-board-access.js --views-only --i-understand-production
# PowerShell: $env:GCLOUD_PROJECT='open-excalidraw-b2ab4'; $env:GOOGLE_CLOUD_PROJECT=$env:GCLOUD_PROJECT; node functions/lib/backfill-board-access.js --views-only --i-understand-production
```

- **Expected:** `Synced share views for <n> boards and <m> projects`, exit 0.
- **Verify:** run it again. The counts are the same and nothing is rewritten (unchanged documents are skipped).
- **Rollback:** none needed (additive views).

## 7. Project-claims backfill, pass 2

Status: not yet verified.

This claims projects created between pass 1 and the functions deploy.

```sh
node scripts/v2/backfill-project-claims.mjs --project $P --i-understand-production --apply
```

Expected and rollback: as in step 4.

## 8. storageAccess backfill

Status: verified on dev, different order. Dev ran it after deploying the Storage rules (140 boards). In between, boards opened "View only". Running it before the rules avoids that.

```sh
node scripts/v2/backfill-storage-access.mjs --project $P --i-understand-production
```

- **Expected:** `[backfill-storage-access] project=open-excalidraw-b2ab4 boards=<n> failed=0 {"live":a,"notLive":b,"removed":c}`, exit 0.
- **Verify:** re-run gives the same counts with `failed=0`. Spot-check a shared board: `storageAccess/<boardId>` exists in the console.
- **Rollback:** none needed. The documents are ignored by the old rules.

## 9. Firestore, RTDB and Storage rules, and indexes

Status: verified on dev (rules released; 7 old indexes deleted; TTL on `receipts.expiresAt`).

```sh
pnpm exec firebase deploy --only firestore,database,storage --project $P --force
```

`--force` deletes, without prompting, the composite indexes that are no longer in `firestore.indexes.json`.

- **Expected:** `rules file firestore.rules compiled successfully`; `rules file storage.rules compiled successfully`; `rules syntax for database open-excalidraw-b2ab4-default-rtdb is valid`; three `released` lines; `Deploy complete!`.
- **Verify:**
  - `pnpm exec firebase firestore:indexes --project $P` matches `firestore.indexes.json`.
  - The TTL on `receipts.expiresAt` shows as `ACTIVE`, or as `CREATING` for a while: console → Firestore → TTL.
  - No permission prompt for cross-service Storage rules. Production's old Storage rules already read Firestore, so the Storage service agent already has the role.
- **Rollback:** from the production-commit worktree (step 5): `pnpm exec firebase deploy --only firestore,database,storage --project $P --force`. This restores the old rules and recreates the old indexes. Index builds take minutes to hours.

## 10. Migrate every board

Status: verified on dev. 2026-12-22: `verify-boards` found three migration faults on dev, fixed in `5239df3` (line and arrow points kept in v1's Firestore nested-array encoding on boards whose scene lived on the board documents, so the board drew nothing; lists with every index set but out of order restacked; share-only boards not found by `migrate-all`); the fixed code gives the old drawing on all five affected dev boards (read-only check). Production dry run 2026-12-22: 22 boards would migrate; `verify-boards` before migrating: 51 boards, 20 with a drawing (all readable by the v1 load path), 31 empty. Earlier: `migrate-all --include-embedded --apply` migrated 76 boards and copied 39 images, with 0 missing. 3 failures were old `scene_maintenance_canary_*` health-check boards. The bucket default was fixed in `6728acd` (`.firebasestorage.app`).

Old clients can no longer write the legacy store (step 5), so the migrated content is final. Uncommitted live edits that an old client still holds in the legacy RTDB room are not migrated. That is why the window message asks users to close boards once they show as saved.

```sh
node scripts/v2/migrate-all.mjs --project $P --i-understand-production --include-embedded --report migrate-dry2-$STAMP.json
node scripts/v2/migrate-all.mjs --project $P --i-understand-production --include-embedded --apply --report migrate-apply-$STAMP.json
```

For a large project, use batches: `--apply --limit 500`, then `--start-after <nextCursor>`.

- **Expected:** one `migrated <board> revision=… versions=… files=… missingFiles=0` line per board, then `summary {"migrated":N,"already-v2":…}`. Exit 0, or exit 1 with only known failures (canary boards).
- **Verify:** run the dry run again. It should report no `would-migrate`, only `already-v2` and the known failures. Investigate any `missingFiles>0` in the report (images the old store had already lost).
- **Verify the drawings** (read-only, before hosting so nobody has edited yet): `node scripts/v2/verify-boards.mjs --project $P --i-understand-production --database-url https://open-excalidraw-b2ab4-default-rtdb.asia-southeast1.firebasedatabase.app --out verify-$STAMP` (production's RTDB is in `asia-southeast1`; with the default URL the run hangs after a region warning). It derives each board's old drawing from the v1 load path (ported from `fcddd8b`, not from the migration), the new one with the client's `readHeadScene`, compares elements, order, background and image bytes, and pixel-diffs both renderings (Chrome needed; `--no-render` skips that). Expected: every board `same` (or `empty`, `v2-only`, `old-unopenable` for corrupt canaries); exit 0. A `differs` board has PNGs in `verify-$STAMP/png`; a `not-migrated` board was missed by `migrate-all` (since `5239df3` it also walks `boardShares` documents with an embedded scene, which it used to miss). The report is `verify-$STAMP/report.json` (ids, counts and hashes only).
- **Rollback:** none needed. The migration only adds documents and objects; legacy data is never written. Boards missed here are migrated lazily when first opened (`migrateBoardToV2`, 1.4–2 s per board).

## 11. Hosting

Status: verified on dev. Dev hosting serves `8c2c85c` (deployed 2026-11-30 with the format 3 rules); see the dev hosting deploy below.

```sh
grep -qx "VITE_FIREBASE_PROJECT_ID=$P" apps/whiteboard/.env.production && echo "env ok"
pnpm --filter @agentic-whiteboard/whiteboard build          # tsc -b && vite build (mode production → .env.production)
pnpm exec firebase deploy --only hosting --project $P
```

- **Expected:** `env ok`; Vite prints `✓ built in …`; `hosting[open-excalidraw-b2ab4]: release complete`; `Deploy complete!`.
- **Verify:**
  - `curl -s https://open-excalidraw-b2ab4.web.app/ | grep -o 'assets/index-[^"]*\.js'` prints the same file name as `grep -o 'assets/index-[^"]*\.js' apps/whiteboard/dist/index.html`.
  - Then a manual smoke test in a fresh browser profile:
    1. Sign in.
    2. Open an old board: the content matches and history lists its migrated versions.
    3. Edit and reload: the edit is kept.
    4. Share the board with a second account and open it there.
    5. Add an image.
    6. Present.
    7. Rename.
  - The browser console shows no App Check or `permission-denied` errors.
- `index.html` is served with `Cache-Control: no-cache`, so a reload picks up the new app. Tabs left open keep the old bundle until reloaded.
- **Rollback:** console → Hosting → Release history → previous release → Rollback. Or build and deploy hosting from the production-commit worktree. Rolling hosting back alone does not help: the old client needs the old functions and rules too (steps 5 and 9).

## 12. One-off download-token revocation

Status: not yet verified on a real project. `scripts/v2/revoke-all-download-tokens.mjs` is tested on the emulators (`tests/v2-backend/revoke-all-tokens-script.test.mjs`: the dry run changes nothing, `--apply` makes every old token URL return 403, a re-run is harmless, owners keep their rule-checked reads). The triggers it reuses are verified on dev (security matrix, download-token revocation).

Download tokens minted before step 5 bypass the rules until the board's sharing next narrows. Neither the old nor the new client uses token URLs, so revoking them does not affect anyone with access.

```sh
node scripts/v2/revoke-all-download-tokens.mjs --project $P --i-understand-production --report tokens-dry2-$STAMP.json
node scripts/v2/revoke-all-download-tokens.mjs --project $P --i-understand-production --apply --report tokens-apply-$STAMP.json
```

- **Expected:** `revoked <board> objects=… tokens=…` lines, then `summary {"boards":…,"revokedTokens":…,"failed":0}`, exit 0.
- **Verify:**
  - Run the dry run again. It should report `"tokens":0`, apart from a few tokens minted since by rule-checked metadata reads.
  - Production removes the token metadata key, which the emulator does not model, so check one object by hand ([final-report.md](final-report.md#deploy-order)). **Before** `--apply`: Storage console → `boards/<id>/files/<file>` → copy the access-token URL. **After** `--apply`: open it in a signed-out window. It must not return the image (403).
- **Scope:** objects under `boards/` only, which includes legacy `boards/{id}/assets/*`. Legacy `users/{uid}/assets/*` images are covered by `tests/image-token-migration.py --project $P --i-understand-production` (audit; `--apply` also needs `ALLOW_PRODUCTION_WRITES=I_UNDERSTAND`), until the legacy data purge removes them.
- **Rollback:** not possible, and not needed. Removed tokens cannot be restored, and nothing uses them.

## 13. Purge job stays off on production

Status: the switch is emulator-tested (`tests/v2-backend/purge-deleted.test.mjs`, scheduled purge switch); the purge itself is emulator-tested and verified on dev with grace 0.

`purgeDeletedV2Boards` is deployed in step 5 and runs every 24 hours in `asia-southeast1`, but it purges only where `functions/.env.<projectId>` sets `V2_PURGE_ENABLED=true` (decision 2). `functions/.env.open-excalidraw-b2ab4` does not, so each run logs `v2-purge-disabled` and does nothing; deleted boards keep their (revoked) content until the owner decides.

- **Verify:** `grep -c '^V2_PURGE_ENABLED=true' functions/.env.open-excalidraw-b2ab4` prints `0` before step 5. After the first daily run, `pnpm exec firebase functions:log --project $P --only purgeDeletedV2Boards` shows `v2-purge-disabled`, and `system/v2DeletedPurge` is not written.
- **Enable later, only on the owner's word**, after the owner has reviewed the would-purge list of a fresh dry run (`node scripts/v2/purge-deleted.mjs --project $P --i-understand-production --report purge-dry-<date>.json`) and a backup newer than that list exists (step 3). Then add `V2_PURGE_ENABLED=true` to `functions/.env.open-excalidraw-b2ab4` and run `pnpm exec firebase deploy --only functions:purgeDeletedV2Boards --project $P`. The first run deletes, **irreversibly** except from a backup, the content of every board and project deleted more than 30 days ago; afterwards `system/v2DeletedPurge` holds `lastRunAt` and `lastSummary`.
- **One board by hand** (also only on the owner's word): `node scripts/v2/purge-deleted.mjs --project $P --i-understand-production --board <id> --apply`.

## 14. Post-deploy checks

| Check | Command or place | Expected |
|---|---|---|
| Functions match the source | `pnpm exec firebase functions:list --project $P` | exactly the exports; regions as in step 5 |
| No function errors | `pnpm exec firebase functions:log --project $P` (first hour, then daily) | no repeated errors from `checkpointSceneHead`, `migrateBoardToV2`, `mirrorBoardAccessToRtdb`, `revoke*`, `refreshProjectStorageAccessOnProjectWrite`, `claimProjectOnCreate` |
| Schedules exist | `gcloud scheduler jobs list --project=$P --location=asia-southeast1` | `cleanupV2Scenes` and `purgeDeletedV2Boards` ENABLED; the purge logs `v2-purge-disabled` (step 13) |
| TTL policy | console → Firestore → TTL | `receipts.expiresAt` ACTIVE |
| No board left unmigrated | `migrate-all` dry run (step 10) | no `would-migrate` |
| Same drawing in both cores | `verify-boards` (step 10) | no `differs`, `not-migrated` or `error` |
| Token revocation | step 12 re-run | `"tokens":0` (± fresh rule-checked mints) |
| Smoke test | step 11 list, plus an anonymous link-share visitor and a project-shared editor | all work |
| Old tabs | reload any tab opened before the window | the new app loads |
| Dev clean-up | dev only | remove the personal `roles/iam.serviceAccountTokenCreator` grant on dev's `firebase-adminsdk-fbsvc` once CI runs `pnpm test:dev` with a service-account key (below) |

**Done on production 2027-01-01, on the owner's word: delete the v1 data.** This cannot be undone and ends the rollback to v1. Dev still has its v1 data, and some dev boards have no v2 head, so the last step below waits for dev.

1. Take a fresh backup (step 3) and confirm that the Firestore export is SUCCESSFUL.
2. Run `verify-boards` (step 10): no `differs`, `not-migrated` or `error`. It needs the v1 data, so this is its last possible run.
3. Dry run: `node scripts/v2/purge-legacy.mjs --project $P --i-understand-production --database-url <RTDB URL> --report legacy-dry-<date>.json`. The summary must say `"kept":0`. It covers `boardScenes/**`, the embedded `scene` fields, `boardShares/*/history`, `*/assets/*`, `boardAssetLocations`, `system/boardHistory*` and the RTDB roots `boards`, `presence`, `activeSessions` and `system`.
4. The same command with `--apply`, then the dry run again: it must report `"boards":0`.
5. In a separate change, delete the migration code and `v2NoLegacyContent` ([v2-backend.md](v2-backend.md#phase-3-server-v1-backend-deleted)).

## While old clients are still open

| From | Old tab (old bundle) | New tab |
|---|---|---|
| Step 5 (functions) | Saves fail (callables gone), opening an unopened board fails, sharing fails. Edits stay in the tab and are lost on close. | not served yet |
| Step 9 (rules) | Cannot read boards or the legacy room at all | not served yet |
| Step 11 (hosting) | Unchanged until reload; a reload loads the new app | works |

No user messages are needed (decision 1): the owner closes boards before step 3 and reloads open tabs after step 11.

## Dev hosting deploy

Deployed 2026-11-30 from a frozen worktree at `8c2c85c`, in one command with the Firestore rules (`firebase deploy --only hosting,firestore:rules`), because the format 3 rules deny the previous bundle's head writes. Checks: dev project id in the bundle, no production id, no test hooks, served `index-*.js` matches the build, the hosted app loads with no console errors.

| Item | Value |
|---|---|
| Hosting config | `firebase.json` → `hosting.public = apps/whiteboard/dist`, SPA rewrite to `/index.html`, `Cache-Control: no-cache, must-revalidate` on everything |
| Mode | `development`: Vite then loads `apps/whiteboard/.env.development` (dev project, `us-central1`, no reCAPTCHA key). `vite build --mode development` still produces a minified production bundle (`NODE_ENV=production`, `import.meta.env.DEV === false`). The plain `pnpm build` uses mode `production` and `.env.production`, which would point the dev site at the production project. |
| Site | the default site `open-excalidraw-dev-2` (`https://open-excalidraw-dev-2.web.app`); confirm with `pnpm exec firebase hosting:sites:list --project open-excalidraw-dev-2` |

```sh
D=open-excalidraw-dev-2
grep -qx "VITE_FIREBASE_PROJECT_ID=$D" apps/whiteboard/.env.development && echo "env ok"
pnpm --filter @agentic-whiteboard/whiteboard exec tsc -b
pnpm --filter @agentic-whiteboard/whiteboard exec vite build --mode development
grep -l "$D" apps/whiteboard/dist/assets/*.js              # lists index-*.js and workspace-api-*.js: dev config is baked in
grep -l "open-excalidraw-b2ab4" apps/whiteboard/dist/assets/*.js || echo "no production id in the bundle"
pnpm exec firebase deploy --only hosting --project $D
curl -s https://$D.web.app/ | grep -o 'assets/index-[^"]*\.js'   # same name as in apps/whiteboard/dist/index.html
```

Run it from a tree where no other build or test writes `apps/whiteboard/dist` at the same time: `test:slides:prod` and `test:e2e:metadata` build into it.

- **Checked locally (2026-11-28):** see [the build check](#build-check-2026-11-28) below.
- **After deploying:**
  - Open `https://open-excalidraw-dev-2.web.app`, sign in, open a board and edit it.
  - Google sign-in needs the `web.app` domain among Auth's authorized domains (it is there by default).
  - `pnpm test:dev` keeps using the local Vite server, so it does not test the hosted bundle.
- **Rollback:** console → Hosting → Release history → previous release → Rollback.

### Build check (2026-11-28)

The build was run from a clean export of `HEAD` (`68cc1f7`, via `git archive`) in a temp directory, with its own `pnpm install`, so the shared tree's `apps/whiteboard/dist` was not touched (its timestamp is unchanged). The command was `tsc -b && vite build --mode development --outDir <temp>`.

| Check | Result |
|---|---|
| `tsc -b`, `vite build --mode development` | exit 0, `✓ built in 24.9 s` (warnings only: ineffective dynamic imports) |
| Output | 12 MB, `index.html` + 172 JS chunks + fonts and icons |
| Dev project id in the bundle | in `index-*.js` and `workspace-api-*.js` |
| Production project id in the bundle | none |
| Functions region baked in | `us-central1` (matches dev's `SYNC_ACCESS_FUNCTION_REGION`) |
| Test hooks (`__excalidrawAPI`) | absent (production bundle) |

Re-run it at the commit the orchestrator deploys. Work from other tracks that is still uncommitted was not part of this build.

## CI for `pnpm test:dev`

Workflow: [.github/workflows/test-dev.yml](../../.github/workflows/test-dev.yml).

- **Triggers:** manual (`workflow_dispatch`, with optional `suites` and `extra` inputs), and a 02:30 UTC nightly. The nightly runs only when the repository **variable** `TEST_DEV_NIGHTLY` is `true`, so it is off by default.
- **Concurrency:** runs are serial, because cleanup deletes every `coretest-` user on dev. Never run it while someone runs `pnpm test:dev` locally.

Repository secrets (Settings → Secrets and variables → Actions). Nothing is created by this change.

| Secret | Contents |
|---|---|
| `DEV_FIREBASE_SA_KEY` | JSON key of the service account the suites run as. The workflow writes it to a temp file and sets `GOOGLE_APPLICATION_CREDENTIALS` |
| `DEV_WHITEBOARD_ENV` | The full text of `apps/whiteboard/.env.development`. The workflow refuses it unless `VITE_FIREBASE_PROJECT_ID=open-excalidraw-dev-2` |

**Which service account.** `tests/v2-dev/dev-env.mjs` initializes the Admin SDK with `applicationDefault()` and `serviceAccountId: firebase-adminsdk-fbsvc@open-excalidraw-dev-2.iam.gserviceaccount.com`. Custom tokens are therefore signed through the IAM `signBlob` API *as that service account*. A local key is never used to sign, even when the credential is a key file.

- **Recommended:** a key of `firebase-adminsdk-fbsvc@open-excalidraw-dev-2` itself. Firebase gives that account the Firebase Admin SDK Administrator Service Agent role and Service Account Token Creator on the project by default. Custom-token signing then works with the account itself, and no personal account needs `roles/iam.serviceAccountTokenCreator`. Remove the personal grant afterwards.
- **Least privilege:** a dedicated account, e.g. `ci-test-dev@open-excalidraw-dev-2.iam.gserviceaccount.com`, with these roles on `open-excalidraw-dev-2`. The roles are derived from what the suites call; they are not yet verified by a CI run.

| Role | Used for |
|---|---|
| `roles/iam.serviceAccountTokenCreator` on `firebase-adminsdk-fbsvc@open-excalidraw-dev-2` (resource-level, not project-level) | signing test users' custom tokens |
| `roles/firebaseauth.admin` | creating, listing and deleting `coretest-` users |
| `roles/datastore.user` | Admin Firestore reads and writes (oracle, seeding, cleanup) |
| `roles/storage.objectAdmin` on bucket `open-excalidraw-dev-2.firebasestorage.app` | Admin Storage objects, including token metadata |
| `roles/firebasedatabase.admin` | Admin RTDB (rooms, access mirrors, cleanup) |
| `roles/cloudfunctions.viewer` and `roles/firebase.viewer` | the server suite's inventory check (`firebase functions:list`) |
| `roles/cloudscheduler.viewer` | the inventory check of the `cleanupV2Scenes` job |
| `roles/datastore.viewer` (only if the TTL inventory check returns 403) | reading `fields/expiresAt` TTL config |

Every suite refuses any project but `open-excalidraw-dev-2`. Even so, give this account no role on `open-excalidraw-b2ab4`.

## Verification log

| Date | What | Result |
|---|---|---|
| 2026-11-27 | Dev: functions (`--force`), share-view backfill, rules and indexes, `migrate-all --include-embedded --apply`, storageAccess backfill (after the Storage rules), then the real-Firebase suites | see [PROGRESS.md](PROGRESS.md) |
| 2026-11-28 | `scripts/v2/revoke-all-download-tokens.mjs` on the emulators (`node tests/v2-backend/run.mjs --only=revoke-all --skip-e2e`) | 2/2 pass |
| 2026-11-28 | Dev hosting build (`vite build --mode development`) from a clean `HEAD` export into a temp dir | passes; dev config only (see above) |
| 2026-11-28 | `tests/fonts.test.mjs` (now the `fonts` stage of `tests/run-all-tests.mjs` and the CI `local-and-images` job; production bundle built into a temp dir) | passed on a clean `HEAD` export. It failed in 3 other runs on the loaded machine, each at a different point before the changed part: a Vite reload caused by another track's edit; an empty board after reload; a 180 s CDP timeout. It looks timing-sensitive; watch it in CI |
| 2026-11-28 | `tests/image-token-migration.py` production guard: an offline check with credentials and network stubbed | refuses `open-excalidraw-b2ab4` without `--i-understand-production`; `--apply` still also needs `ALLOW_PRODUCTION_WRITES` |
| 2026-12-22 | Dev: App Check rehearsal (enforcement on), `V2_DEV_APP_CHECK=1 pnpm test:dev`; emulator suites, all phases | server 142/142, end-to-end 25/25, security 975/975; emulators all phases |
| 2026-12-22 | **Production switch** from `main` at `5a500d8` (merged locally; not pushed): step 0 checks; step 3 backups (Firestore export SUCCESSFUL, Storage copied 1,612,217 bytes on both sides, RTDB 2.3 MB JSON; `gs://open-excalidraw-b2ab4-backups/rollout-20261222-0831`); step 4 claims (23 claimed); step 5 functions (12 created, 8 updated, 29 old deleted; 20 functions, regions as planned); step 6 share views (19 boards); step 7 claims pass 2 (23 already); step 8 storageAccess (51 boards, 0 failed); step 9 rules and indexes (7 old indexes deleted); step 10 migrate-all (22 migrated, 0 failed, 0 missing files; re-run: 22 already-v2); step 11 hosting (`index-Bh4Ja0jf.js` served); step 12 tokens (0 to revoke, no apply); step 13 purge off; step 14 schedules ENABLED, TTL CREATING, 0 function errors | all passed |
| 2026-12-22 | Production: `verify-boards` (old drawing from the v1 load path vs the new client's, with renders) | 22 `same` (2,945 elements, 7 images, 0 pixels different), 29 `empty`, 0 differs; again after opening every board in the app: unchanged |
| 2026-12-22 | Production: every board opened in the deployed app as the owner | 18 draw and are editable, 2 with only deleted content are blank (as the old data), 2 deleted boards refuse access (correct); no console errors. An owner's rename is a Firestore write, not `renameBoardV2` (editors only) |
| 2026-12-22 | Production App Check from the app | the app's callable requests verify `"app":"VALID","auth":"VALID"` in the function logs (production key, enforced functions use the same check); a board renamed and renamed back; a test board created (opens with no errors) and deleted (inactive, kept while the purge is off) |
| 2026-12-23 | Production: first runs of the daily jobs (03:07 UTC) | both schedules ran with no error code; `cleanupV2Scenes` ran cleanly; `purgeDeletedV2Boards` logged `v2-purge-disabled` and purged nothing; `system/v2DeletedPurge` absent; `verify-boards`: 22 `same`, 30 `empty` (the deleted App Check test board is the extra empty one) |
| 2027-01-01 | Production, read-only, before deleting anything: fresh backup `predelete-20270101` (Firestore export SUCCESSFUL, Storage 3,306,385 bytes on both sides, RTDB JSON); `verify-boards`; dry runs of `purge-deleted` and `purge-legacy` | 22 `same`, 30 `empty`, 0 differs; 2 deleted boards past the 30 days; v1 data on 51 boards (13 document trees, 52 embedded scenes, 12 images), 0 kept |
| 2027-01-01 | Dev: hosting deployed from `5eb581c`; `V2_DEV_APP_CHECK=1` server and security suites | server 142/142, security 975/975 |
| 2027-01-01 | CI: all 8 jobs green on `main` at `3ae8270` | first fully green run. One slides failure (a preview not refreshed, run 53079308442) was not reproduced in 72 local repeats; `slides.e2e.mjs` now prints the preview state when it fails |
| 2027-01-01 | Production: hosting deployed from `3ae8270` | `index-6A_uM0TC.js` served as built; signed out, a local board keeps a drawn shape after a reload; App Check token issued in Chrome; the signed-in flow was not tested |
| 2027-01-01 | Production: **v1 data deleted** (`purge-legacy --apply`) after a fresh `verify-boards` (22 `same`, 30 `empty`) and a check that all 12 v1 images exist byte for byte in v2 | 51 boards purged, 0 kept, 0 failed; the next dry run reports `"boards":0`. All 23 v2 scenes match their `sha256`. Backup: `predelete-20270101` |
| 2027-01-01 | Dev: `V2_PURGE_ENABLED=true`, `purgeDeletedV2Boards` deployed and run once | 6 boards and 2 projects purged, 0 failures; nothing left to purge |
