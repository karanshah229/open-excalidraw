# Real-Firebase core suites (dev project)

These suites test the board core against the real dev project (`open-excalidraw-dev-2`), not the emulators. The emulators missed several real problems:

- Cloud Storage rules may read at most two Firestore documents.
- `getDocFromServer` can answer from an active listener.
- Trigger and network timing differ on real Firebase.

They are plain Node scripts using Puppeteer, the Firebase SDKs and the Admin SDK, so running them needs no LLM. Every entry point refuses any project other than dev.

## Run

```powershell
pnpm test:dev
```

This runs the browser E2E, the security matrix and the server checks in parallel, in about 10–12 minutes. It then prints a summary, deletes the test data and exits non-zero on any failure. Logs and JSON results go to `.system_generated/v2-dev-runs/<timestamp>/`.

| Option | Effect |
|---|---|
| `--suites=e2e,security,server` | Run a subset |
| `--with-metrics` | Also run the runtime metrics (about 25 min, after the others). Writes `docs/rework/metrics/dev-<date>.*` |
| `--with-stress` | Also run a short stress pass: boards of 1k and 5k elements, 2 and 5 concurrent editors for 30 s, versions and the live room |
| `--serial` | Run one suite at a time |
| `--keep-data` | Keep the `coretest-` users and boards for inspection. `pnpm test:dev:cleanup` removes them later |

Pass options after `--`, for example `pnpm test:dev -- --suites=e2e`.

**Delta saves.** The app saves deltas by default; a Vite dev server started with `VITE_DELTA_SAVES=false` writes full saves only (escape hatch, kept for one release). The security matrix checks delta documents for every role either way; the stress areas (`size`, `images`, `concurrency`, `rapid`, `rapid-real`) report `deltaSaves`, saves/min, deltas/min, bytes per save, pending deltas and (concurrency) compactions, and compare editors with the head's object plus its pending deltas.

## Prerequisites

- **Credentials:** gcloud Application Default Credentials with access to dev (`gcloud auth application-default login`).
- **Sign-in permission:** test users sign in with custom tokens, so your account needs `roles/iam.serviceAccountTokenCreator` on `firebase-adminsdk-fbsvc@open-excalidraw-dev-2.iam.gserviceaccount.com`. The preflight check says so when it is missing.
- **Software:** Chrome, and a built `functions/lib` (`pnpm --filter @agentic-whiteboard/functions build`).
- **Dev server:** the Vite dev server on `http://localhost:5173`, wired to dev by `apps/whiteboard/.env.development`. A running one is reused; otherwise the runner starts and stops it.
- **One run at a time:** cleanup deletes every `coretest-` user.

## Suites

| Suite | Script | What it checks | Time |
|---|---|---|---|
| Browser E2E | `tests/v2-wire/run-e2e.mjs --dev` | 20 user scenarios (below) | ~10 min |
| Security | `tests/v2-dev/security-dev.mjs` | ~760 allow/deny checks: every role against the deployed Firestore, Storage and RTDB rules and callables, plus download-token revocation and project-id squatting | ~10 min |
| Server | `tests/v2-dev/server-dev.mjs` | Deployed functions, callable authorization and errors, checkpoint trigger, deletion, retention, legacy migration | ~5–8 min |
| Metrics | `scripts/measure/run.mjs --target dev` | Timings and writes per save, compared in the report with the emulator runs | ~25 min |
| Stress | `tests/v2-dev/core-stress.mjs` | Size limits (up to 50k elements), concurrent editors, versions, live-room latency, rapid editing | 30 min to 1 h for the full set |

The browser scenarios cover:

- create, reload, flash, offline, undo and gestures;
- live editing with signed-in and anonymous users;
- history, images, rename, thumbnails, export, presenting and copy;
- the live-editor cap, legacy migration and notes.

Most of the time goes on the real network: about 300 ms per request from a typical desktop to `us-central1`. Real trigger timing adds more, and so does the slow board open being fixed.

Shared helpers are in `dev-env.mjs`: the dev-only guard, test users, sign-in, the Admin oracle and `cleanup`.
