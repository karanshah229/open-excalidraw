/**
 * Editor-side handlers for MCP bridge operations: one handler per operation
 * type plus the `editorOperationHandlers` map consumed by
 * `dispatchBridgeOperation`. Handlers receive everything through
 * `EditorOperationContext`; they never touch editor refs or services directly.
 *
 * Reply conventions are unchanged from the former inline switch: canvas edits
 * reply with a `scene` message (`sendScene(next, id, result)`), queries reply
 * with an `operation_result`.
 */
import { convertToExcalidrawElements, exportToSvg, newElementWith } from '@excalidraw/excalidraw'
import type { BinaryFiles, ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types'
import type { BoardScene } from '@agentic-whiteboard/storage'
import { getSlides } from '../slides/slide-model'
import { commitSlideCommand, createSlide, duplicateSlide } from '../slides/slide-commands'
import { copySlideNotes } from '../slides/notes-store'
import { getCanvasOffsets } from '../editor/canvas-viewport'
import { computeAutoLayout, generateArchitecturalTemplate, type ArchitectureTemplateType } from './mcp-operations'
import { describeSlides, slideDataOperations, type SlideDataContext } from './slide-data-operations'
import { drawingOperationTypes, type BridgeOperation } from './bridge-protocol'
import type { OperationHandlerEntry, OperationHandlerMap, OperationReply } from './operation-dispatch'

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
    isShared(): boolean
    publishToShareIfPrivate(scene: BoardScene): Promise<void>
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

type Handler = OperationHandlerEntry<EditorOperationContext>['run']
const canvas = (run: Handler): OperationHandlerEntry<EditorOperationContext> => ({ kind: 'canvas', run })
const data = (run: Handler): OperationHandlerEntry<EditorOperationContext> => ({ kind: 'data', run })
const api = (context: EditorOperationContext) => context.getApi()!
const bumpVersion = (element: any) => ({
  version: (element.version ?? 1) + 1,
  versionNonce: Math.floor(Math.random() * 1e9),
})

/** Replaces the scene mirror and the canvas with `next`. */
function commitElements(context: EditorOperationContext, next: any[]) {
  context.scene.setElements(next)
  api(context).updateScene({ elements: next })
}

const slideDataOperation: Handler = async (operation, context) => {
  const result = await context.slideData.handle(operation, context.slideData.context())
  const sharedCurrentBoard = operation.type === 'share_board' && (!operation.boardId || operation.boardId === context.boardId)
  if (sharedCurrentBoard && !context.share.isShared()) {
    // A board opened before its share registration completed still uses
    // private saves. Publish its current scene once, then use live shared saves.
    const appState = context.scene.getAppState()
    await context.share.publishToShareIfPrivate({
      elements: context.scene.getElements(),
      files: (context.getApi()?.getFiles() ?? {}) as BoardScene['files'],
      appState: {
        theme: context.theme,
        viewBackgroundColor: appState.viewBackgroundColor,
        gridModeEnabled: appState.gridModeEnabled,
        objectsSnapModeEnabled: appState.objectsSnapModeEnabled,
      },
    })
  }
  context.reply(operation.id, true, result)
  if (sharedCurrentBoard) context.share.markShared()
}

const addElements: Handler = (operation, context) => {
  const wasEmpty = context.scene.getElements().length === 0
  const next = [...context.scene.getElements(), ...convertToExcalidrawElements(operation.elements, { regenerateIds: true })]
  commitElements(context, next)
  context.sendScene(next, operation.id)
  if (wasEmpty && context.getApi()) {
    requestAnimationFrame(() => context.zoomToContent(next, true))
  }
}

const updateElements: Handler = (operation, context) => {
  const patches = new Map(operation.patches.map((patch: any) => [patch.id, patch.changes]))
  const next = context.scene
    .getElements()
    .map((element) => (patches.has(element.id) ? newElementWith(element, patches.get(element.id) as any) : element))
  commitElements(context, next)
  context.sendScene(next, operation.id)
}

const createSlideOperation: Handler = (operation, context) => {
  try {
    const slideId = createSlide(api(context), operation as any)
    const elements = [...api(context).getSceneElementsIncludingDeleted()]
    context.scene.setElements(elements)
    context.sendScene(elements, operation.id, {
      boardId: context.boardId,
      slide: describeSlides({ elements, files: {}, background: '#ffffff', theme: context.theme }).find(
        (slide) => slide.id === slideId,
      ),
    })
  } catch (error) {
    context.reply(operation.id, false, undefined, error instanceof Error ? error.message : String(error))
  }
}

const slideCommand: Handler = (operation, context) => {
  const editor = api(context)
  const slide = getSlides(editor.getSceneElements()).find((entry) => entry.id === operation.slideId)
  if (!slide) {
    context.reply(operation.id, false, null, 'Slide not found.')
    return
  }
  if (operation.action === 'duplicate') {
    const copiedId = duplicateSlide(editor, slide.id)
    if (copiedId) void copySlideNotes(context.notes(), slide.id, copiedId).catch(console.error)
  } else if (operation.action === 'earlier' || operation.action === 'later') {
    commitSlideCommand(editor, { type: 'move', id: slide.id, offset: operation.action === 'earlier' ? -1 : 1 })
  } else if (operation.action === 'move_before' || operation.action === 'move_after') {
    if (!getSlides(editor.getSceneElements()).some((entry) => entry.id === operation.targetSlideId)) {
      context.reply(operation.id, false, undefined, 'Target slide not found.')
      return
    }
    commitSlideCommand(editor, {
      type: 'place',
      id: slide.id,
      targetId: operation.targetSlideId,
      after: operation.action === 'move_after',
    })
  } else if (operation.action === 'remove') commitSlideCommand(editor, { type: 'remove', id: slide.id })
  else {
    context.reply(operation.id, false, null, 'Unsupported slide command.')
    return
  }
  context.sendScene([...editor.getSceneElementsIncludingDeleted()], operation.id)
}

const deleteElements: Handler = (operation, context) => {
  const ids = new Set(operation.ids)
  const next = context.scene
    .getElements()
    .map((element) => (ids.has(element.id) ? newElementWith(element, { isDeleted: true }) : element))
  commitElements(context, next)
  context.sendScene(next, operation.id)
}

const clearCanvas: Handler = (operation, context) => {
  const current = context.scene.getElements()
  const clearedCount = current.filter((e) => !e.isDeleted).length
  const next = current.map((element) => newElementWith(element, { isDeleted: true }))
  commitElements(context, next)
  context.sendScene(next, operation.id, { ok: true, clearedCount })
}

const setSelection: Handler = (operation, context) => {
  const ids: string[] = Array.isArray(operation.ids) ? operation.ids : []
  const selectedMap: Record<string, true> = {}
  for (const id of ids) selectedMap[id] = true
  api(context).updateScene({ appState: { selectedElementIds: selectedMap } })
  context.scene.setAppState({ ...context.scene.getAppState(), selectedElementIds: selectedMap })
  context.reply(operation.id, true, { ok: true, selectedCount: ids.length, selectedIds: ids })
}

const zoomToContent: Handler = (operation, context) => {
  const editor = api(context)
  const targetIds: string[] | undefined = operation.targetIds
  const animate = Boolean(operation.animate ?? true)
  if (targetIds && targetIds.length > 0) {
    const targetSet = new Set(targetIds)
    const targets = editor.getSceneElements().filter((e) => targetSet.has(e.id) && !e.isDeleted)
    if (targets.length > 0) {
      const appState = editor.getAppState()
      editor.scrollToContent(targets, {
        fitToContent: true,
        animate,
        maxZoom: 1,
        canvasOffsets: getCanvasOffsets(appState.width, appState.height),
      })
    }
  } else {
    context.zoomToContent(undefined, animate)
  }
  context.reply(operation.id, true, { ok: true, message: 'Viewport updated' })
}

const findElements: Handler = (operation, context) => {
  const query = (operation.query ?? '').toLowerCase().trim()
  const filterType = operation.elementType ? String(operation.elementType).toLowerCase().trim() : undefined
  const matches = context.scene
    .getElements()
    .filter((e) => !e.isDeleted)
    .filter((e) => {
      if (filterType && e.type !== filterType) return false
      if (!query) return true
      const idMatch = String(e.id || '')
        .toLowerCase()
        .includes(query)
      const textMatch = typeof e.text === 'string' && e.text.toLowerCase().includes(query)
      const labelMatch = e.label && typeof e.label.text === 'string' && e.label.text.toLowerCase().includes(query)
      return idMatch || textMatch || labelMatch
    })
    .map((e) => ({
      id: e.id,
      type: e.type,
      x: e.x,
      y: e.y,
      width: e.width,
      height: e.height,
      text: e.text || e.label?.text || undefined,
      strokeColor: e.strokeColor,
      backgroundColor: e.backgroundColor,
      groupIds: e.groupIds || [],
    }))
  context.reply(operation.id, true, { ok: true, count: matches.length, elements: matches })
}

const groupElements: Handler = (operation, context) => {
  const ids = new Set<string>(operation.ids || [])
  const newGroupId = `group_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
  const next = context.scene.getElements().map((el) => {
    if (!ids.has(el.id)) return el
    const groupIds = Array.isArray(el.groupIds) ? [...el.groupIds] : []
    if (!groupIds.includes(newGroupId)) groupIds.push(newGroupId)
    return { ...el, groupIds, ...bumpVersion(el) }
  })
  commitElements(context, next)
  context.sendScene(next, operation.id, { ok: true, groupId: newGroupId, groupedCount: ids.size })
}

const ungroupElements: Handler = (operation, context) => {
  const ids = new Set<string>(operation.ids || [])
  const targetGroupId = operation.groupId as string | undefined
  const next = context.scene.getElements().map((el) => {
    if (!(ids.has(el.id) || (targetGroupId && Array.isArray(el.groupIds) && el.groupIds.includes(targetGroupId))))
      return el
    const groupIds = Array.isArray(el.groupIds)
      ? targetGroupId
        ? el.groupIds.filter((g: string) => g !== targetGroupId)
        : []
      : []
    return { ...el, groupIds, ...bumpVersion(el) }
  })
  commitElements(context, next)
  context.sendScene(next, operation.id, { ok: true, message: 'Elements ungrouped' })
}

const exportImage: Handler = async (operation, context) => {
  try {
    const elements = context.scene.getElements().filter((e) => !e.isDeleted)
    const svgEl = await exportToSvg({
      elements: elements as any,
      appState: {
        exportBackground: operation.exportBackground ?? true,
        exportWithDarkMode: operation.darkMode ?? context.theme === 'dark',
        theme: context.theme,
      },
      files: context.scene.getFiles(),
      exportPadding: operation.exportPadding ?? 16,
      skipInliningFonts: true,
      renderEmbeddables: false,
    })
    context.reply(operation.id, true, { ok: true, format: 'svg', elementCount: elements.length, svg: svgEl.outerHTML })
  } catch (err: any) {
    context.reply(operation.id, false, null, err?.message || 'Failed to export SVG')
  }
}

const insertLibraryItem: Handler = (operation, context) => {
  const template = operation.template as ArchitectureTemplateType
  const x = typeof operation.x === 'number' ? operation.x : 200
  const y = typeof operation.y === 'number' ? operation.y : 200
  const skeletons = generateArchitecturalTemplate(template, x, y, operation.label as string | undefined)
  const converted = convertToExcalidrawElements(skeletons as any, { regenerateIds: true })
  const next = [...context.scene.getElements(), ...converted]
  commitElements(context, next)
  context.sendScene(next, operation.id, {
    ok: true,
    template,
    insertedCount: converted.length,
    insertedIds: converted.map((e) => e.id),
  })
  requestAnimationFrame(() => context.zoomToContent(next, true))
}

const autoLayout: Handler = (operation, context) => {
  const next = computeAutoLayout(context.scene.getElements(), {
    layout: operation.layout || 'horizontal',
    ids: operation.ids,
    spacing: operation.spacing,
    columns: operation.columns,
    startX: operation.startX,
    startY: operation.startY,
  })
  commitElements(context, next)
  context.sendScene(next, operation.id, { ok: true, layout: operation.layout || 'horizontal' })
  requestAnimationFrame(() => context.zoomToContent(next, true))
}

const setCanvasBackground: Handler = (operation, context) => {
  const color = String(operation.color || 'transparent')
  context.scene.setAppState({ ...context.scene.getAppState(), viewBackgroundColor: color })
  api(context).updateScene({ appState: { viewBackgroundColor: color } })
  context.sendScene(context.scene.getElements(), operation.id, { ok: true, viewBackgroundColor: color })
}

const listProjects: Handler = async (operation, context) => {
  try {
    const result = await context.workspace.listWorkspace()
    context.reply(operation.id, true, {
      ok: true,
      projects: result.projects.map((p) => ({
        id: p.id,
        name: p.name,
        ownerId: p.ownerId,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
      })),
    })
  } catch (err: any) {
    context.reply(operation.id, false, null, err?.message || 'Failed to list projects')
  }
}

const listBoards: Handler = async (operation, context) => {
  try {
    const result = await context.workspace.listWorkspace()
    let boards = result.boards
    if (operation.projectId) boards = boards.filter((b) => b.projectId === operation.projectId)
    context.reply(operation.id, true, {
      ok: true,
      boards: boards.map((b) => ({
        id: b.id,
        name: b.name,
        projectId: b.projectId,
        projectName: b.project?.name,
        updatedAt: b.updatedAt,
        syncStatus: b.syncStatus,
      })),
    })
  } catch (err: any) {
    context.reply(operation.id, false, null, err?.message || 'Failed to list boards')
  }
}

const createBoard: Handler = async (operation, context) => {
  try {
    const name = String(operation.name || 'Untitled')
    let projectId = operation.projectId
    if (!projectId) {
      const result = await context.workspace.listWorkspace()
      projectId = result.projects[0]?.id
      if (!projectId) projectId = (await context.workspace.createProject('General')).id
    }
    const newBoard = await context.workspace.createBoard(projectId, name)
    context.workspace.changed()
    if (operation.openBoard) context.workspace.openBoard(newBoard.id)
    context.reply(operation.id, true, {
      ok: true,
      board: { id: newBoard.id, name: newBoard.name, projectId: newBoard.projectId },
    })
  } catch (err: any) {
    context.reply(operation.id, false, null, err?.message || 'Failed to create board')
  }
}

const renameBoard: Handler = async (operation, context) => {
  try {
    const targetBoardId = (operation.boardId as string) || context.boardId
    const newName = String(operation.name || 'Untitled').trim()
    await context.workspace.renameBoard(targetBoardId, newName)
    context.reply(operation.id, true, { ok: true, boardId: targetBoardId, name: newName })
  } catch (err: any) {
    context.reply(operation.id, false, null, err?.message || 'Failed to rename board')
  }
}

const switchBoard: Handler = (operation, context) => {
  try {
    const targetBoardId = String(operation.boardId)
    context.workspace.openBoard(targetBoardId)
    context.reply(operation.id, true, { ok: true, boardId: targetBoardId })
  } catch (err: any) {
    context.reply(operation.id, false, null, err?.message || 'Failed to switch board')
  }
}

const canvasHandlers: Record<string, Handler> = {
  add_elements: addElements,
  update_elements: updateElements,
  create_slide: createSlideOperation,
  slide_command: slideCommand,
  delete_elements: deleteElements,
  clear_canvas: clearCanvas,
  set_selection: setSelection,
  zoom_to_content: zoomToContent,
  find_elements: findElements,
  group_elements: groupElements,
  ungroup_elements: ungroupElements,
  export_image: exportImage,
  insert_library_item: insertLibraryItem,
  auto_layout: autoLayout,
  set_canvas_background: setCanvasBackground,
  list_projects: listProjects,
  list_boards: listBoards,
  create_board: createBoard,
  rename_board: renameBoard,
  switch_board: switchBoard,
}

/** Every operation the editor adapter accepts. Workspace queries keep the canvas guard, as before. */
export const editorOperationHandlers: OperationHandlerMap<EditorOperationContext> = Object.freeze({
  ...Object.fromEntries(Array.from(slideDataOperations, (type) => [type, data(slideDataOperation)])),
  ...Object.fromEntries(Object.entries(canvasHandlers).map(([type, run]) => [type, canvas(run)])),
})

/** Operation types the editor's MCP bridge adapter accepts; anything else is answered with an error. */
export const editorBridgeOperationTypes: ReadonlySet<string> = new Set([...drawingOperationTypes, ...slideDataOperations])

export type { BridgeOperation }
