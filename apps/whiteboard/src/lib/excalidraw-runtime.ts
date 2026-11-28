/**
 * The editor library (Excalidraw) is loaded on demand: the app shell and the workspace page do
 * not import it, so their first paint does not wait for it. Whatever renders board content first
 * awaits `ensureWhiteboardFonts()` so the custom font ids saved in scenes resolve.
 */
let fonts: Promise<void> | undefined

export function ensureWhiteboardFonts(): Promise<void> {
  fonts ??= import('../features/fonts/whiteboard-fonts').then((module) => module.registerWhiteboardFonts())
  fonts.catch(() => {
    fonts = undefined
  })
  return fonts
}
