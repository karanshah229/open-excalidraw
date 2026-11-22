/** Full-page states shown instead of the canvas: access denied, not found, load failure. */
import { useCallback, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from '@tanstack/react-router'
import { useBoardUpgraded } from '../board-upgrade'
import { AccessDenied } from '../../../components/access-denied'
import { useAuth } from '../../../lib/auth-context'

/** Access denied, with sign-in and switch-account actions. */
export function BoardAccessDeniedScreen() {
  const navigate = useNavigate()
  const { user: authUser, signInWithGoogle, signOutUser } = useAuth()
  const [isSwitchingAccount, setIsSwitchingAccount] = useState(false)
  const [isSigningIn, setIsSigningIn] = useState(false)
  const lastUserEmailRef = useRef<string | null>(null)
  if (authUser?.email) {
    lastUserEmailRef.current = authUser.email
  }

  const handleSwitchAccount = useCallback(async () => {
    if (isSwitchingAccount) return
    setIsSwitchingAccount(true)
    try {
      await signOutUser()
      await navigate({ to: '/' })
    } catch (err) {
      console.error('Failed to switch account:', err)
      setIsSwitchingAccount(false)
    }
  }, [isSwitchingAccount, signOutUser, navigate])

  const handleSignIn = useCallback(async () => {
    if (isSigningIn) return
    setIsSigningIn(true)
    try {
      await signInWithGoogle()
    } finally {
      setIsSigningIn(false)
    }
  }, [isSigningIn, signInWithGoogle])

  const isUserSignedIn = Boolean((authUser && !authUser.isAnonymous) || isSwitchingAccount)
  const displayEmail = isSwitchingAccount ? (lastUserEmailRef.current ?? authUser?.email) : authUser?.email
  return (
    <AccessDenied
      email={displayEmail}
      signedIn={isUserSignedIn}
      busy={isSigningIn || isSwitchingAccount}
      onSignIn={handleSignIn}
      onSwitchAccount={handleSwitchAccount}
    />
  )
}

export function BoardNotFoundScreen() {
  return (
    <div className="access-denied-container">
      <div className="access-denied-card animate-scale-in">
        <h2 className="access-denied-title">Board not found</h2>
        <p className="access-denied-desc">The board you are looking for does not exist or may have been deleted.</p>
        <Link to="/" className="google-share-done-btn" style={{ textDecoration: 'none' }}>
          Go to workspace
        </Link>
      </div>
    </div>
  )
}

/** Shown when the rollout gate refused this (v1) bundle: the board now uses the v2 core. */
export function BoardUpgradedNotice({ inline = false }: { inline?: boolean }) {
  return (
    <div className={inline ? 'board-upgraded-banner' : 'access-denied-container'} role="alert" data-testid="board-upgraded">
      <div className="access-denied-card">
        <h2 className="access-denied-title">This board was upgraded</h2>
        <p className="access-denied-desc">Reload the app to keep editing. Your local changes are kept on this device.</p>
        <button className="google-share-done-btn" onClick={() => window.location.reload()}>
          Reload
        </button>
      </div>
    </div>
  )
}

export function BoardLoadFailedScreen({ onRetry }: { onRetry: () => void }) {
  const { boardId } = useParams({ strict: false }) as { boardId?: string }
  if (useBoardUpgraded(boardId)) return <BoardUpgradedNotice />
  return (
    <div className="access-denied-container">
      <div className="access-denied-card">
        <h2 className="access-denied-title">Could not load board</h2>
        <p className="access-denied-desc">Check your connection and try again. Your local data has been kept.</p>
        <button className="google-share-done-btn" onClick={onRetry}>
          Retry
        </button>
      </div>
    </div>
  )
}
