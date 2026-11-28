// Locations of the third-party proof tools. They are installed OUTSIDE the workspace's
// package.json (so the app's lockfile does not change) by `node scripts/proof/setup-tools.mjs`
// into .system_generated/proof-tools/ (git-ignored).
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ROOT } from '../../measure/lib/paths.mjs'

export const TOOLS_DIR = resolve(ROOT, '.system_generated/proof-tools')
export const NODE_TOOLS = resolve(TOOLS_DIR, 'lh')
export const VERSIONS = {
  lighthouse: '13.6.0',
  webVitals: '5.3.0',
  sonarqube: '26.11.0.134175',
  sonarScanner: '8.3.1.16489',
}
export const SONAR_HOME = resolve(TOOLS_DIR, 'sq', `sonarqube-${VERSIONS.sonarqube}`)
export const SCANNER_HOME = resolve(TOOLS_DIR, 'sc', `sonar-scanner-${VERSIONS.sonarScanner}`)

function requireTool(rel) {
  const file = resolve(NODE_TOOLS, 'node_modules', rel)
  if (!existsSync(file)) throw new Error(`${rel} is missing; run: node scripts/proof/setup-tools.mjs`)
  return file
}

export const loadLighthouse = async () =>
  (await import(pathToFileURL(requireTool('lighthouse/core/index.js')).href)).default
export const loadDesktopConfig = async () =>
  (await import(pathToFileURL(requireTool('lighthouse/core/config/desktop-config.js')).href)).default
/** web-vitals IIFE build with attribution (defines a global `webVitals`). */
export const webVitalsSource = () => readFileSync(requireTool('web-vitals/dist/web-vitals.attribution.iife.js'), 'utf8')
export const toolVersion = (pkg) => {
  try {
    return JSON.parse(readFileSync(requireTool(`${pkg}/package.json`), 'utf8')).version
  } catch {
    return null
  }
}
