/**
 * Open-path milestones for the measurement harness (`performance.mark('open:<name>')`), recorded
 * only in DEV / emulator builds. Never on a production critical path.
 */
const enabled =
  typeof performance !== 'undefined' &&
  typeof performance.mark === 'function' &&
  (import.meta.env?.DEV || import.meta.env?.VITE_USE_FIREBASE_EMULATOR === 'true')

export function openMark(name: string): void {
  if (!enabled) return
  try {
    performance.mark(`open:${name}`)
  } catch {
    /* marks are diagnostics only */
  }
}
