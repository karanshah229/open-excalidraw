import type { CSSProperties } from 'react'
import { Eye, Loader2 } from 'lucide-react'
import { useParams } from '@tanstack/react-router'
import { useBoardUpgraded } from '../board-upgrade'
import { BoardUpgradedNotice } from './board-status-screens'

const floatingBannerStyle: CSSProperties = {
  position: 'absolute',
  top: 12,
  left: '50%',
  transform: 'translateX(-50%)',
  zIndex: 100,
  backgroundColor: 'rgba(24, 24, 27, 0.85)',
  backdropFilter: 'blur(8px)',
  color: '#e4e4e7',
  padding: '6px 14px',
  borderRadius: '20px',
  fontSize: '12px',
  fontWeight: 500,
  border: '1px solid rgba(255, 255, 255, 0.1)',
  boxShadow: '0 4px 12px rgba(0, 0, 0, 0.3)',
  pointerEvents: 'none',
  display: 'flex',
  alignItems: 'center',
}
const spectatorStyle: CSSProperties = { ...floatingBannerStyle, gap: '6px' }
const transitionStyle: CSSProperties = { ...floatingBannerStyle, gap: '8px' }
const spectatorIconStyle: CSSProperties = { color: '#38bdf8' }

/** Spectator (room at capacity), collaboration transition (B55) and reconnect refresh (B60) banners. */
export function EditorBanners({
  isSpectator,
  isTransitioningCollab,
  isRefreshingAfterReconnect,
}: {
  isSpectator: boolean
  isTransitioningCollab: boolean
  isRefreshingAfterReconnect: boolean
}) {
  const { boardId } = useParams({ strict: false }) as { boardId?: string }
  const upgraded = useBoardUpgraded(boardId)
  return (
    <>
      {upgraded && (
        <div style={{ position: 'absolute', inset: 0, zIndex: 200, background: 'rgba(0,0,0,0.35)' }}>
          <BoardUpgradedNotice />
        </div>
      )}
      {isSpectator && (
        <div className="spectator-mode-banner animate-fade-in" role="alert" style={spectatorStyle}>
          <Eye size={13} style={spectatorIconStyle} />
          <span>Viewing mode (Room at editor capacity: 10/10)</span>
        </div>
      )}
      {isTransitioningCollab && (
        <div className="collab-transition-banner animate-fade-in" role="status" style={transitionStyle}>
          <Loader2 size={13} className="animate-spin text-blue-400" />
          <span>Connecting to live collaboration...</span>
        </div>
      )}
      {isRefreshingAfterReconnect && (
        <div className="collab-transition-banner animate-fade-in" role="status" aria-live="polite">
          <Loader2 size={13} className="animate-spin text-blue-400" />
          <span>Refreshing board…</span>
        </div>
      )}
    </>
  )
}
