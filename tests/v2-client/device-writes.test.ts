// Unit tests: accepted cloud scenes (a peer's deltas, about one a second under collaboration) are
// written to the device at most once per interval, the newest one wins and flush writes at once.
import assert from 'node:assert/strict'
import test from 'node:test'
import type { BoardScene } from '../../apps/whiteboard/src/features/board-core/board-session'
import type { LocalSceneStore } from '../../apps/whiteboard/src/features/board-core/local-scene-store'
import { systemClock } from '../../apps/whiteboard/src/features/board-core/runtime'
import { DeviceWrites } from '../../apps/whiteboard/src/features/board-core/session-device-writes'
import { el, sleep, waitFor, type El } from './fakes'

function harness(writeMs: number) {
  const written: { revision: number | null; at: number }[] = []
  const local = {
    writeCloudScene: async (_scene: BoardScene<El>, revision: number | null) => {
      // When the write starts: the interval is between starts (a busy machine delays completions).
      const at = Date.now()
      await sleep(writeMs)
      written.push({ revision, at })
      return { pending: false }
    },
  } as unknown as LocalSceneStore<El>
  const devices = new DeviceWrites<El>({
    local,
    clock: systemClock,
    writeOptions: { minIntervalMs: 150, maxIntervalMs: 400 },
    view: () => ({ elements: [], appState: {}, files: {} }),
    isDirty: () => false,
    notDownloaded: () => false,
    recorded: () => {},
    settled: () => {},
  })
  const scene = (revision: number): BoardScene<El> => ({ elements: [el(`e${revision}`, 1, 1)], appState: {}, files: {} })
  return { devices, written, scene }
}

void test('a steady stream of cloud scenes is written at most once per interval; the newest wins', async () => {
  const { devices, written, scene } = harness(5)
  const start = Date.now()
  for (let revision = 1; revision <= 30; revision++) {
    devices.scheduleCloudScene(scene(revision), revision, 5)
    await sleep(20)
  }
  // About 600 ms of deltas (more where timers are coarse): one write per 150 ms at most, not one per delta.
  const allowed = Math.floor((Date.now() - start) / 140) + 1
  assert.ok(written.length <= allowed, `wrote ${written.length} times in ${Date.now() - start} ms`)
  for (let index = 1; index < written.length; index++)
    assert.ok(written[index].at - written[index - 1].at >= 140, 'writes are an interval apart')
  await waitFor(() => written.at(-1)?.revision === 30, 2000, 'the newest scene')
  assert.ok(Date.now() - start < 2000)
})

void test('a slow write stretches the interval to three times its duration (capped)', async () => {
  const { devices, written, scene } = harness(100)
  for (let revision = 1; revision <= 20; revision++) {
    devices.scheduleCloudScene(scene(revision), revision, 5)
    await sleep(25)
  }
  await waitFor(() => written.at(-1)?.revision === 20, 3000, 'the newest scene')
  for (let index = 1; index < written.length; index++)
    assert.ok(written[index].at - written[index - 1].at >= 290, 'about 300 ms apart')
})

void test('flush writes a waiting cloud scene at once, also while a write is running', async () => {
  const { devices, written, scene } = harness(30)
  devices.scheduleCloudScene(scene(1), 1, 0)
  await sleep(10) // revision 1 is being written
  devices.scheduleCloudScene(scene(2), 2, 0)
  await devices.flush()
  assert.deepEqual(
    written.map((write) => write.revision),
    [1, 2],
  )
  // A quiet scene after an interval is written after its own short delay.
  await sleep(200)
  devices.scheduleCloudScene(scene(3), 3, 5)
  await waitFor(() => written.length === 3, 500, 'the third write')
})
