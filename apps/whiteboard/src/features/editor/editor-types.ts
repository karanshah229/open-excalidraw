import type { Dispatch, SetStateAction } from 'react'
import type { BinaryFiles } from '@excalidraw/excalidraw/types'
import type { BoardScene } from '@agentic-whiteboard/storage'
import type { BoardShareConfig } from '../sharing/sharing-service'
import type { HistorySource } from '../history/history-model'
import type { EditorStatus } from './editor-status'

export interface BoardMeta {
  boardName: string
  projectId: string
  projectName: string
  projectOwnerId?: string
  projectOwnerName?: string
  projectOwnerEmail?: string
  createdAt?: string
  updatedAt?: string
}

/** Excalidraw mounts only once this is non-null; a new object remounts nothing by itself (see canvasEpoch). */
export interface EditorInitialData {
  elements: any[]
  appState: any
  files?: BinaryFiles
  libraryItems: Promise<any[]>
  scrollToContent?: boolean
}

type Setter<T> = Dispatch<SetStateAction<T>>

/** React state setters shared by the persistence sub-hooks (all stable). */
export interface BoardSessionSetters {
  setState: Setter<EditorStatus>
  setIsReadOnly: Setter<boolean>
  setAccessDenied: Setter<boolean>
  setBoardNotFound: Setter<boolean>
  setBoardLoadFailed: Setter<boolean>
  setAccessRevision: Setter<number>
  setIsSharedBoard: Setter<boolean>
  setPresentationConfig: Setter<BoardShareConfig | undefined>
  setInitialData: Setter<EditorInitialData | null>
  setCanvasEpoch: Setter<number>
  setBoardMeta: Setter<BoardMeta | null>
  setRecoveredSharedScene: Setter<BoardScene | null>
  setHistoryOpen: Setter<boolean>
  setHistorySource: Setter<HistorySource | undefined>
  setRestorationBlocked: Setter<boolean>
  setRestorationError: Setter<string>
  setHistoryGeneration: Setter<number | undefined>
  setHistoryFence: Setter<number | undefined>
  setIsTransitioningCollab: Setter<boolean>
  setIsRefreshingAfterReconnect: Setter<boolean>
}
