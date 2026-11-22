/**
 * Leave-page protection (B67): flush on `beforeunload`, tab hide and in-app
 * navigation; warn if changes are still saving, failed or in conflict.
 */
import { useEffect, type MutableRefObject } from 'react'
import { useBlocker } from '@tanstack/react-router'

export interface LeaveGuardOptions {
  flushSave: () => Promise<void>
  hasUnsavedChanges: boolean
  hasUnsavedChangesRef: MutableRefObject<boolean>
  isReadOnly: boolean
  isPresentation: boolean
  accessDenied: boolean
  isRefreshingAfterReconnect: boolean
}

export function useLeaveGuard(options: LeaveGuardOptions) {
  const { flushSave, hasUnsavedChanges, hasUnsavedChangesRef, isReadOnly, isPresentation, accessDenied, isRefreshingAfterReconnect } =
    options

  useEffect(() => {
    if (isReadOnly || isPresentation || accessDenied) return
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      void flushSave()
      if (hasUnsavedChangesRef.current) {
        e.preventDefault()
        e.returnValue = ''
        return ''
      }
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        void flushSave()
      }
    }

    window.addEventListener('beforeunload', handleBeforeUnload)
    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [flushSave, isReadOnly, isPresentation, accessDenied])

  useBlocker({
    shouldBlockFn: async () => {
      await flushSave()
      if (hasUnsavedChangesRef.current) {
        return !window.confirm('You have changes that are still saving or in conflict.\n\nLeave anyway?')
      }
      return false
    },
    enableBeforeUnload: false,
    disabled: isReadOnly || isRefreshingAfterReconnect || !hasUnsavedChanges || accessDenied,
  })
}
