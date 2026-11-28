// Private Vite dev server for the core stress suite: http://127.0.0.1:9390, dev Firebase (mode
// "development", the app's own vite.config.ts). No HMR, no file watching and its own dependency
// cache, so edits other agents make to the shared working tree do not reload pages mid-run.
//   node tests/v2-dev/core-vite-server.mjs      then   V2_DEV_BASE=http://127.0.0.1:9390 node tests/v2-dev/core-stress.mjs ...
// Before/after runs: CORE_VITE_GIT_REF=<ref> CORE_VITE_GIT_FILES=<repo paths, comma-separated>
// serves those source files as they are at <ref> (git show), everything else from the working tree.
import { execFileSync } from 'node:child_process'
import { join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { repoRoot } from './dev-env.mjs'

const appRoot = join(repoRoot, 'apps', 'whiteboard')
const { createServer } = await import(pathToFileURL(join(appRoot, 'node_modules', 'vite', 'dist', 'node', 'index.js')).href)

const gitRef = process.env.CORE_VITE_GIT_REF
const gitFiles = new Set((process.env.CORE_VITE_GIT_FILES ?? '').split(',').map((f) => f.trim()).filter(Boolean))
/** Serves selected files from a git ref (a plain `load` hook; the TS transform still runs on them). */
const gitRefPlugin = {
  name: 'core-git-ref-files',
  enforce: 'pre',
  load(id) {
    if (!gitRef) return null
    const file = relative(repoRoot, id.split('?')[0]).split(sep).join('/')
    if (!gitFiles.has(file)) return null
    let source = ''
    try {
      source = execFileSync('git', ['show', `${gitRef}:${file}`], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 << 20 })
    } catch {
      return 'export {}' // a file that does not exist at that ref (only imported by new files)
    }
    console.log(`core-vite: ${file} from ${gitRef}`)
    return source
  },
}

const server = await createServer({
  root: appRoot,
  configFile: join(appRoot, 'vite.config.ts'),
  mode: 'development',
  cacheDir: join(appRoot, 'node_modules', '.vite-core-stress'),
  plugins: gitRef ? [gitRefPlugin] : [],
  server: { host: '127.0.0.1', port: Number(process.env.V2_PRIVATE_VITE_PORT ?? 9390), strictPort: true, hmr: false, watch: { ignored: ['**/*'] } },
})
await server.listen()
console.log(`core-vite ready http://127.0.0.1:${process.env.V2_PRIVATE_VITE_PORT ?? 9390}${gitRef ? ` (${gitFiles.size} files from ${gitRef})` : ''}`)
