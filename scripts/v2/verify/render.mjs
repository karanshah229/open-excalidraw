/**
 * Renders old and new drawings to PNG with the app's own Excalidraw (apps/whiteboard's
 * @excalidraw/excalidraw 0.18.1 with the repository patch) and fonts, in headless Chrome, and
 * counts differing pixels. A Vite dev server on apps/whiteboard serves
 * apps/whiteboard/tests/verify-render.html (fonts from the package and public/fonts). The page may
 * load only from that server: every other request is aborted, so board content never leaves the
 * machine and Excalidraw cannot fall back to its font CDN.
 */
import { mkdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export async function startRenderer({ repoRoot, port = 5287, chromePath }) {
  const appRoot = join(repoRoot, 'apps', 'whiteboard')
  const appRequire = createRequire(join(appRoot, 'package.json'))
  const { createServer } = await import(pathToFileURL(appRequire.resolve('vite')).href)
  const rootRequire = createRequire(join(repoRoot, 'package.json'))
  const puppeteer = (await import(pathToFileURL(rootRequire.resolve('puppeteer-core')).href)).default
  const cacheDir = join(tmpdir(), 'oe-verify-boards-vite')
  await mkdir(cacheDir, { recursive: true })
  // Own dependency cache: the app's dev server (another process) keeps node_modules/.vite.
  const server = await createServer({
    root: appRoot,
    mode: 'verify',
    cacheDir,
    logLevel: 'error',
    server: { host: '127.0.0.1', port, strictPort: true, hmr: false },
  })
  await server.listen()
  const origin = `http://127.0.0.1:${port}`
  let browser
  try {
    browser = await puppeteer.launch({ executablePath: chromePath, headless: true, args: ['--no-first-run'] })
    const page = await browser.newPage()
    const blocked = new Set()
    await page.setRequestInterception(true)
    page.on('request', (request) => {
      const url = request.url()
      if (url.startsWith(`${origin}/`) || url.startsWith('data:') || url.startsWith('blob:'))
        return void request.continue()
      blocked.add(new URL(url).origin)
      void request.abort()
    })
    const errors = []
    page.on('pageerror', (error) => errors.push(String(error?.message ?? error)))
    await page.goto(`${origin}/tests/verify-render.html`, { waitUntil: 'load', timeout: 180_000 })
    // The first visit may optimize dependencies and reload once.
    await page.waitForFunction(() => typeof window.__verifyRender === 'function', { timeout: 180_000 })
    return {
      blockedOrigins: () => [...blocked],
      pageErrors: () => [...errors],
      /** `old`, `next`: `{ elements, appState, files: { id: { id, mimeType, dataURL } } }`. */
      async render(old, next, options) {
        return page.evaluate((a, b, o) => window.__verifyRender(a, b, o), old, next, options)
      },
      async close() {
        await browser.close().catch(() => {})
        await server.close()
      },
    }
  } catch (error) {
    await browser?.close().catch(() => {})
    await server.close()
    throw error
  }
}
