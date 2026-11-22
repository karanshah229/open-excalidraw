// Category A: static metrics.
import { measureLoc } from './loc.mjs'
import { measureComplexity } from './complexity.mjs'
import { measureFunctions, measureRules } from './backend-surface.mjs'
import { measureBundle } from './bundle.mjs'
import { measureDeps } from './deps.mjs'

/** Run one measurement; a failure is recorded as n/a with the reason instead of aborting. */
async function attempt(label, fn) {
  try {
    return await fn()
  } catch (error) {
    console.warn(`  [static] ${label} failed: ${error.message}`)
    return { value: 'n/a', reason: error.message.split('\n')[0] }
  }
}

export async function measureStatic({ log = console.log } = {}) {
  log('[static] source lines')
  const loc = await attempt('loc', measureLoc)
  log('[static] complexity and any')
  const { complexity, any } = await attempt('complexity', measureComplexity)
  log('[static] cloud functions and rules')
  const functions = await attempt('functions', measureFunctions)
  const rules = await attempt('rules', measureRules)
  log('[static] production bundle (vite build --mode measure)')
  const bundle = await attempt('bundle', measureBundle)
  const deps = await attempt('deps', measureDeps)
  return { loc, complexity, any, functions, rules, bundle, deps }
}
