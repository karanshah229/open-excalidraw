// Child process: load the compiled functions entry point and print its deployable
// endpoints as JSON. Isolated in a child because importing it runs initializeApp().
// Usage: node list-functions.child.mjs <path-to-functions/lib/index.js>
import { pathToFileURL } from 'node:url'

const mod = await import(pathToFileURL(process.argv[2]).href)
const endpoints = []
for (const [name, value] of Object.entries(mod)) {
  const endpoint = value?.__endpoint
  if (!endpoint) continue
  let trigger = 'other'
  if (endpoint.callableTrigger) trigger = 'callable'
  else if (endpoint.httpsTrigger) trigger = 'https'
  else if (endpoint.scheduleTrigger) trigger = 'scheduled'
  else if (endpoint.taskQueueTrigger) trigger = 'taskQueue'
  else if (endpoint.blockingTrigger) trigger = 'blocking'
  else if (endpoint.eventTrigger) trigger = `event:${endpoint.eventTrigger.eventType}`
  endpoints.push({ name, trigger })
}
process.stdout.write(JSON.stringify(endpoints))
process.exit(0)
