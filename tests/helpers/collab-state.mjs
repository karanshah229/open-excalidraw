// v2 live-collaboration observables for browser suites (replaces v1's
// window.__lazyCollab.activeSessions and the RTDB lobby reads).
//
// - window.__boardCoreV2 (DEV/emulator builds): roomMode ('solo' | 'collab'), peers (other
//   sessions with presence), spectator, status, boardId.
// - rooms/{boardId}/sessions: the lazy room's session list, own session included (B56: a solo
//   board subscribes to this list only). Read through the app's RTDB client.
// - The ".collab-transition-banner" element is the user-visible solo -> collab transition.
// - Remote cursors are Excalidraw's appState.collaborators (what the canvas renders).

/** Snapshot of the collaboration state of the board open in `page`. */
export function collabState(page) {
  return page.evaluate(async () => {
    const core = window.__boardCoreV2
    let sessions = null
    if (core?.boardId) {
      try {
        const { readRoomSessionsForRegression } = await import('/tests/regression-fixture.ts')
        sessions = Object.keys(await readRoomSessionsForRegression(core.boardId)).length
      } catch {
        sessions = null
      }
    }
    return {
      boardId: core?.boardId ?? null,
      roomMode: core?.roomMode ?? null,
      collab: core?.roomMode === 'collab',
      peers: core?.peers ?? 0,
      spectator: Boolean(core?.spectator),
      status: core?.status?.kind ?? null,
      pending: Boolean(core?.status?.pending),
      sessions,
      transitioning: Boolean(document.querySelector('.collab-transition-banner')),
    }
  })
}

/** Waits until the page is in live collaboration with at least `peers` other sessions. */
export function waitForCollab(page, peers = 1, timeout = 30_000) {
  return page.waitForFunction(
    (expected) =>
      window.__boardCoreV2?.roomMode === 'collab' &&
      window.__boardCoreV2.peers >= expected &&
      !document.querySelector('.collab-transition-banner'),
    { timeout },
    peers,
  )
}

/** Waits until the page is back in solo mode (no live room channels). */
export function waitForSolo(page, timeout = 30_000) {
  return page.waitForFunction(() => window.__boardCoreV2?.roomMode === 'solo', { timeout })
}

/** Remote collaborators Excalidraw renders (appState.collaborators), without the own session. */
export function renderedCollaborators(page) {
  return page.evaluate(() => {
    const collaborators = window.__excalidrawAPI?.getAppState().collaborators
    if (!collaborators) return []
    return [...collaborators.entries()].map(([id, value]) => ({
      id,
      username: value.username ?? null,
      pointer: value.pointer ? { x: value.pointer.x, y: value.pointer.y } : null,
      selectedElementIds: Object.keys(value.selectedElementIds ?? {}),
      isCurrentUser: Boolean(value.isCurrentUser),
    }))
  })
}

/** True when an RTDB frame path is a live-room channel (element records or presence). */
export function isLiveRoomPath(path) {
  return /^rooms\/[^/]+\/(elements|presence)(\/|$)/.test(String(path ?? '').replace(/^\//, ''))
}
