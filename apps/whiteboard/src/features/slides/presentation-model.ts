// Pure helpers of the shared presentation route (routes/presentation.tsx).
import type { BoardShareConfig } from '../sharing/sharing-service'
import type { SceneSnapshot } from '../scene/scene-session'

type Theme = 'light' | 'dark'

/** The shared board's scene in the shape the slide renderer takes; the board's own theme wins over the app's. */
export function presentationScene(config: BoardShareConfig | undefined, appTheme: Theme): SceneSnapshot | undefined {
  if (!config?.scene) return undefined
  const { appState } = config.scene
  return {
    elements: config.scene.elements as unknown as SceneSnapshot['elements'],
    files: (config.scene.files ?? {}) as SceneSnapshot['files'],
    background: String(appState.viewBackgroundColor ?? '#ffffff'),
    theme: appState.theme === 'dark' || appState.theme === 'light' ? appState.theme : appTheme,
  }
}

/** Perceived brightness (0–255) of a `#rgb` / `#rrggbb` colour; 255 for anything else. */
export function colorBrightness(color: string) {
  const hex = color.replace('#', '')
  const rgb =
    hex.length === 3
      ? hex
          .split('')
          .map((part) => part + part)
          .join('')
      : hex
  if (!/^[\da-f]{6}$/i.test(rgb)) return 255
  const channel = (offset: number) => Number.parseInt(rgb.slice(offset, offset + 2), 16)
  return (channel(0) * 299 + channel(2) * 587 + channel(4) * 114) / 1000
}

/** Dark chrome on dark slide backgrounds, otherwise the scene's (or app's) theme. */
export function presentationTheme(scene: SceneSnapshot | undefined, appTheme: Theme) {
  return colorBrightness(scene?.background ?? '#ffffff') < 128 ? 'dark' : (scene?.theme ?? appTheme)
}

export function presentationRole(config: BoardShareConfig, uid: string | undefined) {
  return config.effectiveRole ?? (config.ownerId === uid ? 'owner' : null)
}

/** Slides to pre-render, active first: all of a short deck, else the active slide and its neighbours. */
export function renderOrder(activeIndex: number, count: number) {
  if (count <= 10) return [activeIndex, ...Array.from({ length: count }, (_, i) => i).filter((i) => i !== activeIndex)]
  return [activeIndex, activeIndex - 1, activeIndex + 1].filter((i) => i >= 0 && i < count)
}

/** The slide a key press moves to (unclamped), or null when the key does not navigate. */
export function navigationTarget(key: string, index: number, count: number): number | null {
  if (key === 'Home') return 0
  if (key === 'End') return count - 1
  if (['ArrowRight', 'PageDown', ' '].includes(key)) return index + 1
  if (['ArrowLeft', 'PageUp'].includes(key)) return index - 1
  return null
}

/** hh:mm:ss */
export function formatClock(seconds: number) {
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, Math.floor(seconds) % 60]
    .map((part) => String(part).padStart(2, '0'))
    .join(':')
}
