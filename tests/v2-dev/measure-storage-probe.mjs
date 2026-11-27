// Read-only probe: as a coretest- owner, read Storage metadata on paths whose rules need
// different numbers of Firestore lookups, to see where dev denies access.
// Usage: node tests/v2-dev/measure-storage-probe.mjs <ownerUid> <boardId>
import { devAdmin, devWebConfig, DEV_BUCKET } from './dev-env.mjs'
const [uid, boardId] = process.argv.slice(2)
if (!uid?.startsWith('coretest-')) throw new Error('owner must be a coretest- user')
const { auth, db } = devAdmin()
const { apiKey } = devWebConfig()
const token = await auth.createCustomToken(uid)
const s = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${apiKey}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ token, returnSecureToken: true }),
}).then((r) => r.json())
const head = (await db.doc(`sceneHeads/${boardId}`).get()).data()
const meta = async (path) => {
  const r = await fetch(`https://firebasestorage.googleapis.com/v0/b/${DEV_BUCKET}/o/${encodeURIComponent(path)}`, {
    headers: { authorization: `Firebase ${s.idToken}` },
  })
  const body = await r.json().catch(() => ({}))
  return `${r.status} ${body.error?.message?.slice(0, 120) ?? ''}`
}
console.log('no-head board, missing file (1 lookup):', await meta(`boards/nohead-${Date.now()}/files/x`))
console.log('own board, missing file (head + access):', await meta(`boards/${boardId}/files/x`))
console.log('own board, head object:', await meta(head.objectPath))
process.exit(0)
