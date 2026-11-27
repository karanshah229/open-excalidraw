// A "session" is one isolated browser context (own cookies, IndexedDB and cache) with a
// page that has network accounting, the sync-status recorder and error capture attached.
import { attachRecorder } from './network.mjs'
import { seedSignedInUser } from './adapters/auth.mjs'
import { installStatusRecorder } from './adapters/editor.mjs'

export async function openSession(env, { user = null, label = 'session' } = {}) {
  const context = await env.browser.createBrowserContext()
  const page = await context.newPage()
  page.setDefaultTimeout(90_000)
  await page.setViewport({ width: 1440, height: 900 })
  const errors = []
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message.slice(0, 200)}`))
  page.on('console', (m) => {
    // The MCP bridge socket is intentionally unreachable in the measure env; ignore its noise.
    if (m.type() === 'error' && !/ws:\/\/127\.0\.0\.1:9399|ERR_CONNECTION_REFUSED/.test(m.text()))
      errors.push(`console: ${m.text().slice(0, 200)}`)
  })
  page.on('dialog', (d) => d.accept().catch(() => {}))
  await installStatusRecorder(page)
  const net = await attachRecorder(page, env.classify)
  if (user?.ensureFresh) await user.ensureFresh()
  if (user) await seedSignedInUser(page, env.appUrl, user)
  return {
    label,
    context,
    page,
    net,
    errors,
    async close() {
      if (env.onSessionClose) await env.onSessionClose(this).catch(() => {})
      await net.detach()
      await context.close().catch(() => {})
    },
  }
}
