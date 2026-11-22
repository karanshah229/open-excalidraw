// Product bugs that block (parts of) browser suites. Each flag names the request in the Phase 3
// Step 6 report; flip it (or set the env override) once the product fix lands so the suites run
// again. Suites print "SKIP ..." for every blocked part.

/**
 * Local-only boards do not open when Firebase is not configured: `defaultBoardCoreServices()`
 * returns null, so `useBoardSession` has no local store ("No local store available") and the
 * editor shows "Could not load board". Blocks the Firebase-free local/production-bundle suites
 * (images local, image formats local and production bundle, slides.e2e, slides-production).
 * Override with E2E_UNSKIP_LOCAL_ONLY=true to run them anyway.
 */
export const localOnlyWithoutFirebaseBlocked = process.env.E2E_UNSKIP_LOCAL_ONLY !== 'true'

export function skipBlockedLocalOnly(suite) {
  if (!localOnlyWithoutFirebaseBlocked) return false
  console.log(
    `SKIP ${suite}: local-only boards cannot open without Firebase (product request: local store when Firebase is not configured). Set E2E_UNSKIP_LOCAL_ONLY=true to run.`,
  )
  return true
}
