/**
 * Operator backfill of the PII-free share views (boardShareViews / projectShareViews and their
 * member records) for every existing policy:
 *
 *   GCLOUD_PROJECT=<id> GOOGLE_CLOUD_PROJECT=<id> node functions/lib/backfill-board-access.js --views-only
 *
 * Idempotent: it rewrites each view from the authoritative policy and skips unchanged documents.
 * Views-only is the only mode (owner decision for the production rollout, docs/rework/rollout.md
 * step 6); the former full mode, which also registered legacy private boards in boardShares, was
 * removed, so the flag is required to make that explicit.
 */
import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { syncPolicyView } from './project-access.js';
initializeApp();
export async function backfillShareViews(db = getFirestore()) {
    let boards = 0;
    let projects = 0;
    for (const ref of await db.collection('boardShares').listDocuments()) {
        await syncPolicyView('board', ref.id);
        boards++;
    }
    for (const ref of await db.collection('projectShares').listDocuments()) {
        await syncPolicyView('project', ref.id);
        projects++;
    }
    console.log(`Synced share views for ${boards} boards and ${projects} projects`);
    return { boards, projects };
}
const PRODUCTION_PROJECT = 'open-excalidraw-b2ab4';
/**
 * The target project comes from GCLOUD_PROJECT / GOOGLE_CLOUD_PROJECT (Admin SDK default). Refuse
 * to guess, and refuse production without an explicit flag (same convention as scripts/v2/*).
 */
function assertTarget() {
    const project = process.env.GCLOUD_PROJECT ?? process.env.GOOGLE_CLOUD_PROJECT;
    if (!project)
        throw new Error('Set GCLOUD_PROJECT (and GOOGLE_CLOUD_PROJECT) to the target project explicitly.');
    if (project === PRODUCTION_PROJECT && !process.argv.includes('--i-understand-production'))
        throw new Error(`Refusing to run against production (${PRODUCTION_PROJECT}) without --i-understand-production.`);
    if (!process.argv.includes('--views-only'))
        throw new Error('Pass --views-only: the share-view backfill is the only mode (the legacy full mode was removed).');
    console.log(`backfill-board-access: project=${project} (views only)`);
}
async function run() {
    assertTarget();
    await backfillShareViews();
}
void run().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
