import { memo, useEffect, useRef, useState, type RefObject } from 'react'
import { Link } from '@tanstack/react-router'
import { Share2, Trash2, Lock } from 'lucide-react'
import { useAuth } from '../../lib/auth-context'
import { useTheme } from '../../lib/theme-context'
import type { BoardScene } from '@agentic-whiteboard/storage'
import { sceneReader } from '../scenes/scene-reader'
import { paintThumbnail, thumbnailSource, type Thumbnail } from './board-thumbnail'
import type { WorkspaceBoard } from './workspace-api'

const statusCopy = {
  synced: 'Synced',
  'local-only': 'Synced locally',
  'sync-failed': 'Sync failed',
  'sync-blocked': 'Project deleted',
  conflict: 'Conflict',
} as const

function isColorDark(hexColor: string | undefined): boolean {
  if (!hexColor || hexColor === 'transparent' || hexColor === 'none') return false
  let hex = hexColor.trim()
  if (hex.startsWith('#')) hex = hex.slice(1)
  if (hex.length === 3) {
    hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2]
  }
  if (hex.length !== 6) return false
  const r = Number.parseInt(hex.slice(0, 2), 16)
  const g = Number.parseInt(hex.slice(2, 4), 16)
  const b = Number.parseInt(hex.slice(4, 6), 16)
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return false
  const brightness = (r * 299 + g * 587 + b * 114) / 1000
  return brightness < 128
}

/**
 * The board's own background for the card. Dark mode keeps the dark card unless the board's
 * background is itself dark; light mode shows any non-transparent background.
 */
function customBackground(scene: BoardScene | undefined, isDark: boolean): string | undefined {
  const color = scene?.appState?.viewBackgroundColor as string | undefined
  if (isDark) return isColorDark(color) ? color : undefined
  return color && color !== 'transparent' && color !== 'none' ? color : undefined
}

/**
 * Head reads in flight, by scene key (user, board, updatedAt, revision). A board listed under
 * "Last 7 days" and under its project has two cards that mount together: they share one read
 * instead of each downloading the head and the scene object. Only reads in flight are shared: the
 * drawing can change without the key (scenes live in the head), so a card mounted later (another
 * visit to the page) reads the current head again.
 */
const sceneReads = new Map<string, Promise<BoardScene | null>>()
function readCommittedScene(boardId: string, sceneKey: string): Promise<BoardScene | null> {
  const pending = sceneReads.get(sceneKey)
  if (pending) return pending
  const read = sceneReader.load(boardId).then((loaded) => loaded?.scene ?? null)
  sceneReads.set(sceneKey, read)
  const forget = () => {
    if (sceneReads.get(sceneKey) === read) sceneReads.delete(sceneKey)
  }
  read.then(forget, forget)
  return read
}

/** The committed head of the board, read once the card scrolls into view. */
function useCommittedScene(boardId: string, sceneKey: string, containerRef: RefObject<HTMLElement>) {
  const [remoteScene, setRemoteScene] = useState<{ key: string; scene: BoardScene } | null>(null)
  useEffect(() => {
    if (!containerRef.current) return
    let live = true
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return
      observer.disconnect()
      void readCommittedScene(boardId, sceneKey)
        .then((scene) => {
          if (live && scene) setRemoteScene({ key: sceneKey, scene })
        })
        .catch(() => {
          /* Keep a neutral placeholder when access or network changes. */
        })
    })
    observer.observe(containerRef.current)
    return () => {
      live = false
      observer.disconnect()
    }
  }, [boardId, sceneKey])
  // The workspace store holds no scene: thumbnails always read the committed head.
  return remoteScene?.key === sceneKey ? remoteScene.scene : undefined
}

