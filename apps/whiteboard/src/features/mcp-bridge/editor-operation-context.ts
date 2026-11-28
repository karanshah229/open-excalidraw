// The editor services every MCP bridge operation handler receives (see operation-handlers.ts).
import type { BinaryFiles, ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types'
import type { SlideDataContext } from './slide-data-operations'
import type { OperationHandlerEntry, OperationReply } from './operation-dispatch'

interface WorkspaceProject {
  id: string
  name: string
  ownerId: string
  createdAt: string
  updatedAt: string
}
interface WorkspaceBoard {
  id: string
  name: string
  projectId: string
  project?: { name?: string }
  updatedAt: string
  syncStatus?: string
}

export interface EditorOperationContext {
  boardId: string
  /** The mounted editor; non-null whenever a canvas handler runs. */
  getApi(): ExcalidrawImperativeAPI | null
  theme: 'light' | 'dark'
  scene: {
    getElements(): any[]
    setElements(next: any[]): void
    getAppState(): Record<string, unknown>
    setAppState(next: Record<string, unknown>): void
    getFiles(): BinaryFiles
  }
  sendScene(elements: any[], operationId?: string, result?: unknown): void
  reply: OperationReply
  zoomToContent(elements: readonly any[] | undefined, animate: boolean): void
  /** Speaker-notes context used when duplicating a slide. */
  notes(): { identity: string; boardId: string; projectId: string; cloud: boolean }
  slideData: {
    handle(operation: Record<string, any>, context: SlideDataContext): Promise<unknown>
    context(): SlideDataContext
  }
  share: {
    markShared(): void
  }
  workspace: {
    listWorkspace(): Promise<{ projects: WorkspaceProject[]; boards: WorkspaceBoard[] }>
    createProject(name: string): Promise<{ id: string }>
    createBoard(projectId: string, name: string): Promise<{ id: string; name: string; projectId: string }>
    renameBoard(boardId: string, name: string): Promise<void>
    changed(): void
    openBoard(boardId: string): void
  }
}

export type Handler = OperationHandlerEntry<EditorOperationContext>['run']
/** The mounted editor; canvas handlers only run while it is mounted. */
export const api = (context: EditorOperationContext) => context.getApi()!
