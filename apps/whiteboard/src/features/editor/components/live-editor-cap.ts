import { MAX_LIVE_EDITORS } from '../../board-core/format'

/** DEV / emulator builds only: tests lower the cap so the spectator view is reachable. */
export const LIVE_EDITOR_CAP_KEY = 'board-core:max-live-editors'

/**
 * The live editor cap this tab's session uses: MAX_LIVE_EDITORS, or the DEV override that
 * `use-board-persistence.ts` (liveEditorCapOverride) passes to the session.
 */
export function liveEditorCap(): number {
  if (!import.meta.env.DEV && import.meta.env.VITE_USE_FIREBASE_EMULATOR !== 'true') return MAX_LIVE_EDITORS
  try {
    const value = Number(window.localStorage.getItem(LIVE_EDITOR_CAP_KEY))
    return Number.isInteger(value) && value > 0 ? value : MAX_LIVE_EDITORS
  } catch {
    return MAX_LIVE_EDITORS
  }
}
