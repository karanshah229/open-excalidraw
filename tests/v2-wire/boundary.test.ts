// Unit tests: v2 boundary pieces other than the scene adapter — status mapping and the close
// warning, the history dialog source over BoardHistory, and the one-shot scene reader/writer
// used by thumbnails, export and Make a copy.
//   node packages/mcp/node_modules/tsx/dist/cli.mjs --test tests/v2-wire/boundary.test.ts
import assert from 'node:assert/strict'
import test from 'node:test'
import type { SyncStatus } from '../../apps/whiteboard/src/features/board-core/board-session'
import { MemoryKeyValueBackend } from '../../apps/whiteboard/src/features/board-core/local-scene-store'
import { ManualConnectivity } from '../../apps/whiteboard/src/features/board-core/runtime'
import { createV2BoardSession } from '../../apps/whiteboard/src/features/board-core/v2-board-session'
import {
  SceneCommitError,
  commitWholeScene,
  readHeadScene,
  unavailableImageIds,
} from '../../apps/whiteboard/src/features/board-core/scene-reader-core'
import { fileObjectPath } from '../../apps/whiteboard/src/features/board-core/format'
import {
  editorStatusFromSync,
  hasUnsavedV2Changes,
  syncErrorText,
} from '../../apps/whiteboard/src/features/editor/persistence/v2/status-map'
import {
  CURRENT_VERSION_ID,
  createV2HistorySource,
  toHistoryEntry,
} from '../../apps/whiteboard/src/features/editor/persistence/v2/history-source'
import { effectiveShareRole } from '../../apps/whiteboard/src/features/editor/persistence/v2/policy-role'
import { readV1CloudDraft } from '../../apps/whiteboard/src/features/editor/persistence/v2/legacy-draft'
import { MemoryCloudBackend, el, waitFor } from '../v2-client/fakes'

/** The default sort order (UTF-16 code units), written out. */
const byCodeUnit = (a: string, b: string): number => Number(a > b) - Number(a < b)

const status = (kind: SyncStatus['kind'], pending = false, extra: Partial<SyncStatus> = {}): SyncStatus => ({
  kind,
  pending,
  revision: 1,
  readOnly: null,
  ...extra,
})
const open = { readOnly: false, presentation: false, accessDenied: false }

void test('SyncStatus maps to the existing status labels', () => {
  assert.equal(editorStatusFromSync(status('loading')), 'Loading board')
  assert.equal(editorStatusFromSync(status('synced')), 'Synced')
  assert.equal(editorStatusFromSync(status('saved-locally', true)), 'Saving')
  assert.equal(editorStatusFromSync(status('saving', true)), 'Saving')
  assert.equal(editorStatusFromSync(status('offline', true)), 'Synced locally')
  assert.equal(editorStatusFromSync(status('offline', false)), 'Synced')
  assert.equal(editorStatusFromSync(status('reconnecting', true)), 'Synced locally')
  assert.equal(editorStatusFromSync(status('error', true)), 'Sync failed')
  assert.equal(editorStatusFromSync(status('blocked', true)), 'Sync failed')
  assert.equal(editorStatusFromSync(status('conflict')), 'Conflict')
  assert.equal(editorStatusFromSync(status('local-only')), 'Synced locally')
  assert.equal(editorStatusFromSync(status('synced'), { projectDeleted: true }), 'Project deleted')
})

void test('close warning follows pending cloud changes only (B67, contract 44)', () => {
  assert.equal(hasUnsavedV2Changes(status('synced'), open), false, 'opening a board never warns')
  assert.equal(hasUnsavedV2Changes(status('saved-locally', true), open), true)
  assert.equal(hasUnsavedV2Changes(status('offline', true), open), true)
  assert.equal(hasUnsavedV2Changes(status('error', false), open), true)
  assert.equal(hasUnsavedV2Changes(status('local-only'), open), false, 'saved local-only boards never warn')
  assert.equal(hasUnsavedV2Changes(status('local-only', true), open), true, 'a local write in flight warns')
  assert.equal(hasUnsavedV2Changes(status('saving', true), { ...open, readOnly: true }), false, 'viewers never warn')
  assert.equal(hasUnsavedV2Changes(status('saving', true), { ...open, presentation: true }), false)
  assert.equal(syncErrorText(status('error', true, { error: 'boom' })), 'boom')
  assert.equal(syncErrorText(status('synced')), null)
})

