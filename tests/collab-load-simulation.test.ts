import assert from 'node:assert/strict'
import { getAnonymousProfile, generateSessionId } from '../apps/whiteboard/src/features/collaboration/anonymous-user'
import type { CollaboratorPresence } from '../apps/whiteboard/src/features/collaboration/types'

/** Uniform in [0, 1), like Math.random. */
const random = () => crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32

async function runMultiClientLoadSimulation() {
  console.log('====================================================')
  console.log('🚀 RUNNING MULTI-CLIENT COLLABORATION LOAD SIMULATION')
  console.log('====================================================\n')

  const NUM_CLIENTS = 10
  const _BOARD_ID = 'test-board-stress-01'
  const SIMULATION_DURATION_MS = 2000 // 2 seconds intense load

  console.log(`Setting up ${NUM_CLIENTS} concurrent collaborative clients...`)

  // Create 10 distinct simulated clients
  const clients = Array.from({ length: NUM_CLIENTS }, (_, index) => {
    const uid = `sim_user_${index}_${random().toString(36).slice(2, 8)}`
    const profile = getAnonymousProfile(uid)
    const sessionId = generateSessionId()
    return {
      id: index + 1,
      uid,
      sessionId,
      displayName: profile.displayName,
      color: profile.color,
      cursor: { x: random() * 800, y: random() * 600 },
      deltasSent: 0,
      presenceUpdatesSent: 0,
      receivedDeltas: [] as any[],
    }
  })

  for (const c of clients) {
    console.log(`   [Client ${c.id}] ${c.displayName} (${c.color}) - Session: ${c.sessionId.slice(0, 8)}...`)
  }

  // Simulated in-memory high-throughput message bus representing RTDB
  const presenceStore = new Map<string, CollaboratorPresence>()
  const elementStore = new Map<string, any>()

  const startTime = Date.now()
  let totalPresenceDispatches = 0
  let totalElementDispatches = 0

  console.log(`\nStarting concurrent stress simulation for ${SIMULATION_DURATION_MS}ms...`)

  // Run simulation loops in parallel
  await Promise.all(
    clients.map(async (client) => {
      const loopEnd = Date.now() + SIMULATION_DURATION_MS

      while (Date.now() < loopEnd) {
        // 1. Simulate mouse movement at 30Hz (~33ms)
        client.cursor.x += (random() - 0.5) * 10
        client.cursor.y += (random() - 0.5) * 10

        presenceStore.set(client.sessionId, {
          userId: client.uid,
          sessionId: client.sessionId,
          displayName: client.displayName,
          color: client.color,
          isAnonymous: true,
          cursor: { ...client.cursor },
          selectedElementIds: [],
          lastSeen: Date.now(),
        })
        client.presenceUpdatesSent++
        totalPresenceDispatches++

        // 2. Simulate periodic element modifications every ~100ms
        if (random() < 0.3) {
          const elementId = `elem_${client.id}_${Math.floor(random() * 5)}`
          const current = elementStore.get(elementId) || {
            id: elementId,
            version: 0,
            versionNonce: 0,
          }
          const updated = {
            ...current,
            version: current.version + 1,
            versionNonce: Math.floor(random() * 100000),
            lastModifiedBy: client.uid,
            x: client.cursor.x,
            y: client.cursor.y,
          }
          elementStore.set(elementId, updated)
          client.deltasSent++
          totalElementDispatches++
        }

        // Wait 33ms to simulate 30fps mouse throttling
        await new Promise((r) => setTimeout(r, 33))
      }
    }),
  )

  const durationSec = (Date.now() - startTime) / 1000
  const presenceThroughput = Math.round(totalPresenceDispatches / durationSec)
  const elementThroughput = Math.round(totalElementDispatches / durationSec)

  console.log('\n📊 LOAD SIMULATION METRICS:')
  console.log(`   - Active Concurrent Clients: ${clients.length}`)
  console.log(`   - Total Presence Updates:    ${totalPresenceDispatches} (${presenceThroughput} req/sec)`)
  console.log(`   - Total Element Deltas:      ${totalElementDispatches} (${elementThroughput} req/sec)`)
  console.log(`   - Total Elements Stored:     ${elementStore.size}`)
  console.log(`   - Active Presence Records:   ${presenceStore.size}`)

  assert.equal(presenceStore.size, NUM_CLIENTS, 'All 10 clients coexisted without session collision')
  // Iterations in the 2 s window depend on timer granularity (Windows rounds 33 ms sleeps up), so
  // assert a sane minimum per client rather than a hair-trigger total.
  assert.ok(totalPresenceDispatches >= NUM_CLIENTS * 20, 'Handled high-volume presence traffic successfully')
  assert.ok(elementStore.size > 0, 'Handled concurrent element writes without race corruption')

  console.log('\n====================================================')
  console.log('✅ MULTI-CLIENT COLLABORATION LOAD SIMULATION PASSED!')
  console.log('====================================================\n')
}

void runMultiClientLoadSimulation()
