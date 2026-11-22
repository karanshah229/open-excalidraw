/**
 * Build-time selection of the board core (ADR 008 §2.4): `VITE_BOARD_CORE=v1`
 * (default) keeps the legacy chunked core; `v2` routes the editor and every
 * scene reader through `features/board-core`. Read once at module load so hook
 * selection never changes between renders.
 */
export type BoardCore = 'v1' | 'v2'

function readFlag(): BoardCore {
  let value: string | undefined
  try {
    // Literal `import.meta.env.VITE_BOARD_CORE` so Vite replaces it at build time.
    value = import.meta.env.VITE_BOARD_CORE
  } catch {
    value = undefined // Node (unit tests): no import.meta.env
  }
  if (value === undefined && typeof process !== 'undefined') value = process.env?.VITE_BOARD_CORE
  return value === 'v2' ? 'v2' : 'v1'
}

export const BOARD_CORE: BoardCore = readFlag()
export const isBoardCoreV2 = BOARD_CORE === 'v2'
