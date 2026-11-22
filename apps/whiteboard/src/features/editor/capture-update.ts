import type { CaptureUpdateAction } from '@excalidraw/excalidraw'

/**
 * `CaptureUpdateAction.NEVER` without importing Excalidraw at runtime, so
 * modules that apply remote scenes stay unit-testable in Node. Remote applies
 * must never enter the local undo stack (B41).
 */
export const CAPTURE_UPDATE_NEVER: typeof CaptureUpdateAction.NEVER = 'NEVER'