/** Draws the scene into the card canvas. null: not drawn yet; false: empty board or failed. */
function useThumbnail(scene: BoardScene | undefined, sceneKey: string, canvasRef: RefObject<HTMLCanvasElement>) {
  const { resolvedTheme } = useTheme()
  const [drawn, setDrawn] = useState<Pick<Thumbnail, 'version' | 'frameLabels'> | false | null>(null)
  useEffect(() => {
    if (!scene) return
    let live = true
    const sceneVersion = scene.elements
      .map((element: any) => `${element.id}:${element.version}:${element.versionNonce}:${element.isDeleted}`)
      .join(',')
    thumbnailSource({ key: `${sceneKey}:${sceneVersion}:${resolvedTheme}`, scene, dark: resolvedTheme === 'dark' })
      .then((thumbnail) => {
        if (!live) return
        if (thumbnail && canvasRef.current) paintThumbnail(canvasRef.current, thumbnail)
        setDrawn(thumbnail ? { version: thumbnail.version, frameLabels: thumbnail.frameLabels } : false)
      })
      .catch((error: unknown) => {
        console.error('Failed to generate board preview:', error)
        if (live) setDrawn(false)
      })
    return () => {
      live = false
    }
  }, [scene, sceneKey, resolvedTheme])
  return drawn
}

function CardActions({
  board,
  busy,
  onDelete,
  onShare,
}: {
  board: WorkspaceBoard
  busy: boolean
  onDelete?: (board: WorkspaceBoard) => void
  onShare?: (board: WorkspaceBoard) => void
}) {
  const stop = (event: React.MouseEvent) => {
    event.preventDefault()
    event.stopPropagation()
  }
  return (
    <>
      {onShare ? (
        <button
          type="button"
          className="board-card-share-btn"
          onClick={(event) => {
            stop(event)
            onShare(board)
          }}
          disabled={busy}
          title="Share board"
          aria-label="Share board"
        >
          <Share2 size={14} />
        </button>
      ) : null}
      {onDelete ? (
        <button
          type="button"
          disabled={busy}
          className="board-card-delete-btn"
          onClick={(event) => {
            stop(event)
            onDelete(board)
          }}
          title="Delete board"
          aria-label="Delete board"
        >
          <Trash2 size={16} />
        </button>
      ) : null}
    </>
  )
}

export const BoardPreview = memo(function BoardPreview({
  board,
  onDelete,
  onShare,
  busy = false,
}: {
  board: WorkspaceBoard
  index?: number
  onDelete?: (board: WorkspaceBoard) => void
  onShare?: (board: WorkspaceBoard) => void
  busy?: boolean
}) {
  const { resolvedTheme } = useTheme()
  const { user } = useAuth()
  const isOwner = board.project.ownerId === (user?.uid ?? 'local-user')
  const containerRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const sceneKey = `${user?.uid ?? 'anonymous'}:${board.id}:${board.updatedAt}:${board.revision}`
  const scene = useCommittedScene(board.id, sceneKey, containerRef)
  const drawn = useThumbnail(scene, sceneKey, canvasRef)
  const background = customBackground(scene, resolvedTheme === 'dark')
  const backgroundStyle = background ? { backgroundColor: background } : undefined

  return (
    <Link to="/boards/$boardId" params={{ boardId: board.id }} className="board-card" data-board-id={board.id}>
      <div
        ref={containerRef}
        className="board-preview-container"
        data-has-custom-bg={background ? 'true' : 'false'}
        style={backgroundStyle}
      >
        <canvas
          ref={canvasRef}
          className="board-preview-canvas"
          hidden={!drawn}
          aria-hidden="true"
          data-thumbnail={drawn ? drawn.version : undefined}
          data-frame-labels={drawn ? drawn.frameLabels.join('\n') : undefined}
        />
        {!drawn && (
          <div className="board-preview-empty" style={backgroundStyle}>
            <span className="board-preview-empty__label">
              {scene && drawn === false ? 'Empty board' : 'Open to view board'}
            </span>
          </div>
        )}
        {board.isPrivate && (
          <span className="board-private-badge" title="Private board">
            <Lock size={12} />
            Private
          </span>
        )}
        {isOwner && <CardActions board={board} busy={busy} onDelete={onDelete} onShare={onShare} />}
      </div>
      <div className="board-card__content">
        <div className="board-card-title-row">
          <strong>{board.name}</strong>
        </div>
        <span>
          {board.project.name} · Edited {relativeTime(board.updatedAt)}
        </span>
        <small className={`sync-state sync-state--${board.syncStatus}`}>{statusCopy[board.syncStatus]}</small>
      </div>
    </Link>
  )
})

function relativeTime(value: string) {
  const diff = Date.now() - new Date(value).getTime()
  if (diff < 60_000) return 'just now'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} min ago`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} hr ago`
  return 'yesterday'
}
