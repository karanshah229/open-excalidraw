/**
 * The board editor route chunk (with the editor library). It is not part of the app shell: a board
 * URL starts loading it at startup (router.tsx), other pages only prefetch its files at idle
 * priority (vite.config.ts `editorChunkHintsPlugin`). It is never evaluated on hover or while a
 * dialog is open: evaluating the editor library is one long task that would delay that
 * interaction's next frame.
 */
let pending: Promise<typeof import('./board-editor')> | undefined

export function loadBoardEditor() {
  pending ??= import('./board-editor')
  pending.catch(() => {
    pending = undefined
  })
  return pending
}
