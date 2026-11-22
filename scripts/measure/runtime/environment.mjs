// Brings up everything the runtime scenarios need: emulators, the test-hooks app build
// served by `vite preview`, and headless Chrome. One call, one stop().
import { resolve } from 'node:path'
import puppeteer from 'puppeteer-core'
import { WORK_DIR, CHROME_PATH } from '../lib/paths.mjs'
import { buildApp, previewApp } from '../lib/vite-build.mjs'
import { startEmulators, emulatorUrl } from './emulators.mjs'
import { createClassifier } from './adapters/network-classes.mjs'

export const APP_PORT = 9380 // inside this harness's port block (9300-9399)

export async function startEnvironment({ log = console.log, skipBuild = false } = {}) {
  const outDir = resolve(WORK_DIR, 'app-measure')
  if (!skipBuild) {
    log('[env] building app (measure mode, test hooks on)')
    await buildApp({ outDir, testHooks: true })
  }
  const emulators = await startEmulators({ log })
  let app
  let browser
  try {
    app = await previewApp({ outDir, port: APP_PORT })
    browser = await puppeteer.launch({
      executablePath: CHROME_PATH,
      headless: true,
      protocolTimeout: 600_000,
      args: [
        '--no-first-run',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
      ],
    })
  } catch (error) {
    await app?.close()
    await emulators.stop()
    throw error
  }
  log(`[env] app at ${app.url}`)
  return {
    config: emulators.config,
    appUrl: app.url,
    authUrl: emulatorUrl(emulators.config, 'auth'),
    browser,
    classify: createClassifier(emulators.config, app.url),
    emulatorLog: emulators.logPath,
    async stop() {
      await browser?.close().catch(() => {})
      await app?.close().catch(() => {})
      await emulators.stop()
    },
  }
}
