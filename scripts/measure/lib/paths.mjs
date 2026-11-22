import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

/** Repository that holds the harness (scripts/measure/lib -> ../../..). */
export const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../..')
/** Scratch output (git-ignored). */
export const WORK_DIR = resolve(ROOT, '.system_generated/measure')
export const METRICS_DIR = resolve(ROOT, 'docs/rework/metrics')
export const EMULATOR_CONFIG = resolve(ROOT, 'measure.firebase.json')
export const PROJECT_ID = 'demo-measure'
export const CHROME_PATH =
  process.env.CHROME_PATH ||
  (process.platform === 'win32'
    ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
    : process.platform === 'darwin'
      ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
      : '/usr/bin/google-chrome')

/**
 * The source tree being measured. Defaults to the working tree; `--ref <commit>` points
 * it at a `git archive` snapshot (see lib/snapshot.mjs) so concurrent edits by other
 * people do not leak into a measurement.
 */
let sourceRoot = ROOT
export const setSourceRoot = (dir) => (sourceRoot = dir)
export const src = (...parts) => resolve(sourceRoot, ...parts)
export const appDir = () => src('apps/whiteboard')
