// The two code scopes every proof metric is reported for. The SAME patterns are applied to the
// old tree (aa5fa0b) and the new tree, so neither side is hand-picked.
//
// whole: all production source under the four source roots (what ships), tests excluded.
// core:  the board core = the code that loads, saves, merges, syncs live, versions and shares
//        board content, client and server. Old core: the editor route (it held the whole
//        persistence pipeline), scenes, history, collaboration, assets, sharing scene sync,
//        workspace history/loading, and the v1 Cloud Functions (board-*, scene-*). New core: the
//        editor feature (split out of the route), board-core, editor/persistence/v2, the same
//        surviving files, and functions/src/v2.
// tests: test code, reported separately (never mixed into whole or core).
export const SOURCE_ROOTS = ['apps/whiteboard/src', 'functions/src', 'packages/storage/src', 'packages/mcp/src']
export const LANG_INCLUSIONS = ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx', '**/*.mjs', '**/*.cjs']
export const PROD_EXCLUSIONS = [
  // node_modules, dist and functions/lib are outside the source roots; listed for safety.
  // (No `**/lib/**`: apps/whiteboard/src/lib is real source.)
  '**/node_modules/**',
  '**/dist/**',
  'functions/lib/**',
  '**/*.d.ts',
  '**/*.test.*',
  '**/*.spec.*',
  '**/__tests__/**',
]
export const CORE_PATTERNS = [
  'apps/whiteboard/src/routes/board-editor.tsx',
  'apps/whiteboard/src/features/editor/**',
  'apps/whiteboard/src/features/board-core/**',
  'apps/whiteboard/src/features/scene/**',
  'apps/whiteboard/src/features/scenes/**',
  'apps/whiteboard/src/features/collaboration/**',
  'apps/whiteboard/src/features/history/**',
  'apps/whiteboard/src/features/assets/**',
  'apps/whiteboard/src/features/sharing/sharing-service.ts',
  'apps/whiteboard/src/features/sharing/shared-scene-drafts.ts',
  'apps/whiteboard/src/features/workspace/workspace-api.ts',
  'apps/whiteboard/src/features/workspace/history-sync.ts',
  'apps/whiteboard/src/features/workspace/board-loading.ts',
  'apps/whiteboard/src/components/sync-status-dropdown.tsx',
  'apps/whiteboard/src/components/use-history-sync-status.ts',
  'functions/src/board-*.ts',
  'functions/src/scene-*.ts',
  'functions/src/v2/**',
]
export const TEST_ROOTS = ['tests', 'apps/whiteboard/tests']
export const TEST_EXCLUSIONS = ['**/node_modules/**', '**/fixtures/**/*.json', '**/*.d.ts']

/** Glob (Sonar-style: `**`, `*`) to a RegExp over repo-relative forward-slash paths. */
export function globToRegExp(glob) {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*' && glob[i + 1] === '*') {
      re += '.*'
      i++
      if (glob[i + 1] === '/') i++
    } else if (c === '*') re += '[^/]*'
    else if ('.+?^${}()|[]\\'.includes(c)) re += `\\${c}`
    else re += c
  }
  return new RegExp(`^${re}$`)
}

const CORE_RE = CORE_PATTERNS.map(globToRegExp)
export const inCore = (relPath) => CORE_RE.some((r) => r.test(relPath))