void test('role arithmetic: strongest of direct and inherited grants', () => {
  const policy = (extra: Record<string, unknown>) =>
    ({
      boardId: 'b',
      ownerId: 'owner',
      boardName: 'B',
      ownerName: '',
      generalAccess: 'restricted',
      generalRole: 'viewer',
      invitedEmails: [],
      collaborators: {},
      createdAt: '',
      updatedAt: '',
      ...extra,
    }) as any
  assert.equal(effectiveShareRole(policy({}), null, 'owner'), 'owner')
  assert.equal(effectiveShareRole(policy({}), null, 'guest'), null)
  assert.equal(
    effectiveShareRole(policy({ generalAccess: 'anyone_with_link', generalRole: 'editor' }), null, 'guest'),
    'editor',
  )
  assert.equal(
    effectiveShareRole(policy({ generalAccess: 'anyone_with_link', generalRole: 'presentation' }), null, 'guest'),
    'presentation',
  )
  const parent = {
    generalAccess: 'anyone_with_link',
    generalRole: 'editor',
    invitedEmails: [],
    collaborators: {},
  } as any
  assert.equal(
    effectiveShareRole(policy({ generalAccess: 'anyone_with_link' }), parent, 'guest'),
    'editor',
    'inherited editor wins',
  )
  assert.equal(
    effectiveShareRole(policy({ generalAccess: 'anyone_with_link', inheritProjectAccess: false }), parent, 'guest'),
    'viewer',
    'inheritance can be switched off',
  )
  assert.equal(effectiveShareRole(null, parent, 'guest'), null)
})

let n = 0
async function sessionWithHistory() {
  const boardId = `hist-${++n}`
  const cloud = new MemoryCloudBackend()
  const session = createV2BoardSession<any>({
    boardId,
    mode: 'cloud',
    role: 'owner',
    identity: { uid: 'user-a', name: 'A', color: '#f00' },
    ownerUid: 'user-a',
    boardOwnerId: 'user-a',
    projectId: 'p',
    local: new MemoryKeyValueBackend(),
    cloud,
    connectivity: new ManualConnectivity(true),
    // Full writes: the fixture needs a history version, which only a head move keeps.
    cloudOptions: { debounceMs: 5, conflictBaseMs: 1, retryBaseMs: 5, retryMaxMs: 20, deltaSaves: false },
  })
  await session.load()
  session.saveLocal({ elements: [el('a')], appState: {}, files: {} })
  await session.flush()
  session.saveLocal({ elements: [el('a', 2), el('b')], appState: {}, files: {} })
  await session.flush()
  await waitFor(() => cloud.heads.get(boardId)?.revision === 2, 2000)
  return { boardId, cloud, session }
}

void test('history source: current entry first, cloud versions, preview never writes (B26)', async () => {
  const { cloud, session } = await sessionWithHistory()
  let restored = 0
  const source = createV2HistorySource({
    history: session.history,
    isLocal: false,
    getCurrentScene: () => ({ elements: [el('a', 2), el('b')], appState: {}, files: {} }),
    applyRestore: () => restored++,
  })
  const page = await source.list()
  assert.equal(page.entries[0].id, CURRENT_VERSION_ID)
  assert.equal(page.entries[0].current, true)
  assert.equal(page.entries[0].restorable, false)
  assert.equal(page.entries.length, 2, 'one previous version (revision 1)')
  assert.equal(page.entries[1].origin, 'cloud')
  const commits = cloud.calls.commit
  const preview = await source.preview(page.entries[1].id)
  assert.deepEqual(
    preview.scene.elements.map((e: any) => e.id),
    ['a'],
  )
  const current = await source.preview(CURRENT_VERSION_ID)
  assert.equal(current.scene.elements.length, 2)
  assert.equal(cloud.calls.commit, commits, 'listing and previewing write nothing')
  await assert.rejects(source.restore(CURRENT_VERSION_ID, 'op'))
  assert.equal(restored, 0)
  session.dispose()
})

void test('history source: restore applies the result, resolves when durable, and wins LWW', async () => {
  const { boardId, cloud, session } = await sessionWithHistory()
  let applied: any = null
  const source = createV2HistorySource({
    history: session.history,
    isLocal: false,
    getCurrentScene: () => ({ elements: [], appState: {}, files: {} }),
    applyRestore: (result) => (applied = result),
  })
  const page = await source.list()
  await source.restore(page.entries[1].id, 'op-1')
  assert.equal(applied.clearUndo, true)
  const head = cloud.heads.get(boardId)!
  assert.equal(head.reason, 'restore')
  assert.equal(head.revision, 3)
  const b = applied.scene.elements.find((e: any) => e.id === 'b')
  assert.equal(b.isDeleted, true, 'elements added after the version are tombstoned')
  session.dispose()
})

