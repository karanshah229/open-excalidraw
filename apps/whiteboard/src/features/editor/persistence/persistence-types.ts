/** The editor's persistence boundary types (`useBoardPersistence`, ADR 008 §2.4). */
import type { Dispatch, MutableRefObject, SetStateAction } from 'react'
import type { BinaryFiles, ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types'
import type { useAuth } from '../../../lib/auth-context'
import type { CollaboratorPresence } from '../../collaboration'
import type { BoardShareConfig } from '../../sharing/sharing-service'
import type { HistorySource } from '../../history/history-model'
import type { EditorRefs } from '../editor-refs'
import type { EditorStatus } from '../editor-status'
import type { BoardMeta, EditorInitialData } from '../editor-types'
import type { V2SceneAdapter, V2SceneDeps } from './v2/scene-adapter'

export type AuthUser = ReturnType<typeof useAuth>['user']

export interface BoardPersistenceOptions {
  boardId: string
  refs: EditorRefs
  authUser: AuthUser
  isAuthLoading: boolean
  resolvedTheme: 'light' | 'dark'
  sceneSession: V2SceneDeps['sceneSession']
  triggerAutoCenter: () => void
  /** Publishes the scene to the MCP bridge after a local edit. */
  sendScene: (elements: any[]) => void
}

/** Opaque token for an in-flight file import; stale once the board or account changes. */
export interface ImportContext {
  epoch: number
  request: number
  uid: string | undefined
}

export interface SceneImports {
  /** True while a restore is saving. */
  isBlocked(): boolean
  /** Starts an import; invalidates any older in-flight import. */
  begin(): ImportContext
  /** The parsed file may still be applied: same board epoch, request and account, and the board is editable. */
  isApplicable(context: ImportContext): boolean
  /** Errors are reported only for the latest import of the current board. */
  isCurrent(context: ImportContext): boolean
  /** Replaces the scene as one undoable edit that wins LWW (B05), saved with reason `import`. */
  apply(
    api: ExcalidrawImperativeAPI,
    imported: { elements?: readonly any[] | null; appState?: any; files?: BinaryFiles },
  ): readonly any[]
}

/** Programmatic (MCP) access to the scene mirror and board-level actions. */
export interface PersistenceBridge {
  getElements(): any[]
  setElements(next: any[]): void
  getAppState(): Record<string, unknown>
  setAppState(next: Record<string, unknown>): void
  getFiles(): BinaryFiles
  isShared(): boolean
  canMutateCanvas(): boolean
  beginProgrammaticEdit(operationId: string): void
  endProgrammaticEdit(): void
  markShared(): void
  renameBoard(boardId: string, name: string): Promise<void>
}

export interface BoardPersistence {
  load: {
    initialData: EditorInitialData | null
    /** Bumped when a new scene is mounted; part of the Excalidraw key. */
    canvasEpoch: number
    boardMeta: BoardMeta | null
    accessDenied: boolean
    boardNotFound: boolean
    boardLoadFailed: boolean
    /** Set for Present-role recipients: the route shows `PresentationView` instead of the editor. */
    presentationConfig: BoardShareConfig | undefined
    retry(): void
  }
  status: {
    state: EditorStatus
    isReadOnly: boolean
    isSharedBoard: boolean
    /** A share was just created for this board: re-resolve access (live room). */
    markShared(): void
    /** Leave guard (B67): edits not yet saved to the cloud. */
    hasUnsavedChanges: boolean
    hasUnsavedChangesRef: MutableRefObject<boolean>
    hasPendingSave(): boolean
    isRestoreGated(): boolean
    document: { lastSyncError: string | null; revision: number | undefined }
    /** Bytes of the JSON payload for the info/status dropdowns. */
    getSceneSize(): { bytes: number; elementsCount: number }
  }
  edits: {
    onChange: V2SceneAdapter['onChange']
    flush(): Promise<void>
    imports: SceneImports
    /** Current scene mirror (Share dialog, Make a copy). */
    getScene(): { elements: any[]; appState: Record<string, unknown>; files: BinaryFiles }
  }
  room: {
    activeCollaborators: CollaboratorPresence[]
    onPointerUpdate(payload: { pointer: { x: number; y: number } }): void
    /** Beyond the live editor cap: view only, spectator banner. */
    isSpectator: boolean
    /** Collaboration banner (B55); informational, the canvas stays editable. */
    isTransitioningCollab: boolean
    isRefreshingAfterReconnect: boolean
  }
  history: {
    source: HistorySource | undefined
    open: boolean
    setOpen: Dispatch<SetStateAction<boolean>>
    restorationBlocked: boolean
    isLocal: boolean
    isDirty(): Promise<boolean>
    onRestoreStart(): void
    onRestoreComplete(): Promise<void>
    onRestoreFailed(): void
  }
  actions: {
    renameBoard(name: string, meta: BoardMeta): Promise<void>
    /** "Conflict" (an unreadable head): re-read and merge the cloud scene. */
    resolveConflict(): Promise<void>
  }
  bridge: PersistenceBridge
}
