import { useMemo, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { Calendar, Loader2, X } from 'lucide-react'
import { useTheme } from '../../lib/theme-context'
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '../../components/ui/accordion'
import { Excalidraw, MainMenu, restoreElements } from '@excalidraw/excalidraw'
import { getSlides, slideLabel } from '../slides/slide-model'
import {
  groupHistory,
  restoreBlockReason,
  type HistoryEntry,
  type HistoryGroup,
  type HistorySnapshot,
  type HistorySource,
} from './history-model'
import { useRestore, useVersionList, useVersionPreview, type RestoreCallbacks } from './use-history-versions'
import './history-dialog.css'

type Props = RestoreCallbacks & {
  open: boolean
  source: HistorySource
}

const PREVIEW_UI_OPTIONS = {
  canvasActions: {
    loadScene: false,
    saveToActiveFile: false,
    export: false,
    clearCanvas: false,
    changeViewBackgroundColor: false,
    toggleTheme: false,
  },
} as const

/** Independent view-only canvas. No live editor callbacks, asset cache, MCP target or notes store. */
function SnapshotPreview({ snapshot }: { snapshot: HistorySnapshot }) {
  const { resolvedTheme } = useTheme()
  const scene = snapshot.scene
  const elements = useMemo(() => restoreElements(scene.elements as any, null), [scene.elements])
  const slides = useMemo(() => getSlides(elements), [elements])
  const appState = { ...scene.appState, selectedElementIds: {}, selectedGroupIds: {}, viewModeEnabled: true }
  return (
    <>
      <h3 data-testid="history-preview-name">{snapshot.entry.name}</h3>
      <div className="history-preview-canvas" data-testid="history-preview-canvas">
        <Excalidraw
          key={snapshot.entry.id}
          initialData={{ elements, appState, files: scene.files as any, scrollToContent: true }}
          theme={resolvedTheme}
          viewModeEnabled
          zenModeEnabled
          getFrameLabel={slideLabel}
          UIOptions={PREVIEW_UI_OPTIONS}
        >
          <MainMenu>
            <MainMenu.DefaultItems.SearchMenu />
            <MainMenu.DefaultItems.Help />
          </MainMenu>
        </Excalidraw>
      </div>
      <div className="history-preview-notes" data-testid="history-preview-notes">
        {slides.map((slide, index) => (
          <section key={slide.id}>
            <h4>{slide.name || `Slide ${index + 1}`}</h4>
            <div>{snapshot.notes[slide.id] || 'No speaker notes'}</div>
          </section>
        ))}
      </div>
    </>
  )
}

function entryLabels(entry: HistoryEntry): string {
  return [entry.current ? 'Current' : null, entry.origin === 'local' ? 'Saved on device' : 'Saved to cloud']
    .filter(Boolean)
    .join(' · ')
}

function VersionButton(props: { entry: HistoryEntry; selected: boolean; disabled: boolean; onSelect(): void }) {
  const { entry } = props
  const capturedAt = entry.capturedAt ?? entry.createdAt
  return (
    <button
      className="history-entry"
      type="button"
      data-version-id={entry.id}
      aria-pressed={props.selected}
      onClick={props.onSelect}
      disabled={props.disabled}
    >
      <time dateTime={capturedAt}>{new Date(capturedAt).toLocaleString()}</time>
      <small>{entryLabels(entry)}</small>
      {entry.actorLabel ? <small>{entry.actorLabel}</small> : null}
    </button>
  )
}

/** Versions grouped by day; every group starts open. */
function VersionGroups(props: {
  groups: HistoryGroup[]
  selectedId: string | undefined
  disabled: boolean
  onSelect(entry: HistoryEntry): void
  closedGroups: string[]
  setClosedGroups(days: string[]): void
}) {
  const { groups, closedGroups } = props
  const openDays = groups.filter((group) => !closedGroups.includes(group.day)).map((group) => group.day)
  const onValueChange = (days: string[]) =>
    props.setClosedGroups(groups.filter((group) => !days.includes(group.day)).map((group) => group.day))
  return (
    <Accordion type="multiple" value={openDays} onValueChange={onValueChange}>
      {groups.map((group) => (
        <AccordionItem key={group.day} value={group.day} data-testid="history-date-group">
          <AccordionTrigger disabled={props.disabled}>
            <Calendar size={16} aria-hidden="true" />
            <span>{group.day}</span>
            <span className="history-group-count">{group.entries.length}</span>
          </AccordionTrigger>
          <AccordionContent>
            {group.entries.map((entry) => (
              <VersionButton
                key={entry.id}
                entry={entry}
                selected={entry.id === props.selectedId}
                disabled={props.disabled}
                onSelect={() => props.onSelect(entry)}
              />
            ))}
          </AccordionContent>
        </AccordionItem>
      ))}
    </Accordion>
  )
}

function PreviewPane({ loading, snapshot }: { loading: boolean; snapshot: HistorySnapshot | undefined }) {
  if (loading)
    return (
      <div className="history-preview-loading" role="status" aria-label="Loading version preview">
        <Loader2 className="history-preview-spinner" size={28} aria-hidden="true" />
      </div>
    )
  if (snapshot) return <SnapshotPreview key={snapshot.entry.id} snapshot={snapshot} />
  return <p>Select a version to preview it.</p>
}

function ConfirmRestoreDialog(props: { open: boolean; onOpenChange(open: boolean): void; onConfirm(): void }) {
  return (
    <Dialog.Root open={props.open} onOpenChange={props.onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="history-overlay" style={{ zIndex: 702 }} />
        <Dialog.Content className="history-confirm" data-testid="history-data-loss-confirmation">
          <Dialog.Title>Discard unsynced changes?</Dialog.Title>
          <Dialog.Description>
            All changes not yet synced to the cloud will be lost, including speaker notes and saved local versions.
            Later versions will become unavailable.
          </Dialog.Description>
          <div className="history-actions">
            <Dialog.Close className="history-button">Cancel</Dialog.Close>
            <button
              className="history-button history-button-primary"
              data-testid="history-confirm-restore"
              onClick={props.onConfirm}
            >
              Discard changes and restore
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

export default function HistoryDialog(props: Props) {
  const { open, onOpenChange, source } = props
  const [closedGroups, setClosedGroups] = useState<string[]>([])
  const [error, setError] = useState('')
  const preview = useVersionPreview(source, setError)
  const { snapshot, previewLoading } = preview
  const restore = useRestore(source, snapshot, props, setError)
  const list = useVersionList(open, source, preview, setError, (isOpen) => {
    restore.setConfirm(false)
    if (isOpen) setClosedGroups([])
  })
  const { restoring } = restore
  const groups = useMemo(() => groupHistory(list.entries), [list.entries])
  const blockReason = restoreBlockReason({ restoring, snapshot, previewLoading, canRestore: props.canRestore })
  return (
    <>
      <Dialog.Root open={open} onOpenChange={(value) => !restoring && onOpenChange(value)}>
        <Dialog.Portal>
          <Dialog.Overlay className="history-overlay" />
          <Dialog.Content
            className="history-dialog"
            data-testid="board-history-dialog"
            onEscapeKeyDown={(event) => restoring && event.preventDefault()}
            onInteractOutside={(event) => event.preventDefault()}
          >
            <div className="history-dialog-header">
              <Dialog.Title>Board history</Dialog.Title>
              <Dialog.Close
                className="history-button history-close"
                disabled={restoring}
                aria-label="Close board history"
              >
                <X size={20} aria-hidden="true" />
              </Dialog.Close>
            </div>
            <Dialog.Description className="history-dialog-description">
              Versions are saved as you work and kept for 30 days; named versions never expire. Restoring adds a new
              version, keeps later ones in history and keeps current sharing.
            </Dialog.Description>
            {error ? (
              <p role="alert" className="history-error">
                {error}
              </p>
            ) : null}
            <div className="history-layout">
              <aside className="history-list" aria-label="Saved board versions">
                <VersionGroups
                  groups={groups}
                  selectedId={preview.selectedId}
                  disabled={restoring}
                  onSelect={(entry) => void preview.select(entry)}
                  closedGroups={closedGroups}
                  setClosedGroups={setClosedGroups}
                />
                {!list.loading && !list.entries.length ? <p>No saved versions yet.</p> : null}
                {list.loading ? <p role="status">Loading versions…</p> : null}
                {list.cursor ? (
                  <button
                    className="history-button"
                    disabled={list.loading || restoring}
                    onClick={() => void list.loadMore()}
                  >
                    Load more versions
                  </button>
                ) : null}
              </aside>
              <section className="history-preview" aria-label="Version preview">
                <PreviewPane loading={previewLoading} snapshot={snapshot} />
                <div className="history-actions">
                  {blockReason ? (
                    <p className="history-restore-reason" data-testid="history-restore-reason">
                      {blockReason}
                    </p>
                  ) : null}
                  <button
                    className="history-button history-button-primary"
                    data-testid="history-restore"
                    disabled={Boolean(blockReason) || previewLoading || !snapshot}
                    onClick={() => void restore.requestRestore()}
                  >
                    Restore this version
                  </button>
                </div>
              </section>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      <ConfirmRestoreDialog
        open={restore.confirm}
        onOpenChange={restore.setConfirm}
        onConfirm={() => void restore.restore()}
      />
    </>
  )
}
