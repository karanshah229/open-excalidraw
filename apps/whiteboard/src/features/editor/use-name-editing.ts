import { useRef, useState } from 'react'

/**
 * Inline rename state for the breadcrumb. Owned by the editor (not the header)
 * because a restore cancels an in-progress rename and the history dialog
 * treats an open rename as unsaved work.
 */
export function useNameEditingState() {
  const [isEditingName, setIsEditingName] = useState(false)
  const [tempName, setTempName] = useState('')
  const nameInputRef = useRef<HTMLInputElement>(null)
  return { isEditingName, setIsEditingName, tempName, setTempName, nameInputRef }
}

export type NameEditingState = ReturnType<typeof useNameEditingState>
