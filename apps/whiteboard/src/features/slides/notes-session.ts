import type { MutableRefObject } from 'react'
import { acknowledgeNote, appendNoteLog, callNote, readNoteDraft, type NoteDraft, type RemoteNote } from './notes-store'

export type NotesTarget = {
  boardId: string
  projectId: string
  slideId: string
  identity: string
  cloud: boolean
  readOnly: boolean
}
export type NotesUi = {
  setText: (text: string) => void
  setStatus: (status: string) => void
  setSyncFailed: (failed: boolean) => void
  setReady: (ready: boolean) => void
  setConflict: (conflict: RemoteNote | null) => void
}

const CONFLICT_STATUS = 'Notes changed elsewhere · your draft is preserved'

function cloudFailureStatus(code: string) {
  if (!navigator.onLine) return 'Saved on this device · offline'
  if (code.includes('invalid-argument')) return 'Saved on this device · cloud rejected this note'
  if (code.includes('resource-exhausted')) return 'Saved on this device · cloud sync limit reached'
  return 'Saved on this device · cloud notes service unavailable'
}

/**
 * Loading and syncing the speaker notes of one slide, for as long as the panel shows it
 * (`active`). The draft lives in `draftRef` so typing and syncing share it; `queue` serialises
 * local draft writes.
 */
export class NotesSession {
  active = true
  private saving = false
  private blocked = false

  constructor(
    private readonly target: NotesTarget,
    private readonly ui: NotesUi,
    private readonly draftRef: MutableRefObject<NoteDraft | undefined>,
    private readonly queue: MutableRefObject<Promise<void>>,
  ) {}

  private failed(error: unknown) {
    if (!this.active) return
    const code = (error as { code?: string })?.code ?? ''
    if (code.includes('permission-denied') || code.includes('unauthenticated')) {
      this.blocked = true
      this.ui.setReady(false)
      this.ui.setText('')
      this.ui.setStatus('Speaker notes require editor access.')
      return
    }
    this.ui.setSyncFailed(this.target.cloud)
    this.ui.setStatus(cloudFailureStatus(code))
  }

  private blockOnConflict(remote: RemoteNote) {
    this.blocked = true
    this.ui.setConflict(remote)
    this.ui.setStatus(CONFLICT_STATUS)
  }

  private idleStatus() {
    if (this.target.readOnly) return 'Edit notes on the board'
    return this.target.cloud ? 'Saved on this device' : 'Saved locally'
  }

  /** Local boards: the draft store is the notes store; the log feeds history previews. */
  private async saveLocally(draft: NoteDraft) {
    const { identity, boardId, slideId } = this.target
    await appendNoteLog(identity, boardId, slideId, draft.text)
    const next = await acknowledgeNote(draft, {
      text: draft.text,
      revision: draft.revision,
      conflict: false,
      updatedAt: null,
    })
    if (!this.active) return
    this.draftRef.current = next
    this.ui.setStatus(next.dirty ? 'Saving notes…' : 'All notes saved locally')
  }

  private showReadOnly(draft: NoteDraft, remote: RemoteNote) {
    if (!draft.dirty) this.ui.setText(remote.text)
    this.ui.setSyncFailed(false)
    this.ui.setStatus(draft.dirty ? 'Unsynced draft · edit notes on the board to sync' : 'Edit notes on the board')
  }

  private async applyRemote(draft: NoteDraft, remote: RemoteNote) {
    // A read may race typing; do not replace or advance the base of that new draft.
    if (!draft.dirty && this.draftRef.current?.mutationId !== draft.mutationId) return
    if (remote.conflict) return this.blockOnConflict(remote)
    if (this.target.readOnly) return this.showReadOnly(draft, remote)
    const next = await acknowledgeNote(draft, remote)
    if (!this.active) return
    this.draftRef.current = next
    this.ui.setSyncFailed(false)
    this.ui.setText(next.text)
    this.ui.setStatus(next.dirty ? 'Saving notes…' : 'All notes saved')
  }

  private async syncOnce() {
    await this.queue.current
    if (!this.active) return
    const { cloud, readOnly, boardId, projectId, slideId } = this.target
    const draft = this.draftRef.current!
    const writing = draft.dirty && !readOnly
    if (writing && !cloud) return this.saveLocally(draft)
    if (!cloud || !navigator.onLine) {
      this.ui.setStatus(cloud ? 'Saved on this device · offline' : 'All notes saved locally')
      return
    }
    const remote = await callNote(writing ? 'write' : 'read', boardId, projectId, slideId, writing ? draft : undefined)
    if (this.active) await this.applyRemote(draft, remote)
  }

  async sync() {
    if (!this.active || this.saving || this.blocked || !this.draftRef.current) return
    this.saving = true
    try {
      await this.syncOnce()
    } catch (error) {
      this.failed(error)
    } finally {
      this.saving = false
    }
  }

  /** Bases a clean draft on the cloud copy; a dirty draft on an older revision is a conflict. Null once inactive. */
  private async withRemote(draft: NoteDraft): Promise<NoteDraft | null> {
    const { boardId, projectId, slideId } = this.target
    const remote = await callNote('read', boardId, projectId, slideId)
    if (!this.active) return null
    if (!draft.dirty) return { ...draft, text: remote.text, revision: remote.revision }
    if (draft.revision !== remote.revision) this.blockOnConflict(remote)
    return draft
  }

  async load(key: string) {
    try {
      await this.queue.current
      const cached = await readNoteDraft(key)
      if (!this.active) return
      let draft: NoteDraft | null = cached ?? {
        key,
        text: '',
        revision: 0,
        dirty: false,
        mutationId: crypto.randomUUID(),
      }
      this.draftRef.current = draft
      this.ui.setText(draft.text)
      if (this.target.cloud && navigator.onLine) draft = await this.withRemote(draft)
      if (!this.active || !draft) return
      this.draftRef.current = draft
      this.ui.setText(draft.text)
      this.ui.setReady(true)
      if (!this.blocked) {
        this.ui.setStatus(this.idleStatus())
        void this.sync()
      }
    } catch (error) {
      if (this.active && this.draftRef.current) this.ui.setReady(true)
      this.failed(error)
    }
  }
}
