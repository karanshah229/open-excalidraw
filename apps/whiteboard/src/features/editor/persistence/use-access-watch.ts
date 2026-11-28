/**
 * Live access changes (B48, B72, B73). Re-resolves access (debounced) whenever a document the
 * decision in `resolveV2BoardAccess` reads changes: the board's share view and the caller's member
 * record, the inherited project's view and member record, and this device's workspace record
 * (project deleted or restored). A listener the rules close (revoked link, removed invitee,
 * project gate) also re-resolves. Polls while denied (a grant can arrive) or while the policy
 * could not be read (B70).
 */
import { useEffect } from 'react'
import { doc, onSnapshot, type Firestore } from 'firebase/firestore'
import { getFirebaseAuth, getFirestoreDb } from '../../../lib/firebase'
import { workspaceApi } from '../../workspace/workspace-api'
import type { AllowedV2Access } from './v2/board-access'

/** Coalesces bursts of access-document changes into one re-resolution. */
const ACCESS_DEBOUNCE_MS = 250
/** Polling while denied (a grant can arrive) or while the share policy could not be read (B70). */
const DENIED_POLL_MS = 4000
/** A failing policy read takes up to ~12 s; retry less often so each attempt can finish. */
const POLICY_RETRY_MS = 15_000

export interface AccessWatchOptions {
  boardId: string
  allowed: AllowedV2Access | null
  accessDenied: boolean
  isLocalOnly: boolean
  reresolve(): void
}

/** The documents whose changes can change the access decision. */
function watchedPaths(boardId: string, verifiedEmail: string | null, inheritedProjectId: string | null): string[] {
  const paths = [`boardShareViews/${boardId}`]
  if (verifiedEmail) paths.push(`boardShareViews/${boardId}/members/${verifiedEmail}`)
  if (inheritedProjectId) {
    paths.push(`projectShareViews/${inheritedProjectId}`)
    if (verifiedEmail) paths.push(`projectShareViews/${inheritedProjectId}/members/${verifiedEmail}`)
  }
  return paths
}

interface WatchTarget {
  boardId: string
  verifiedEmail: string | null
  inheritedProjectId: string | null
  projectDeleted: boolean
  reresolve(): void
}

/**
 * Listens to every document the access decision reads, and to this device's workspace record;
 * any change re-resolves (debounced). Returns the cleanup.
 */
function watchAccessDocuments(db: Firestore, target: WatchTarget): () => void {
  let timer: number | undefined
  const debounced = () => {
    window.clearTimeout(timer)
    timer = window.setTimeout(target.reresolve, ACCESS_DEBOUNCE_MS)
  }
  // Every snapshot counts, the first too: a change can land between the last resolve and the
  // listener attaching. An error ends the listener (Firestore); it re-attaches when access changes.
  const unsubscribers = watchedPaths(target.boardId, target.verifiedEmail, target.inheritedProjectId).map((path) =>
    onSnapshot(doc(db, path), debounced, debounced),
  )
  const onWorkspaceChange = () => {
    workspaceApi
      .loadBoard(target.boardId)
      .then((document) => {
        if ((document?.syncStatus === 'sync-blocked') !== target.projectDeleted) debounced()
      })
      .catch(() => {})
  }
  window.addEventListener('workspace-changed', onWorkspaceChange)
  return () => {
    window.clearTimeout(timer)
    window.removeEventListener('workspace-changed', onWorkspaceChange)
    for (const unsubscribe of unsubscribers) unsubscribe()
  }
}

/** Polls while denied (a grant can arrive) or while the policy could not be read (B70). Returns the cleanup. */
function pollAccess(accessDenied: boolean, reresolve: () => void): () => void {
  const timer = window.setInterval(reresolve, accessDenied ? DENIED_POLL_MS : POLICY_RETRY_MS)
  return () => window.clearInterval(timer)
}

export function useAccessWatch({ boardId, allowed, accessDenied, isLocalOnly, reresolve }: AccessWatchOptions): void {
  const currentUser = getFirebaseAuth()?.currentUser
  const verifiedEmail = currentUser?.emailVerified ? (currentUser.email?.trim().toLowerCase() ?? null) : null
  const shareConfig = allowed?.shareConfig
  const inheritedProjectId =
    shareConfig?.projectId && shareConfig.inheritProjectAccess !== false ? shareConfig.projectId : null
  const policyUnavailable = Boolean(allowed?.policyUnavailable)
  const projectDeleted = Boolean(allowed?.projectDeleted)

  useEffect(() => {
    const db = getFirestoreDb()
    if (!db || isLocalOnly) return
    if (accessDenied || policyUnavailable) return pollAccess(accessDenied, reresolve)
    if (!allowed) return
    return watchAccessDocuments(db, { boardId, verifiedEmail, inheritedProjectId, projectDeleted, reresolve })
  }, [
    boardId,
    Boolean(allowed),
    isLocalOnly,
    accessDenied,
    policyUnavailable,
    verifiedEmail,
    inheritedProjectId,
    allowed?.role,
    allowed?.isShared,
    shareConfig?.projectRole,
    projectDeleted,
  ])
}
