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
import type { CreatingBoard } from './v2/board-creation'
import { openMark } from './v2/open-marks'
import { releaseRoomPrefetch } from './v2/room-prefetch'

export interface Opened {
  boardId: string
  access: V2Access | null
  uid: string | null
  identity: RoomIdentity
  /**
   * A board created on this device opened before its head existed, and its share policy has not
   * been read yet. The creation call writes that policy, so the board is about to be shared: the
   * session starts with the live room (which waits for the head) instead of being rebuilt when the
   * policy arrives.
   */
  creating?: boolean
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
  /**
   * The background creation of a board created on this device (`CreatingBoard`), for the session's
   * load, until it produced a head; null for every other board.
   */
  takeCreation(): CreatingBoard | null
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
  // `reread`: the creation produced its head before this open applied its access (see onCreation).
  const creationRef = useRef<{ boardId: string; creation: CreatingBoard; reread?: boolean } | null>(null)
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
      creationRef.current = null
      latest.current.onNewBoard()
    }
    const apply = (access: V2Access) => {
      const creating = refresh ? previous?.creating : creationRef.current?.boardId === boardId
      const next = openedFor(boardId, access, refs.sessionIdRef.current, Boolean(creating))
      // Live re-resolution runs on every watched change; an unchanged answer changes nothing.
      if (refresh && JSON.stringify(previous) === JSON.stringify(next)) return
      if (access.kind !== 'allowed') latest.current.unmountCanvas()
      // Known at once (not only after the render): a creation settling now re-reads as a refresh.
      openedRef.current = next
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
      onCreation: (creation) => {
        creationRef.current = { boardId, creation }
        // The creation call also wrote the board's share policy: read the access again (as after a
        // migration on open), so the board is known shared without waiting for a listener.
        void creation.created.then(() => {
          const known = creationRef.current
          if (known?.creation !== creation) return
          // Before this open applied its access, a re-read would not be a refresh: it would open the
          // board again (editor reset and reload), which held the first save ~0.5 s when the call
          // answered before the access reads (emulators, 2026-11-29). The open re-reads once applied.
          if (openedRef.current?.boardId === boardId && openedRef.current.access)
            setAccessRevision((revision) => revision + 1)
          else known.reread = true
        })
      },
    })
      .then((access) => {
        openMark('opened')
        if (!active) return
        apply(access)
        const known = creationRef.current
        if (!refresh && known?.boardId === boardId && known.reread) {
          known.reread = false
          setAccessRevision((revision) => revision + 1)
        }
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
    takeCreation: () => {
      const known = creationRef.current
      return known?.boardId === boardId && !known.creation.settled ? known.creation : null
    },
    retry: () => {
      setLoadFailed(false)
      openedRef.current = null
      setOpened(null)
      setAccessRevision((revision) => revision + 1)
    },
  }
}

function openedFor(boardId: string, access: V2Access, sessionId: string, creating: boolean): Opened {
  const localOnly = access.kind === 'allowed' && access.mode === 'local-only'
  const uid = localOnly ? null : (getFirebaseAuth()?.currentUser?.uid ?? null)
  const opened: Opened = { boardId, access, uid, identity: identityFor(sessionId) }
  // Until the policy is read (the board is then shared) or the board is no longer the owner's own cloud board.
  const stillCreating = creating && access.kind === 'allowed' && access.mode === 'cloud' && !access.isShared && access.role === 'owner'
  return stillCreating ? { ...opened, creating: true } : opened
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
