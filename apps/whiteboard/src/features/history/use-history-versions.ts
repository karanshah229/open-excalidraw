/** State of the board history dialog: the version list, the selected version's preview, restore. */
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  errorText,
  mergeHistoryPages,
  newestEntry,
  type HistoryEntry,
  type HistorySnapshot,
  type HistorySource,
} from './history-model'

type SetError = (message: string) => void

/** The selected version and its preview (cached per version while the source stays the same). */
export function useVersionPreview(source: HistorySource, setError: SetError) {
  const [selectedId, setSelectedId] = useState<string>()
  const [snapshot, setSnapshot] = useState<HistorySnapshot>()
  const [previewLoading, setPreviewLoading] = useState(false)
  const epochRef = useRef(0)
  const abortRef = useRef<AbortController>()
  const cache = useRef(new Map<string, HistorySnapshot>())
  const cacheSource = useRef(source)

  const show = (entry: HistoryEntry, value: HistorySnapshot | undefined, loading: boolean) => {
    setSelectedId(entry.id)
    setSnapshot(value)
    setPreviewLoading(loading)
    setError('')
  }

  const load = async (entry: HistoryEntry, epoch: number) => {
    const abort = new AbortController()
    abortRef.current = abort
    show(entry, undefined, true)
    const isLatest = () => epoch === epochRef.current
    try {
      const value = await source.preview(entry.id, abort.signal)
      if (!isLatest()) return
      if (!entry.current) cache.current.set(entry.id, value)
      setSnapshot(value)
    } catch (reason) {
      if (isLatest()) setError(errorText(reason, 'Could not preview this version.'))
    } finally {
      if (isLatest()) setPreviewLoading(false)
    }
  }

  const select = useCallback(
    async (entry: HistoryEntry) => {
      if (cacheSource.current !== source) {
        cache.current.clear()
        cacheSource.current = source
      }
      const epoch = ++epochRef.current
      abortRef.current?.abort()
      // "Current version" is the live scene: it changes between opens, so it is never cached.
      const cached = entry.current ? undefined : cache.current.get(entry.id)
      if (cached) show(entry, cached, false)
      else await load(entry, epoch)
    },
    [source],
  )

  /** Any preview in flight is abandoned. */
  const cancel = () => {
    ++epochRef.current
    abortRef.current?.abort()
  }
  const deselect = () => {
    cancel()
    setSnapshot(undefined)
    setSelectedId(undefined)
  }
  return { selectedId, snapshot, previewLoading, select, cancel, deselect, clearCache: () => cache.current.clear() }
}

/** The version list of an open dialog: the first page on open (newest version selected), then more. */
export function useVersionList(
  open: boolean,
  source: HistorySource,
  preview: ReturnType<typeof useVersionPreview>,
  setError: SetError,
  onOpenReset: (open: boolean) => void,
) {
  const [entries, setEntries] = useState<HistoryEntry[]>([])
  const [cursor, setCursor] = useState<string>()
  const [loading, setLoading] = useState(false)
  const epochRef = useRef(0)
  const { select } = preview

  useEffect(() => {
    const epoch = ++epochRef.current
    const isLatest = () => epoch === epochRef.current
    preview.deselect()
    setError('')
    onOpenReset(open)
    if (!open) return
    // Versions are immutable, but a restore or cleanup since the last open can change the list.
    preview.clearCache()
    setEntries([])
    setLoading(true)
    source
      .list()
      .then((page) => {
        if (!isLatest()) return
        setEntries(page.entries)
        setCursor(page.cursor)
        const latest = newestEntry(page.entries)
        if (latest) void select(latest)
      })
      .catch((reason) => {
        if (isLatest()) setError(errorText(reason, 'Could not load history.'))
      })
      .finally(() => {
        if (isLatest()) setLoading(false)
      })
    return () => {
      ++epochRef.current
      preview.cancel()
    }
  }, [open, source, select])

  const loadMore = async () => {
    if (!cursor || loading) return
    const epoch = epochRef.current
    setLoading(true)
    setError('')
    try {
      const page = await source.list(cursor)
      if (epoch !== epochRef.current) return
      setEntries((previous) => mergeHistoryPages(previous, page.entries))
      setCursor(page.cursor)
    } catch (reason) {
      if (epoch === epochRef.current) setError(errorText(reason, 'Could not load more versions.'))
    } finally {
      if (epoch === epochRef.current) setLoading(false)
    }
  }
  return { entries, cursor, loading, loadMore }
}

export interface RestoreCallbacks {
  canRestore: boolean
  isDirty(): Promise<boolean>
  onRestoreStart(): void
  onRestoreComplete(): Promise<void>
  onRestoreFailed(): void
  onOpenChange(open: boolean): void
}

/** Restoring the selected version, with the data-loss confirmation when there are unsynced changes. */
export function useRestore(
  source: HistorySource,
  snapshot: HistorySnapshot | undefined,
  callbacks: RestoreCallbacks,
  setError: SetError,
) {
  const [confirm, setConfirm] = useState(false)
  const [restoring, setRestoring] = useState(false)
  const mounted = useRef(true)
  const started = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const restorable = (value: HistorySnapshot | undefined): value is HistorySnapshot =>
    Boolean(value && !value.entry.current && value.entry.restorable !== false && callbacks.canRestore)

  const restore = async () => {
    if (!restorable(snapshot) || started.current) return
    started.current = true
    setConfirm(false)
    setRestoring(true)
    setError('')
    callbacks.onRestoreStart()
    try {
      await source.restore(snapshot.entry.id, crypto.randomUUID())
      await callbacks.onRestoreComplete()
      if (mounted.current) callbacks.onOpenChange(false)
    } catch (reason) {
      callbacks.onRestoreFailed()
      if (mounted.current) setError(errorText(reason, 'Restore failed. Your pending changes are preserved.'))
    } finally {
      started.current = false
      if (mounted.current) setRestoring(false)
    }
  }

  const requestRestore = async () => {
    if (!snapshot || restoring || !callbacks.canRestore) return
    try {
      if (await callbacks.isDirty()) setConfirm(true)
      else await restore()
    } catch (reason) {
      setError(errorText(reason, 'Could not check pending changes. Restore has not started.'))
    }
  }
  return { confirm, setConfirm, restoring, restore, requestRestore }
}
