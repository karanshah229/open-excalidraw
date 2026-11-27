// Head CAS race on real dev Firebase: K signed-in tabs commit the SAME base revision at the same
// moment through the app's own CloudBackend.commitHead (the rules are the compare-and-swap).
// Invariant: exactly one writer wins each round; every loser gets a conflict carrying the
// winner's head (or a denial, which the store re-checks); the stored head is the winner's.
// Also measures the commit round trip of an uncontended commit.
//   node tests/v2-dev/core-cas-race.mjs --k=6 --rounds=10
// Writes heads that point at objects that do not exist, on a throwaway coretest board.
import { createTestUser } from './dev-env.mjs'
import * as L from './core-lib.mjs'

const arg = (name, fallback) => Number(process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1] ?? fallback)
const k = arg('k', 6)
const rounds = arg('rounds', 10)
const hex = (n) => Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join('')
const write = (boardId, revision, who) => ({
  objectPath: `boards/${boardId}/scenes/${revision}-race${who}${hex(12)}.json.gz`,
  sha256: hex(64),
  sizeBytes: 100,
  elementCount: 0,
  reason: 'edit',
  label: null,
  ownerId: '',
  projectId: null,
})

const browser = await L.launch()
const user = await createTestUser('cas-race')
const owner = await L.newSession(browser, 'owner')
await L.signIn(owner, user)
const { boardId } = await L.createBoard(owner, 'CAS race')
await L.openBoard(owner, boardId)
await L.waitForSynced(owner)
await owner.goto(L.base, { waitUntil: 'domcontentloaded' }) // no session keeps writing
await L.signIn(owner, user)
const pages = [owner]
for (let i = 1; i < k; i++) {
  const page = await L.newSession(browser, `t${i}`)
  await L.signIn(page, user)
  pages.push(page)
}

const results = []
let violations = 0
for (let round = 0; round < rounds; round++) {
  const base = (await L.adminHead(boardId)).revision
  const writes = pages.map((_, i) => write(boardId, base + 1, i))
  const outs = await Promise.all(pages.map((page, i) => L.clientCommit(page, boardId, base, writes[i])))
  const head = await L.adminHead(boardId)
  const winners = outs.flatMap((out, i) => (out.ok ? [i] : []))
  const conflicts = outs.filter((out) => !out.ok && out.revision === base + 1).length
  const denied = outs.filter((out) => !out.ok && out.error).length
  const ok =
    winners.length === 1 && head.revision === base + 1 && head.objectPath === writes[winners[0]].objectPath
  if (!ok) violations++
  results.push({ round, base, winners: winners.length, conflicts, denied, headRevision: head.revision, ok })
  console.log(JSON.stringify(results.at(-1)), outs.map((o) => o.error ?? (o.ok ? 'ok' : `conflict@${o.revision}`)).join(' '))
}

// Uncontended commit round trip (one tab, 10 commits in a row).
const latencies = []
for (let i = 0; i < 10; i++) {
  const base = (await L.adminHead(boardId)).revision
  const out = await L.clientCommit(owner, boardId, base, write(boardId, base + 1, 'solo'))
  if (out.ok) latencies.push(out.t1 - out.t0)
}
latencies.sort((a, b) => a - b)
console.log(
  JSON.stringify({
    k,
    rounds,
    violations,
    uncontendedCommitMs: { p50: L.percentile(latencies, 50), max: latencies.at(-1), n: latencies.length },
  }),
)
await browser.close()
process.exit(violations ? 1 : 0)
