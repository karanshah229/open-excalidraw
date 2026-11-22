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
  legacyIdentity,
  readHeadScene,
} from '../../apps/whiteboard/src/features/board-core/scene-reader-core'
import { BOARD_CORE } from '../../apps/whiteboard/src/features/board-core/core-flag'
import {
  editorStatusFromSync,
  hasUnsavedV2Changes,
  syncErrorText,
} from '../../apps/whiteboard/src/features/editor/persistence/v2/status-map'
import {
  CURRENT_VERSION_ID,
  createV2HistorySource,
} from '../../apps/whiteboard/src/features/editor/persistence/v2/history-source'
import { effectiveShareRole } from '../../apps/whiteboard/src/features/editor/persistence/v2/policy-role'
import { isBoardMigratedError } from '../../apps/whiteboard/src/features/editor/board-upgrade'
import { MemoryCloudBackend, el, waitFor } from '../v2-client/fakes'

const status = (kind: SyncStatus['kind'], pending = false, extra: Partial<SyncStatus> = {}): SyncStatus => ({
  kind,
  pending,
  revision: 1,
  readOnly: null,
  ...extra,
})
const open = { readOnly: false, presentation: false, accessDenied: false }

test('the build flag defaults to v1', () => {
  assert.equal(BOARD_CORE, process.env.VITE_BOARD_CORE === 'v2' ? 'v2' : 'v1')
})

test('SyncStatus maps to the existing status labels', () => {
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

test('close warning follows pending cloud changes only (B67, contract 44)', () => {
  assert.equal(hasUnsavedV2Changes(status('synced'), open), false, 'opening a board never warns')
  assert.equal(hasUnsavedV2Changes(status('saved-locally', true), open), true)
  assert.equal(hasUnsavedV2Changes(status('offline', true), open), true)
  assert.equal(hasUnsavedV2Changes(status('error', false), open), true)
  assert.equal(hasUnsavedV2Changes(status('local-only'), open), false, 'local-only boards never warn')
  assert.equal(hasUnsavedV2Changes(status('saving', true), { ...open, readOnly: true }), false, 'viewers never warn')
  assert.equal(hasUnsavedV2Changes(status('saving', true), { ...open, presentation: true }), false)
  assert.equal(syncErrorText(status('error', true, { error: 'boom' })), 'boom')
  assert.equal(syncErrorText(status('synced')), null)
})

test('role arithmetic: strongest of direct and inherited grants', () => {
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

test('the rollout-gate error is recognised', () => {
  assert.equal(
    isBoardMigratedError({ code: 'functions/failed-precondition', details: { reason: 'board-migrated' } }),
    true,
  )
  assert.equal(isBoardMigratedError({ code: 'functions/failed-precondition', details: { reason: 'other' } }), false)
  assert.equal(isBoardMigratedError(new Error('x')), false)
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
    cloudOptions: { debounceMs: 5, conflictBaseMs: 1, retryBaseMs: 5, retryMaxMs: 20 },
  })
  await session.load()
  session.saveLocal({ elements: [el('a')], appState: {}, files: {} })
  await session.flush()
  session.saveLocal({ elements: [el('a', 2), el('b')], appState: {}, files: {} })
  await session.flush()
  await waitFor(() => cloud.heads.get(boardId)?.revision === 2, 2000)
  return { boardId, cloud, session }
}

test('history source: current entry first, cloud versions, preview never writes (B26)', async () => {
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

test('history source: restore applies the result, resolves when durable, and wins LWW', async () => {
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

test('scene reader: whole-scene commit binds owner/project, reads back with images', async () => {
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
  assert.deepEqual(legacyIdentity(read!.head), { revisionId: 'v2:1', generation: 1 })
  assert.equal(await readHeadScene(cloud, 'missing'), null)
})

test('scene reader: a denied commit rejects instead of retrying forever', async () => {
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

test('reconnect: a transient head re-read failure is retried, then pending edits are saved (B60)', async () => {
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
