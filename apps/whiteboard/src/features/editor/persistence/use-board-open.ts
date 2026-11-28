/**
 * Opening a board in the editor: access and metadata (v2/board-access.ts), and on a first open the
 * head and object prefetch and the lazy migration (v2/board-open.ts). Every `reresolve()` reads the
 * access again (live access changes, a new share); an unchanged answer changes nothing.
 */
import { useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import { getFirebaseAuth } from '../../../lib/firebase'
import { resolveCollabUser } from '../../collaboration'
import type { BoardShareConfig } from '../../sharing/sharing-service'
import type { RoomIdentity } from '../../board-core/live-room'
import type { EditorRefs } from '../editor-refs'
import type { BoardMeta } from '../editor-types'
import type { AuthUser } from './persistence-types'
import type { V2Access } from './v2/board-access'
import { openForEditor, type PreparedV2Scene } from './v2/board-open'
import { openMark } from './v2/open-marks'
import { releaseRoomPrefetch } from './v2/room-prefetch'

export interface Opened {
  boardId: string
  access: V2Access | null
  uid: string | null
  identity: RoomIdentity
}

export const FALLBACK_IDENTITY: RoomIdentity = { uid: 'local-user', name: 'You', color: '#2563EB' }

/** A head read while opening is handed to the session's first load only while it is this fresh. */
const INITIAL_HEAD_MAX_AGE_MS = 10_000

export interface BoardOpenOptions {
  boardId: string
  authUser: AuthUser
  isAuthLoading: boolean
  refs: EditorRefs
  /** A different board (or a retry) starts: reset the editor's per-board state. */
  onNewBoard(): void
  /** Access was lost: the editor unmounts; a later grant mounts a fresh canvas. */
  unmountCanvas(): void
}

export interface BoardOpen {
  opened: Opened | null
  openedRef: MutableRefObject<Opened | null>
  accessRevision: number
  reresolve(): void
  loadFailed: boolean
  setLoadFailed(failed: boolean): void
  boardMeta: BoardMeta | null
  setBoardMeta: Dispatch<SetStateAction<BoardMeta | null>>
  presentationConfig: BoardShareConfig | undefined
  setPresentationConfig: Dispatch<SetStateAction<BoardShareConfig | undefined>>
  /**
   * The head read (or written by the migration) while opening, handed once to the session's first
   * load so it is not read again. The head listener and the CAS still catch anything newer.
   */
  takeInitialHead(): PreparedV2Scene['initial']
  retry(): void
}

export function useBoardOpen(options: BoardOpenOptions): BoardOpen {
  const { boardId, authUser, isAuthLoading, refs } = options
  const [opened, setOpened] = useState<Opened | null>(null)
  const openedRef = useRef(opened)
  openedRef.current = opened
  const [accessRevision, setAccessRevision] = useState(0)
  const [loadFailed, setLoadFailed] = useState(false)
  const [boardMeta, setBoardMeta] = useState<BoardMeta | null>(null)
  const [presentationConfig, setPresentationConfig] = useState<BoardShareConfig | undefined>()
  const initialHeadRef = useRef<{ boardId: string; at: number; initial: PreparedV2Scene['initial'] } | null>(null)
  const latest = useRef(options)
  latest.current = options

  useEffect(() => {
    if (isAuthLoading) return
    let active = true
    const previous = openedRef.current
    const refresh = Boolean(previous && previous.boardId === boardId && previous.access)
    if (!refresh) {
      refs.boardEpochRef.current++
      setOpened(null)
      setBoardMeta(null)
      setPresentationConfig(undefined)
      setLoadFailed(false)
      refs.elementsRef.current = []
      refs.filesRef.current = {}
      refs.appStateRef.current = {}
      latest.current.onNewBoard()
    }
    const apply = (access: V2Access) => {
      const next = openedFor(boardId, access, refs.sessionIdRef.current)
      // Live re-resolution runs on every watched change; an unchanged answer changes nothing.
      if (refresh && JSON.stringify(previous) === JSON.stringify(next)) return
      if (access.kind !== 'allowed') latest.current.unmountCanvas()
      setOpened(next)
      if (access.kind !== 'allowed') return
      // A re-check also carries a rename made elsewhere: collaborators read the policy's name,
      // owners their own copy (board-access.ts), so the fresh name is never older.
      setBoardMeta(access.meta)
      if (access.role === 'presentation') setPresentationConfig((current) => current ?? access.shareConfig)
    }
    openForEditor(boardId, authUser, {
      refresh,
      isActive: () => active,
      onInitialHead: (initial) => {
        initialHeadRef.current = { boardId, at: Date.now(), initial }
      },
    })
      .then((access) => {
        openMark('opened')
        if (active) apply(access)
      })
      .catch((error) => {
        console.error('Failed to open board:', error)
        if (active && !refresh) setLoadFailed(true)
      })
    return () => {
      active = false
    }
  }, [boardId, authUser?.uid, isAuthLoading, accessRevision])

  // The early room read never outlives the board.
  useEffect(() => () => releaseRoomPrefetch(boardId), [boardId])

  return {
    opened,
    openedRef,
    accessRevision,
    reresolve: () => setAccessRevision((revision) => revision + 1),
    loadFailed,
    setLoadFailed,
    boardMeta,
    setBoardMeta,
    presentationConfig,
    setPresentationConfig,
    takeInitialHead: () => {
      const known = initialHeadRef.current
      initialHeadRef.current = null
      return known?.boardId === boardId && Date.now() - known.at < INITIAL_HEAD_MAX_AGE_MS ? known.initial : null
    },
    retry: () => {
      setLoadFailed(false)
      openedRef.current = null
      setOpened(null)
      setAccessRevision((revision) => revision + 1)
    },
  }
}

function openedFor(boardId: string, access: V2Access, sessionId: string): Opened {
  const localOnly = access.kind === 'allowed' && access.mode === 'local-only'
  const uid = localOnly ? null : (getFirebaseAuth()?.currentUser?.uid ?? null)
  return { boardId, access, uid, identity: identityFor(sessionId) }
}

function identityFor(sessionId: string): RoomIdentity {
  const user = getFirebaseAuth()?.currentUser
  if (!user) return FALLBACK_IDENTITY
  const collab = resolveCollabUser(user, sessionId)
  return {
    uid: collab.uid,
    name: collab.displayName,
    color: collab.color,
    ...(collab.avatarUrl ? { avatarUrl: collab.avatarUrl } : {}),
  }
}
