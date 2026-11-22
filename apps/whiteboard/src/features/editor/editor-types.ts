import type { BinaryFiles } from '@excalidraw/excalidraw/types'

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
