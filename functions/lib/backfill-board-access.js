import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { mirrorCurrentPolicy, syncPolicyView } from './project-access.js';
initializeApp();
/**
 * Writes the PII-free share views (boardShareViews / projectShareViews and their
 * member records) for every existing policy. Idempotent: it rewrites each view
 * from the authoritative policy and skips unchanged documents. Must complete
 * before the Firestore rules that hide boardShares / projectShares from
 * non-owners are deployed.
 */
export async function backfillShareViews(db = getFirestore()) {
    let boards = 0, projects = 0;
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
    console.log(`backfill-board-access: project=${project}${process.argv.includes('--views-only') ? ' (views only)' : ''}`);
}
/** Upgrade mirrors and bind legacy board shares to their verified private parent. */
async function run() {
    assertTarget();
    const db = getFirestore();
    if (process.argv.includes('--views-only')) {
        await backfillShareViews(db);
        return;
    }
    // Register legacy private boards outside the Share modal. Never replace existing grants.
    for (const project of (await db.collectionGroup('projects').get()).docs) {
        if (!/^users\/[^/]+\/projects\/[^/]+$/.test(project.ref.path) || project.data().deletedAt)
            continue;
        const ownerId = project.ref.path.split('/')[1];
        for (const board of (await project.ref.collection('boards').get()).docs) {
            const data = board.data(), ref = db.doc(`boardShares/${board.id}`);
            if (data.active === false)
                continue;
            await db.runTransaction(async (tx) => {
                if ((await tx.get(ref)).exists)
                    return;
                tx.create(ref, {
                    boardId: board.id,
                    projectId: project.id,
                    ownerId,
                    boardName: data.name,
                    ownerName: 'Owner',
                    scene: data.scene,
                    generalAccess: 'restricted',
                    generalRole: 'viewer',
                    collaborators: {},
                    invitedEmails: [],
                    inheritProjectAccess: true,
                    accessRevision: 1,
                    pending: false,
                    createdAt: data.createdAt,
                    updatedAt: data.updatedAt,
                });
            });
        }
    }
    const boards = await db.collection('boardShares').get();
    const projectsByOwner = new Map();
    for (const board of boards.docs) {
        const config = board.data();
        if (!config.projectId && config.ownerId) {
            let projects = projectsByOwner.get(config.ownerId);
            if (!projects) {
                projects = (await db.collection(`users/${config.ownerId}/projects`).get()).docs;
                projectsByOwner.set(config.ownerId, projects);
            }
            for (const project of projects) {
                if ((await project.ref.collection('boards').doc(board.id).get()).exists) {
                    await board.ref.update({ projectId: project.id, inheritProjectAccess: config.inheritProjectAccess !== false });
                    break;
                }
            }
        }
        await mirrorCurrentPolicy('board', board.id);
        console.log(`Backfilled ${board.id}`);
    }
    for (const project of (await db.collection('projectShares').get()).docs)
        await mirrorCurrentPolicy('project', project.id);
    await backfillShareViews(db);
}
void run().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
