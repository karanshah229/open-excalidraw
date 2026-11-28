/**
 * The live room as the editor shows it: mode, peers and their cursors, the spectator flag and the
 * collaboration banner (B55).
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { CollaboratorPresence } from '../../collaboration'
import type { BoardSession, Peer, RoomMode, Subscribable } from '../../board-core/board-session'
import type { EditorRefs } from '../editor-refs'

const NO_PEERS: Peer[] = []
/** Banner shown when a second person joins after we were solo for a while (B55). */
const COLLAB_BANNER_MS = 700
const SOLO_BEFORE_BANNER_MS = 1000

export interface RoomState {
  roomMode: RoomMode
  peerCount: number
  activeCollaborators: CollaboratorPresence[]
  onPointerUpdate(payload: { pointer: { x: number; y: number } }): void
  /** Beyond the live editor cap: view only, spectator banner. */
  isSpectator: boolean
  isTransitioningCollab: boolean
}

function useSubscribable<T>(source: Subscribable<T> | null | undefined, fallback: T): T {
  const subscribe = useCallback(
    (onChange: () => void) => (source ? source.subscribe(() => onChange()) : () => {}),
    [source],
  )
  const getSnapshot = useCallback(() => (source ? source.get() : fallback), [source, fallback])
  return useSyncExternalStore(subscribe, getSnapshot)
}

/** The collaboration banner: shown briefly when a second person joins after we were solo for a while. */
function useCollabBanner(roomMode: RoomMode): boolean {
  const [isTransitioningCollab, setIsTransitioningCollab] = useState(false)
  const soloSinceRef = useRef<number>(Date.now())
  const previousModeRef = useRef<RoomMode>('off')
  useEffect(() => {
    const previous = previousModeRef.current
    previousModeRef.current = roomMode
    if (roomMode === 'solo' && previous !== 'solo') soloSinceRef.current = Date.now()
    if (roomMode !== 'collab' || previous !== 'solo' || Date.now() - soloSinceRef.current < SOLO_BEFORE_BANNER_MS)
      return
    setIsTransitioningCollab(true)
    const timer = window.setTimeout(() => setIsTransitioningCollab(false), COLLAB_BANNER_MS)
    return () => {
      window.clearTimeout(timer)
      setIsTransitioningCollab(false)
    }
  }, [roomMode])
  return isTransitioningCollab
}

function toCollaborator(peer: Peer): CollaboratorPresence {
  return {
    userId: peer.uid,
    sessionId: peer.sessionId,
    displayName: peer.name,
    color: peer.color,
    avatarUrl: peer.avatarUrl,
    isAnonymous: peer.name.startsWith('Anonymous '),
    cursor: peer.cursor,
    selectedElementIds: peer.selectedIds,
    lastSeen: 0,
  }
}

/** Excalidraw's `collaborators` map: peers with a cursor. */
function canvasCollaborators(peers: readonly Peer[]): Map<string, any> {
  const collaborators = new Map<string, any>()
  for (const peer of peers) {
    if (!peer.cursor) continue
    collaborators.set(peer.sessionId, {
      pointer: { x: peer.cursor.x, y: peer.cursor.y, tool: 'pointer' },
      button: 'up',
      username: peer.name,
      color: { background: peer.color, stroke: peer.color },
      avatarUrl: peer.avatarUrl,
      selectedElementIds: Object.fromEntries(peer.selectedIds.map((id) => [id, true])),
    })
  }
  return collaborators
}

/** `canvasKey` changes when a new canvas mounts: its collaborators are set again. */
export function useRoomState(session: BoardSession<any> | null, refs: EditorRefs, canvasKey: unknown): RoomState {
  const roomMode = useSubscribable<RoomMode>(session?.room.mode$, 'off')
  const peers = useSubscribable<Peer[]>(session?.room.peers$, NO_PEERS)
  // Beyond the live editor cap a tab only watches, with the spectator banner.
  const isSpectator = useSubscribable<boolean>(session?.room.spectator$, false)
  const isTransitioningCollab = useCollabBanner(roomMode)
  const sessionRef = useRef(session)
  sessionRef.current = session

  const activeCollaborators = useMemo(() => peers.map(toCollaborator), [peers])
  useEffect(() => {
    refs.apiRef.current?.updateScene({ collaborators: canvasCollaborators(peers) } as any)
  }, [peers, canvasKey])

  const onPointerUpdate = useCallback((payload: { pointer: { x: number; y: number } }) => {
    const room = sessionRef.current?.room
    if (!room || !payload?.pointer) return
    const selected = Object.keys((refs.appStateRef.current.selectedElementIds as Record<string, boolean>) ?? {})
    room.setCursor({ x: payload.pointer.x, y: payload.pointer.y }, selected)
  }, [])

  return { roomMode, peerCount: peers.length, activeCollaborators, onPointerUpdate, isSpectator, isTransitioningCollab }
}
