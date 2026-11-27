// Private Vite dev server for the core stress suite: http://127.0.0.1:9390, dev Firebase (mode
// "development", the app's own vite.config.ts). No HMR, no file watching and its own dependency
// cache, so edits other agents make to the shared working tree do not reload pages mid-run.
//   node tests/v2-dev/core-vite-server.mjs      then   V2_DEV_BASE=http://127.0.0.1:9390 node tests/v2-dev/core-stress.mjs ...
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { repoRoot } from './dev-env.mjs'

const appRoot = join(repoRoot, 'apps', 'whiteboard')
const { createServer } = await import(pathToFileURL(join(appRoot, 'node_modules', 'vite', 'dist', 'node', 'index.js')).href)
const server = await createServer({
  root: appRoot,
  configFile: join(appRoot, 'vite.config.ts'),
  mode: 'development',
  cacheDir: join(appRoot, 'node_modules', '.vite-core-stress'),
  server: { host: '127.0.0.1', port: Number(process.env.V2_PRIVATE_VITE_PORT ?? 9390), strictPort: true, hmr: false, watch: { ignored: ['**/*'] } },
})
await server.listen()
console.log(`core-vite ready http://127.0.0.1:${process.env.V2_PRIVATE_VITE_PORT ?? 9390}`)