void test('scene reader: whole-scene commit binds owner/project, reads back with images', async () => {
  const cloud = new MemoryCloudBackend()
  const boardId = 'copy-1'
  const png = 'data:image/png;base64,iVBORw0KGgo='
  const head = await commitWholeScene(
    cloud,
    boardId,
    {
      elements: [el('img', 1, 1, { type: 'image', fileId: 'file-1' })],
      appState: { viewBackgroundColor: '#fff' },
      files: { 'file-1': { id: 'file-1', mimeType: 'image/png', dataURL: png, created: 1 } },
    },
    { ownerId: 'owner-x', projectId: 'proj-y' },
  )
  assert.equal(head?.revision, 1)
  assert.equal(cloud.heads.get(boardId)?.ownerId, 'owner-x')
  assert.equal(cloud.heads.get(boardId)?.projectId, 'proj-y')
  const read = await readHeadScene(cloud, boardId)
  assert.equal(read?.scene.elements.length, 1)
  assert.equal(read?.scene.files['file-1']?.dataURL, png)
  assert.equal(await readHeadScene(cloud, 'missing'), null)
  assert.deepEqual(read?.missingFileIds, [])
})

void test('scene reader: a missing cloud image is reported; export fails unless local bytes cover it (B80)', async () => {
  const cloud = new MemoryCloudBackend()
  const boardId = 'missing-image-1'
  const png = 'data:image/png;base64,iVBORw0KGgo='
  const file = (id: string) => ({ id, mimeType: 'image/png', dataURL: png, created: 1 })
  await commitWholeScene(
    cloud,
    boardId,
    {
      elements: [
        el('img', 1, 1, { type: 'image', fileId: 'shown' }),
        el('gone', 1, 1, { type: 'image', fileId: 'deleted-only', isDeleted: true }),
      ],
      appState: {},
      files: { shown: file('shown'), 'deleted-only': file('deleted-only') },
    },
    { ownerId: 'o', projectId: 'p' },
  )
  cloud.objects.delete(fileObjectPath(boardId, 'shown'))
  cloud.objects.delete(fileObjectPath(boardId, 'deleted-only'))
  const read = (await readHeadScene(cloud, boardId))!
  assert.deepEqual([...read.missingFileIds].sort(byCodeUnit), ['deleted-only', 'shown'])
  assert.equal(read.scene.files.shown, undefined, 'a missing image never blocks the scene read')
  assert.deepEqual(unavailableImageIds(read.scene, read.missingFileIds), ['shown'], 'only images live elements show')
  // Retained local bytes (known files) cover the gap: nothing is missing.
  const withLocal = (await readHeadScene(cloud, boardId, { knownFiles: { shown: file('shown') } }))!
  assert.deepEqual(unavailableImageIds(withLocal.scene, withLocal.missingFileIds), [])
})

void test('scene reader: a denied commit rejects instead of retrying forever', async () => {
  const cloud = new MemoryCloudBackend()
  await commitWholeScene(
    cloud,
    'denied-1',
    { elements: [el('a')], appState: {}, files: {} },
    { ownerId: 'o', projectId: 'p' },
  )
  cloud.deny = true
  await assert.rejects(
    commitWholeScene(
      cloud,
      'denied-1',
      { elements: [el('b')], appState: {}, files: {} },
      { ownerId: 'o', projectId: 'p', timeoutMs: 2000 },
    ),
    (error) => error instanceof SceneCommitError && error.kind === 'denied',
  )
})

void test('reconnect: a transient head re-read failure is retried, then pending edits are saved (B60)', async () => {
  const boardId = `recover-${++n}`
  const cloud = new MemoryCloudBackend()
  const connectivity = new ManualConnectivity(true)
  const session = createV2BoardSession<any>({
    boardId,
    mode: 'cloud',
    role: 'owner',
    identity: { uid: 'user-a', name: 'A', color: '#f00' },
    ownerUid: 'user-a',
    boardOwnerId: 'user-a',
    projectId: 'p',
    local: new MemoryKeyValueBackend(),
    cloud,
    connectivity,
    cloudOptions: { debounceMs: 5, conflictBaseMs: 1, retryBaseMs: 5, retryMaxMs: 20 },
  })
  await session.load()
  connectivity.set(false)
  cloud.offline = true
  session.saveLocal({ elements: [el('offline-edit')], appState: {}, files: {} })
  await waitFor(() => session.status$.get().kind === 'offline', 2000, 'offline')
  // The browser reports "online" before the SDK can reach the server: the first re-read fails.
  connectivity.set(true)
  await waitFor(() => cloud.calls.readHead > 1, 2000, 'first recover attempt')
  cloud.offline = false
  await waitFor(() => cloud.heads.get(boardId)?.revision === 1, 20000, 'saved after the retry')
  await waitFor(() => !session.status$.get().pending, 5000, 'synced')
  session.dispose()
})

