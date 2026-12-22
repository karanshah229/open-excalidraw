// Unit tests: live-room element writes (dev stress 2026-11-27, findings 6 and 7).
//   node packages/mcp/node_modules/tsx/dist/cli.mjs --test tests/v2-client/live-room.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { MAX_ROOM_ELEMENT_DATA_CHARS } from '../../apps/whiteboard/src/features/board-core/format'
import { ELEMENT_WRITE_INTERVAL_MS, LiveRoomController } from '../../apps/whiteboard/src/features/board-core/live-room'
import { serializeElement } from '../../apps/whiteboard/src/features/board-core/room-transport'
import type { Clock, TimerHandle } from '../../apps/whiteboard/src/features/board-core/runtime'
import { FakeRoomServer, FakeRoomTransport, el, waitFor } from './fakes'

function manualClock() {
  let now = 1_000_000
  let next = 0
  const timers = new Map<number, { at: number; callback: () => void }>()
  const clock: Clock & { advance(ms: number): void } = {
    now: () => now,
    random: () => 0.5,
    setTimeout: (callback, ms) => {
      timers.set(++next, { at: now + ms, callback })
      return next as unknown as TimerHandle
    },
    clearTimeout: (handle) => {
      timers.delete(handle as unknown as number)
    },
    advance(ms) {
      const end = now + ms
      for (;;) {
        const due = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        timers.delete(due[0])
        now = Math.max(now, due[1].at)
        due[1].callback()
      }
      now = end
    },
  }
  return clock
}

async function collabRoom() {
  const server = new FakeRoomServer()
  const transport = new FakeRoomTransport(server, 'user-a')
  const clock = manualClock()
  const room = new LiveRoomController<any>({
    transport,
    identity: { uid: 'user-a', name: 'A', color: '#f00' },
    getRole: () => 'owner',
    getElements: () => [],
    onRemoteElements: () => {},
    clock,
    activity: { subscribe: () => () => {} },
  })
  room.start()
  const peer = new FakeRoomTransport(server, 'user-b')
  await peer.joinSession({ uid: 'user-b', joinedAt: 0, canEdit: true })
  await waitFor(() => room.mode$.get() === 'collab', 2000, 'collab')
  return { server, transport, clock, room }
}

void test('live writes of one element are throttled to ~15 Hz and the final frame always reaches the room', async () => {
  const { server, transport, clock, room } = await collabRoom()
  // A 240-point freedraw stroke: 60 frames, 16 ms apart, 4 points per frame.
  let stroke: any = el('stroke', 1, 1, { type: 'freedraw', points: [[0, 0]] })
  room.broadcast([stroke])
  for (let frame = 1; frame <= 60; frame++) {
    clock.advance(16)
    const points = [...stroke.points, [frame, 0], [frame, 1], [frame, 2], [frame, 3]]
    stroke = { ...stroke, version: stroke.version + 1, versionNonce: 100 + frame, points }
    room.broadcast([stroke])
  }
  const duringStroke = transport.writes.filter((w) => w.id === 'stroke').length
  clock.advance(ELEMENT_WRITE_INTERVAL_MS)
  const writes = transport.writes.filter((w) => w.id === 'stroke')
  const strokeMs = 60 * 16
  assert.ok(writes.length <= Math.ceil(strokeMs / ELEMENT_WRITE_INTERVAL_MS) + 2, `${writes.length} writes`)
  assert.ok(writes.length >= 10, `peers still see the stroke progress (${writes.length} writes)`)
  assert.ok(duringStroke < writes.length, 'the last frame was held back and written by the trailing timer')
  assert.equal(writes.at(-1)!.record.version, stroke.version, 'the final frame was written')
  assert.equal(server.elements.get('stroke')!.version, stroke.version, 'the room holds the final frame')
  assert.equal(JSON.parse(server.elements.get('stroke')!.data).points.length, 241)
  // A later discrete edit is written at once (no added latency).
  clock.advance(500)
  const before = transport.writes.length
  room.broadcast([{ ...stroke, version: stroke.version + 1, versionNonce: 7, x: 40 }])
  assert.equal(transport.writes.length, before + 1)
  // Different elements do not hold each other back.
  room.broadcast([el('other', 1, 1)])
  assert.equal(transport.writes.at(-1)!.id, 'other')
  await room.stop()
})

void test('the live record limit is the RTDB rule; larger elements are not sent live, warned once, never retried', async () => {
  const rules = JSON.parse(readFileSync(new URL('../../database.rules.json', import.meta.url), 'utf8'))
  const dataRule: string = rules.rules.rooms.$boardId.elements.$elementId.data['.validate']
  const ruleLimit = Number(/length <= (\d+)/.exec(dataRule)?.[1])
  assert.equal(MAX_ROOM_ELEMENT_DATA_CHARS, ruleLimit, 'client limit equals database.rules.json')

  const { transport, clock, room } = await collabRoom()
  const sized = (id: string, chars: number, version = 1) => {
    const base = el(id, version, version, { text: '' })
    const element = { ...base, text: 'x'.repeat(chars - serializeElement(base).length) }
    assert.equal(serializeElement(element).length, chars)
    return element
  }
  const warnings: unknown[] = []
  const warn = console.warn
  console.warn = (...args: unknown[]) => void warnings.push(args)
  try {
    room.broadcast([sized('fits', MAX_ROOM_ELEMENT_DATA_CHARS)])
    assert.deepEqual(
      transport.writes.map((w) => w.id),
      ['fits'],
      'a record at the limit is written',
    )
    for (let version = 1; version <= 3; version++) {
      room.broadcast([sized('huge', MAX_ROOM_ELEMENT_DATA_CHARS + 1, version)])
      clock.advance(ELEMENT_WRITE_INTERVAL_MS)
    }
    assert.ok(
      transport.writes.every((w) => w.id !== 'huge'),
      'over the limit: no write (it would be denied); peers get it from the head',
    )
    assert.equal(warnings.length, 1, 'one warning per element, not per frame')
  } finally {
    console.warn = warn
  }
  await room.stop()
})

void test('while disconnected, live writes are held and only the newest per element is written on reconnect', async () => {
  // The RTDB SDK queues writes made offline and replays every one on reconnect, so peers saw minutes
  // of stale in-between states (chaos stress: a tab offline 6 min, 2026-12-22).
  const { server, transport, clock, room } = await collabRoom()
  transport.disconnect()
  const before = transport.writes.length
  let x: any = el('x', 1, 1)
  for (let step = 2; step <= 30; step++) {
    clock.advance(200)
    x = { ...x, version: step, versionNonce: 100 + step, x: step }
    room.broadcast([x])
  }
  room.broadcast([el('y', 1, 1)])
  clock.advance(200)
  room.broadcast([el('y', 2, 2, { isDeleted: true })])
  clock.advance(5_000)
  assert.equal(transport.writes.length, before, 'nothing is written while disconnected')
  transport.reconnect()
  clock.advance(ELEMENT_WRITE_INTERVAL_MS)
  await waitFor(() => server.elements.get('x')?.version === 30, 2000, 'the newest x reaches the room')
  const after = transport.writes.slice(before)
  assert.deepEqual(
    after.filter((w) => w.id === 'x').map((w) => w.record.version),
    [30],
    'one write of x, the newest: no in-between states replayed',
  )
  assert.deepEqual(
    after.filter((w) => w.id === 'y').map((w) => w.record.version),
    [2],
    'y is written once, deleted',
  )
  await room.stop()
})
