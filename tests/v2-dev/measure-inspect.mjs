// Prints the access-relevant fields of one test board (owner must be a coretest- user).
// Usage: node tests/v2-dev/measure-inspect.mjs <ownerUid> <boardId>
import { devAdmin } from './dev-env.mjs'
const [ownerUid, boardId] = process.argv.slice(2)
if (!ownerUid?.startsWith('coretest-')) throw new Error('owner must be a coretest- user')
const { db, bucket } = devAdmin()
const pick = (d, keys) =>
  d &&
  Object.fromEntries(
    keys.map((k) => [k, d[k] && typeof d[k].toDate === 'function' ? d[k].toDate().toISOString() : d[k]]),
  )
const projects = await db.collection(`users/${ownerUid}/projects`).listDocuments()
for (const p of projects) {
  const pd = (await p.get()).data()
  console.log('project', p.id, pick(pd, ['ownerId', 'deletedAt', 'active']))
  const b = (await db.doc(`${p.path}/boards/${boardId}`).get()).data()
  if (b) console.log('  board', pick(b, ['active', 'deletedAt', 'ownerId', 'projectId']), Object.keys(b))
  const ps = (await db.doc(`projectShares/${p.id}`).get()).data()
  console.log('  projectShares', ps ? pick(ps, ['ownerId', 'deletedAt', 'pending', 'generalAccess']) : null)
}
const bs = (await db.doc(`boardShares/${boardId}`).get()).data()
console.log(
  'boardShares',
  pick(bs, ['ownerId', 'projectId', 'deletedAt', 'pending', 'generalAccess', 'generalRole', 'inheritProjectAccess']),
)
const h = (await db.doc(`sceneHeads/${boardId}`).get()).data()
console.log('sceneHead', pick(h, ['ownerId', 'projectId', 'revision', 'objectPath', 'reason']))
const [files] = await bucket.getFiles({ prefix: `boards/${boardId}/` })
for (const f of files)
  console.log('object', f.name, f.metadata.size, f.metadata.contentType, JSON.stringify(f.metadata.metadata ?? {}))
process.exit(0)
