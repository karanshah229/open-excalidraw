import { useEffect, useRef, useState } from 'react'
import { MAX_NOTE_LENGTH, noteKey, writeNoteDraft, type NoteDraft, type RemoteNote } from './notes-store'
import { NotesSession } from './notes-session'

export function SlideNotes({
  boardId,
  projectId,
  slideId,
  identity,
  cloud,
  inputId = 'slide-notes-input',
  readOnly = false,
}: {
  boardId: string
  projectId: string
  slideId: string
  identity: string
  cloud: boolean
  readOnly?: boolean
  inputId?: string
}) {
  const [text, setText] = useState(''),
    [status, setStatus] = useState('Loading notes…'),
    [syncFailed, setSyncFailed] = useState(false)
  const [ready, setReady] = useState(false),
    [conflict, setConflict] = useState<RemoteNote | null>(null)
  const [reload, setReload] = useState(0)
  const draftRef = useRef<NoteDraft>(),
    queue = useRef(Promise.resolve()),
    timer = useRef<number>()
  const retryRef = useRef<() => void>(() => {})

  useEffect(() => {
    const key = noteKey(identity, boardId, slideId)
    draftRef.current = undefined
    setText('')
    setReady(false)
    setConflict(null)
    setStatus('Loading notes…')
    setSyncFailed(false)
    const session = new NotesSession(
      { boardId, projectId, slideId, identity, cloud, readOnly },
      { setText, setStatus, setSyncFailed, setReady, setConflict },
      draftRef,
      queue,
    )
    const retry = () => {
      void session.sync()
    }
    retryRef.current = retry
    void session.load(key)
    window.addEventListener('online', retry)
    const interval = window.setInterval(retry, 15000)
    return () => {
      session.active = false
      window.clearTimeout(timer.current)
      window.clearInterval(interval)
      window.removeEventListener('online', retry)
    }
  }, [boardId, projectId, slideId, identity, cloud, reload, readOnly])

  useEffect(() => {
    const updated = (event: Event) => {
      const detail = (event as CustomEvent).detail
      if (detail?.boardId === boardId && detail?.slideId === slideId) setReload((value) => value + 1)
    }
    window.addEventListener('slide-notes-updated', updated)
    return () => window.removeEventListener('slide-notes-updated', updated)
  }, [boardId, slideId])

  function change(value: string) {
    if (readOnly) return
    setText(value)
    const draft = { ...draftRef.current!, text: value, dirty: true, mutationId: crypto.randomUUID() }
    draftRef.current = draft
    queue.current = queue.current.catch(() => {}).then(() => writeNoteDraft(draft))
    void queue.current.catch(() => setStatus('Could not save notes on this device'))
    setStatus(cloud ? 'Saving notes…' : 'Saved locally')
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => retryRef.current(), 600)
  }

  async function resolveConflict(useRemote: boolean) {
    if (readOnly) return
    const remote = conflict!,
      draft = draftRef.current!
    await queue.current
    const next = {
      ...draft,
      text: useRemote ? remote.text : draft.text,
      revision: remote.revision,
      dirty: !useRemote,
      mutationId: crypto.randomUUID(),
    }
    await writeNoteDraft(next)
    draftRef.current = next
    setText(next.text)
    setConflict(null)
    setReload((value) => value + 1)
  }

  const resolveOrReport = (useRemote: boolean) =>
    void resolveConflict(useRemote).catch(() =>
      setStatus('Could not save the resolved notes · your draft is preserved'),
    )

  return (
    <section className="slide-notes" aria-label="Speaker notes">
      <label htmlFor={inputId}>
        Speaker notes <span>Only board editors can read these</span>
      </label>
      <textarea
        id={inputId}
        value={text}
        readOnly={readOnly}
        disabled={!ready}
        maxLength={MAX_NOTE_LENGTH}
        placeholder="Talking points for this slide…"
        onChange={(event) => change(event.target.value)}
        onKeyDown={(event) => event.stopPropagation()}
      />
      <p role="status">{status}</p>
      {syncFailed && (
        <button
          type="button"
          className="slide-notes-retry"
          onClick={() => {
            setSyncFailed(false)
            setStatus('Retrying cloud sync…')
            retryRef.current()
          }}
        >
          Retry cloud sync
        </button>
      )}
      {conflict && (
        <div className="slide-note-conflict">
          <details>
            <summary>View cloud version</summary>
            <pre>{conflict.text || '(Empty notes)'}</pre>
          </details>
          {!readOnly && <button onClick={() => resolveOrReport(false)}>Use my draft</button>}
          {!readOnly && <button onClick={() => resolveOrReport(true)}>Use cloud version</button>}
        </div>
      )}
    </section>
  )
}
