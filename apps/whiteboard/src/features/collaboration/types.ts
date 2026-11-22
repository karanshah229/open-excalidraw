export interface CollaboratorPresence {
  userId: string
  sessionId: string
  displayName: string
  color: string
  avatarUrl?: string
  isAnonymous: boolean
  cursor?: { x: number; y: number } | null
  selectedElementIds?: string[]
  lastSeen: number
}

export interface CollabUser {
  uid: string
  sessionId: string
  displayName: string
  color: string
  avatarUrl?: string
  isAnonymous: boolean
}
