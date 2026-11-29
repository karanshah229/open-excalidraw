// Unit tests: the editor's scene observation (features/scene/scene-session.ts) publishes a new
// snapshot exactly when the old string fingerprint changed, without building it per frame (item 11).
import assert from 'node:assert/strict'
import test from 'node:test'
import { createSceneSession } from '../../apps/whiteboard/src/features/scene/scene-session'

const element = (id: string, version = 1, versionNonce = 1, isDeleted = false) =>
  ({ id, version, versionNonce, isDeleted, type: 'rectangle', x: 0 }) as any

function setup() {
  const session = createSceneSession()
  let notified = 0
  session.subscribe(() => notified++)
  return { session, count: () => notified }
}

void test('scene session publishes on any id, version, versionNonce, isDeleted, theme, background or files change', () => {
  const { session, count } = setup()
  const appState = { viewBackgroundColor: '#fff', theme: 'light' as const }
  const a = element('a')
  const b = element('b')
  session.publish([a, b], appState, {})
  assert.equal(count(), 1, 'first publish')
  assert.deepEqual(session.getSnapshot().elements, [a, b])

  session.publish([a, b], appState, {})
  session.publish([{ ...a }, { ...b }], { ...appState }, {})
  assert.equal(count(), 1, 'identical frames (same stamps, new objects) are skipped')

  const changes: Array<[string, () => void]> = [
    ['id', () => session.publish([a, element('c')], appState, {})],
    ['version', () => session.publish([a, element('c', 2)], appState, {})],
    ['versionNonce', () => session.publish([a, element('c', 2, 9)], appState, {})],
    ['isDeleted', () => session.publish([a, element('c', 2, 9, true)], appState, {})],
    ['length', () => session.publish([a], appState, {})],
    ['background', () => session.publish([a], { ...appState, viewBackgroundColor: '#000' }, {})],
    ['theme', () => session.publish([a], { viewBackgroundColor: '#000', theme: 'dark' }, {})],
    ['file', () => session.publish([a], { viewBackgroundColor: '#000', theme: 'dark' }, { f: { id: 'f', dataURL: '' } as any })],
    ['file bytes', () => session.publish([a], { viewBackgroundColor: '#000', theme: 'dark' }, { f: { id: 'f', dataURL: 'data:x' } as any })],
  ]
  for (const [label, run] of changes) {
    const before = count()
    run()
    assert.equal(count(), before + 1, `${label} change publishes`)
    run()
    assert.equal(count(), before + 1, `${label}: the same frame again is skipped`)
  }
  assert.equal(session.getSnapshot().theme, 'dark')
  assert.equal(session.getSnapshot().background, '#000')
})

void test('scene session: an element mutated in place (Excalidraw mutateElement) is still seen as a change', () => {
  const { session, count } = setup()
  const appState = { viewBackgroundColor: '#fff' }
  const stroke = element('s')
  const scene = [element('a'), stroke]
  session.publish(scene, appState, {})
  stroke.version = 2
  stroke.versionNonce = 5
  session.publish(scene, appState, {})
  assert.equal(count(), 2)
  assert.notEqual(session.getSnapshot().elements, scene, 'the snapshot is a copy of the array')
})
