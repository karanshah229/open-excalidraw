// Delta saves, design risk 4 (docs/rework/delta-saves-design.md §7.2): no scene consumer may show a
// board's base object alone. Every read of a head's object goes through the session's cloud store
// or `readHeadScene`, which merge the pending deltas; live followers listen to the deltas too.
// A new consumer fails here until it uses those paths (or is listed with its reason).
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../apps/whiteboard/src/', import.meta.url))

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sources(path)
    return /\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [path] : []
  })
}

const files = new Map(
  sources(root).map((path) => [relative(root, path).replaceAll('\\', '/'), readFileSync(path, 'utf8')]),
)
const callers = (pattern: RegExp) =>
  [...files]
    .filter(([, text]) => pattern.test(text))
    .map(([path]) => path)
    .sort()

void test('a head object is read only by the cloud store and readHeadScene (both merge the deltas)', () => {
  const allowed: Record<string, string> = {
    'features/board-core/cloud-object.ts': 'defines readCurrentObject',
    'features/board-core/cloud-scene-store.ts': 'the session store: folds the pending deltas',
    'features/board-core/scene-reader-core.ts': 'readHeadScene: folds the pending deltas',
    'features/scenes/scene-reader-v2.ts': 'readV2Object: the open prefetch, handed to the cloud store',
  }
  assert.deepEqual(callers(/\breadCurrentObject\s*[<(]/), Object.keys(allowed).sort())
  for (const path of ['features/board-core/cloud-scene-store.ts', 'features/board-core/scene-reader-core.ts'])
    assert.match(files.get(path)!, /\.listDeltas\(/, `${path} reads the deltas`)
  // The prefetched object reaches the store with the prefetched deltas (or the store reads them).
  assert.match(files.get('features/editor/persistence/v2/board-open.ts')!, /\breadV2Deltas\(/)
})

void test('scene objects are decoded only on those paths and for history previews (versions are bases)', () => {
  assert.deepEqual(callers(/\bdecodeSceneObject(?:OffThread)?\s*\(/), [
    'features/board-core/cloud-object.ts',
    'features/board-core/format.ts',
    'features/board-core/history-client.ts',
    'features/board-core/scene-decode.ts',
    'features/board-core/scene-decode.worker.ts',
  ])
  assert.deepEqual(callers(/\.getObject\(/), [
    'features/board-core/cloud-files.ts',
    'features/board-core/cloud-object.ts',
    'features/board-core/history-client.ts',
    'features/board-core/object-cache.ts',
  ])
})

void test('every head listener also listens to the deltas; no raw listener on a head document', () => {
  const headListeners = callers(/\.watchHead\(/).filter((path) => path !== 'features/board-core/object-cache.ts')
  assert.deepEqual(headListeners, [
    'features/board-core/scene-reader-core.ts',
    'features/board-core/v2-board-session.ts',
  ])
  for (const path of headListeners) assert.match(files.get(path)!, /\.watchDeltas\(/, `${path} watches the deltas`)
  const rawHeadListeners = [...files]
    .filter(
      ([path, text]) =>
        path !== 'features/board-core/firebase-cloud-backend.ts' &&
        /sceneHeadPath\(/.test(text) &&
        /onSnapshot\(/.test(text),
    )
    .map(([path]) => path)
  assert.deepEqual(rawHeadListeners, [], 'use watchHeadScene (or the session) instead of onSnapshot on sceneHeads/{id}')
  // The presentation follows the board through watchV2Scene → watchHeadScene.
  assert.match(files.get('features/sharing/sharing-service.ts')!, /\bwatchV2Scene\(/)
})
