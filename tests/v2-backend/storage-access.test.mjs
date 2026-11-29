// Unit tests for computeStorageAccess (functions/src/v2/storage-access.ts) and a static check that
// every storage.rules path reads at most two Firestore documents (Cloud Storage limit; the
// emulator does not enforce it).   node --test tests/v2-backend/storage-access.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))
const { computeStorageAccess } = await import(new URL('../../functions/lib/v2/storage-access.js', import.meta.url).href)

const owner = 'owner-1'
const binding = { ownerId: owner, projectId: 'p1' }
const projectMeta = { ownerId: owner }
const boardMeta = { active: true }
const share = (patch = {}) => ({
  ownerId: owner,
  projectId: 'p1',
  generalAccess: 'restricted',
  generalRole: 'viewer',
  invitedEmails: [],
  collaborators: {},
  inheritProjectAccess: true,
  pending: false,
  ...patch,
})
const base = { binding, share: undefined, projectMeta, boardMeta, projectShare: undefined }

void test('no binding: no document', () => {
  assert.equal(computeStorageAccess({ ...base, binding: null }), null)
})

void test('private board: owner only', () => {
  const a = computeStorageAccess(base)
  assert.equal(a.live, true)
  assert.equal(a.shared, false)
  assert.deepEqual([a.publicRead, a.publicWrite, a.readerEmails, a.editorEmails], [false, false, [], []])
})

void test('board or project metadata gone, deleted or foreign: not live', () => {
  assert.equal(computeStorageAccess({ ...base, boardMeta: undefined }).live, false)
  assert.equal(computeStorageAccess({ ...base, boardMeta: { active: false } }).live, false)
  assert.equal(computeStorageAccess({ ...base, projectMeta: { ownerId: owner, deletedAt: 1 } }).live, false)
  assert.equal(computeStorageAccess({ ...base, projectMeta: { ownerId: 'other' } }).live, false)
  assert.equal(computeStorageAccess({ ...base, projectMeta: undefined }).live, false)
})

void test('null project without a share policy has no access (as v2Access)', () => {
  assert.equal(computeStorageAccess({ ...base, binding: { ownerId: owner, projectId: null } }).live, false)
  assert.equal(
    computeStorageAccess({ ...base, binding: { ownerId: owner, projectId: null }, share: share({ projectId: null }) }).live,
    true,
  )
})

void test('invited readers and editors; link sharing', () => {
  const a = computeStorageAccess({
    ...base,
    share: share({
      invitedEmails: ['v@x.test', 'e@x.test', 'p@x.test'],
      collaborators: { 'v@x.test': { role: 'viewer' }, 'e@x.test': { role: 'editor' }, 'p@x.test': { role: 'presentation' } },
    }),
  })
  assert.equal(a.shared, true)
  assert.deepEqual(a.readerEmails, ['e@x.test', 'p@x.test', 'v@x.test'])
  assert.deepEqual(a.editorEmails, ['e@x.test'])
  const link = computeStorageAccess({ ...base, share: share({ generalAccess: 'anyone_with_link', generalRole: 'editor' }) })
  assert.deepEqual([link.publicRead, link.publicWrite], [true, true])
  const viewLink = computeStorageAccess({ ...base, share: share({ generalAccess: 'anyone_with_link' }) })
  assert.deepEqual([viewLink.publicRead, viewLink.publicWrite], [true, false])
})

void test('an emailed collaborator not in invitedEmails gets nothing (as rules)', () => {
  const a = computeStorageAccess({ ...base, share: share({ collaborators: { 'e@x.test': { role: 'editor' } } }) })
  assert.deepEqual([a.readerEmails, a.editorEmails], [[], []])
})

void test('pending board policy: owner keeps access, others do not', () => {
  const a = computeStorageAccess({ ...base, share: share({ pending: true, generalAccess: 'anyone_with_link' }) })
  assert.deepEqual([a.live, a.shared, a.publicRead], [true, false, false])
})

void test('deleted board policy or binding mismatch: nobody', () => {
  assert.equal(computeStorageAccess({ ...base, share: share({ deletedAt: 1 }) }).live, false)
  assert.equal(computeStorageAccess({ ...base, share: share({ ownerId: 'other' }) }).live, false)
  assert.equal(computeStorageAccess({ ...base, share: share({ projectId: 'p2' }) }).live, false)
})

void test('project policy inherited only when on, committed and owned by the board owner', () => {
  const parent = { ownerId: owner, generalAccess: 'anyone_with_link', generalRole: 'editor', invitedEmails: ['pe@x.test'], collaborators: { 'pe@x.test': { role: 'editor' } } }
  const a = computeStorageAccess({ ...base, share: share(), projectShare: parent })
  assert.deepEqual([a.publicRead, a.publicWrite, a.readerEmails, a.editorEmails], [true, true, ['pe@x.test'], ['pe@x.test']])
  const off = computeStorageAccess({ ...base, share: share({ inheritProjectAccess: false }), projectShare: parent })
  assert.deepEqual([off.publicRead, off.readerEmails], [false, []])
  const pending = computeStorageAccess({ ...base, share: share(), projectShare: { ...parent, pending: true } })
  assert.deepEqual([pending.live, pending.shared], [true, false])
  const deletedProject = computeStorageAccess({ ...base, share: share(), projectShare: { ...parent, deletedAt: 1 } })
  assert.equal(deletedProject.live, false)
})

void test('a squatter project policy (other owner) neither grants nor blocks', () => {
  const squat = { ownerId: 'attacker', generalAccess: 'anyone_with_link', generalRole: 'editor', invitedEmails: [], collaborators: {} }
  const a = computeStorageAccess({ ...base, share: share(), projectShare: squat })
  assert.deepEqual([a.live, a.shared, a.publicRead, a.publicWrite], [true, true, false, false])
  const tomb = computeStorageAccess({ ...base, share: share(), projectShare: { ...squat, deletedAt: 1, pending: true } })
  assert.deepEqual([tomb.live, tomb.shared], [true, true])
})

void test('storage.rules: every allow reads at most two distinct Firestore documents', () => {
  const rules = readFileSync(`${root}/storage.rules`, 'utf8')
  const functions = new Map()
  for (const match of rules.matchAll(/function (\w+)\(([^)]*)\)\s*\{([\s\S]*?)\}\s*(?=\n\s*(function|\/\/|match|$))/g))
    functions.set(match[1], match[3])
  const docsOf = (body, seen = new Set()) => {
    const docs = new Set()
    for (const m of body.matchAll(/firestore\.(?:get|exists)\(\/databases\/\(default\)\/documents\/(\w+)\//g)) docs.add(m[1])
    for (const m of body.matchAll(/\b(\w+)\(/g)) {
      if (!functions.has(m[1]) || seen.has(m[1])) continue
      for (const doc of docsOf(functions.get(m[1]), new Set([...seen, m[1]]))) docs.add(doc)
    }
    return docs
  }
  const allows = [...rules.matchAll(/allow ([\w, ]+): if ([\s\S]*?);/g)]
  assert.ok(allows.length >= 6, 'found the allow statements')
  for (const [, ops, condition] of allows) {
    const docs = docsOf(condition)
    assert.ok(docs.size <= 2, `allow ${ops} reads ${docs.size} documents: ${[...docs].join(', ')}`)
  }
})
