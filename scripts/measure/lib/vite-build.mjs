// Programmatic Vite builds of the whiteboard app in the `measure` mode
// (apps/whiteboard/.env.measure points the app at the measurement emulators).
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { appDir } from './paths.mjs'

// Windows: dynamic import() needs a file:// URL, not a raw D:\ path.
const loadVite = () => import(pathToFileURL(createRequire(`${appDir()}/package.json`).resolve('vite')).href)

/** Board core compiled into the app (`--core`); v1 builds stay byte-identical to before. */
let boardCore = 'v1'
export const setBoardCore = (core) => (boardCore = core)
/** Vite gives VITE_* variables already in process.env priority over .env files. */
async function withCoreEnv(work) {
  const previous = process.env.VITE_BOARD_CORE
  if (boardCore === 'v2') process.env.VITE_BOARD_CORE = 'v2'
  try {
    return await work()
  } finally {
    if (previous === undefined) delete process.env.VITE_BOARD_CORE
    else process.env.VITE_BOARD_CORE = previous
  }
}

/**
 * Build the app.
 * - `testHooks: false`: exactly the production bundle (used for bundle-size metrics).
 * - `testHooks: true`: same production bundle (minified, React production) but with
 *   `import.meta.env.DEV` forced on, so the app exposes `window.__excalidrawAPI`, which
 *   the runtime scenarios use to generate large scenes and read element ids.
 */
export async function buildApp({ outDir, testHooks = false }) {
  const { build } = await loadVite()
  const result = await withCoreEnv(() =>
    build({
      root: appDir(),
      mode: 'measure',
      logLevel: 'error',
      define: testHooks ? { 'import.meta.env.DEV': 'true' } : {},
      build: { outDir, emptyOutDir: true, reportCompressedSize: false },
    }),
  )
  return Array.isArray(result) ? result : [result]
}

/** Serve a built app with SPA fallback via `vite preview`. Returns { url, close }. */
export async function previewApp({ outDir, port }) {
  const { preview } = await loadVite()
  const server = await preview({
    root: appDir(),
    mode: 'measure',
    logLevel: 'error',
    build: { outDir },
    preview: { host: '127.0.0.1', port, strictPort: true },
  })
  return { url: `http://127.0.0.1:${port}`, close: () => server.close() }
}