void test('history source: previews carry the speaker notes of the version and of the current entry', async () => {
  const { session } = await sessionWithHistory()
  const asked: { id: string; createdAt: number }[] = []
  const source = createV2HistorySource({
    history: session.history,
    isLocal: false,
    getCurrentScene: () => ({ elements: [el('a', 2), el('b')], appState: {}, files: {} }),
    getCurrentNotes: async () => ({ a: 'current note' }),
    getVersionNotes: async (version) => {
      asked.push(version)
      return { a: 'old note' }
    },
    applyRestore: () => {},
  })
  const page = await source.list()
  assert.deepEqual((await source.preview(CURRENT_VERSION_ID)).notes, { a: 'current note' })
  const preview = await source.preview(page.entries[1].id)
  assert.deepEqual(preview.notes, { a: 'old note' })
  assert.equal(asked[0].id, page.entries[1].id)
  assert.equal(asked[0].createdAt, Date.parse(page.entries[1].createdAt))
  // An unavailable notes service never fails the preview.
  const failing = createV2HistorySource({
    history: session.history,
    isLocal: false,
    getCurrentScene: () => ({ elements: [], appState: {}, files: {} }),
    getVersionNotes: async () => {
      throw new Error('offline')
    },
    applyRestore: () => {},
  })
  // Restore writes the version's notes back after the scene restore is durable (v1 parity).
  let restoredNotes: Record<string, string> | null = null
  const restoring = createV2HistorySource({
    history: session.history,
    isLocal: false,
    getCurrentScene: () => ({ elements: [], appState: {}, files: {} }),
    getVersionNotes: async () => ({ a: 'old note' }),
    restoreNotes: async (notes) => {
      restoredNotes = notes
    },
    applyRestore: () => {},
  })
  const restorePage = await restoring.list()
  await restoring.restore(restorePage.entries[1].id, 'op-notes')
  assert.deepEqual(restoredNotes, { a: 'old note' })
  const failingPage = await failing.list()
  const quiet = console.warn
  console.warn = () => {}
  try {
    const result = await failing.preview(failingPage.entries[1].id)
    assert.deepEqual(result.notes, {})
    assert.ok(result.scene.elements.length > 0, 'the scene still previews')
  } finally {
    console.warn = quiet
  }
  session.dispose()
})

void test('v1 local drafts: only unsynced shared drafts and owned scenes with unacknowledged scene changes import', async () => {
  const png = 'data:image/png;base64,iVBORw0KGgo='
  const sources = (options: { shared?: any; outbox?: any[]; committed?: any }) => ({
    readSharedDraft: async () => options.shared,
    listOutbox: async () => options.outbox ?? [],
    readCommittedScene: async () => options.committed,
  })
  const committed = {
    elements: [el('own', 2)],
    appState: {},
    files: { f1: { id: 'f1', mimeType: 'image/png', dataURL: png, created: 1 }, f2: { id: 'f2', mimeType: 'image/png' } },
  }
  assert.equal(await readV1CloudDraft('b', 'u', sources({})), null, 'nothing stored')
  assert.equal(
    await readV1CloudDraft('b', 'u', sources({ committed, outbox: [{ changedFields: { name: true } }] })),
    null,
    'a rename-only outbox entry is not a scene draft',
  )
  assert.equal(
    await readV1CloudDraft(
      'b',
      'u',
      sources({ committed, outbox: [{ changedFields: { scene: true }, headAcknowledged: true }] }),
    ),
    null,
    'an acknowledged scene change is synced',
  )
  const owned = await readV1CloudDraft('b', 'u', sources({ committed, outbox: [{ changedFields: { scene: true } }] }))
  assert.deepEqual(
    owned?.elements.map((e) => e.id),
    ['own'],
  )
  assert.deepEqual(Object.keys(owned!.files), ['f1'], 'only inline image bytes are carried')
  const both = await readV1CloudDraft(
    'b',
    'u',
    sources({
      shared: { scene: { elements: [el('own', 3), el('shared', 1)], appState: {}, files: {} } },
      committed,
      outbox: [{ changedFields: { scene: true } }],
    }),
  )
  assert.deepEqual(
    both?.elements.map((e) => `${e.id}:${e.version}`).sort(byCodeUnit),
    ['own:3', 'shared:1'],
    'drafts merge LWW',
  )
  assert.equal(
    await readV1CloudDraft('b', null, sources({ shared: { scene: { elements: [el('x')], appState: {}, files: {} } } })),
    null,
    'shared drafts are per account',
  )
})

void test('the empty starting version of a new board is "Board created", not an import', () => {
  const base = { id: '1', revision: 1, createdAt: 0, createdBy: 'u', label: null, reason: 'migrate' as const }
  const created = toHistoryEntry({ ...base, elementCount: 0 }, false)
  assert.equal(created.name, 'Board created')
  assert.equal(created.actorLabel, undefined)
  const migrated = toHistoryEntry({ ...base, elementCount: 12 }, false)
  assert.equal(migrated.name, 'Migrated version')
  assert.equal(migrated.actorLabel, 'Imported from the previous storage')
})
