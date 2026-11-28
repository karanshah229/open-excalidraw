/** The editor's file imports and the programmatic (MCP) bridge over the scene mirror. */
import type { MutableRefObject } from 'react'
import { CaptureUpdateAction } from '@excalidraw/excalidraw'
import { getFirebaseAuth } from '../../../lib/firebase'
import { replaceSceneTransform } from '../../board-core/merge'
import type { EditorRefs } from '../editor-refs'
import type { PersistenceBridge, SceneImports } from './persistence-types'
import type { V2SceneAdapter } from './v2/scene-adapter'

const currentUid = () => getFirebaseAuth()?.currentUser?.uid

export function createSceneImports(context: {
  refs: EditorRefs
  adapter: V2SceneAdapter
  restorationBlockedRef: MutableRefObject<boolean>
  canEditRef: MutableRefObject<boolean>
  themeRef: MutableRefObject<'light' | 'dark'>
}): SceneImports {
  const { refs, adapter } = context
  const isCurrent: SceneImports['isCurrent'] = (importContext) =>
    importContext.epoch === refs.boardEpochRef.current && importContext.request === refs.importRequestRef.current
  return {
    isBlocked: () => context.restorationBlockedRef.current,
    begin: () => ({ epoch: refs.boardEpochRef.current, request: ++refs.importRequestRef.current, uid: currentUid() }),
    isApplicable: (importContext) =>
      isCurrent(importContext) && importContext.uid === currentUid() && context.canEditRef.current,
    isCurrent,
    apply(api, imported) {
      const elements = replaceSceneTransform(
        api.getSceneElementsIncludingDeleted() as any[],
        (imported.elements ?? []) as any[],
      )
      refs.userHasInteractedRef.current = true
      refs.awaitingInitialSceneRef.current = false
      if (imported.files) api.addFiles(Object.values(imported.files))
      api.updateScene({
        elements: elements as any,
        appState: { ...imported.appState, theme: context.themeRef.current },
        captureUpdate: CaptureUpdateAction.IMMEDIATELY,
      })
      adapter.save('import')
      return elements
    },
  }
}

export function createPersistenceBridge(context: {
  refs: EditorRefs
  canEditRef: MutableRefObject<boolean>
  markShared(): void
  renameBoard: PersistenceBridge['renameBoard']
}): PersistenceBridge {
  const { refs } = context
  return {
    getElements: () => refs.elementsRef.current,
    setElements: (next) => {
      refs.elementsRef.current = next
    },
    getAppState: () => refs.appStateRef.current,
    setAppState: (next) => {
      refs.appStateRef.current = next
    },
    getFiles: () => refs.filesRef.current,
    isShared: () => refs.isSharedBoardRef.current,
    canMutateCanvas: () => context.canEditRef.current && Boolean(refs.apiRef.current),
    beginProgrammaticEdit: (operationId) => {
      refs.userHasInteractedRef.current = true
      refs.operationRef.current = operationId
    },
    endProgrammaticEdit: () => {
      refs.operationRef.current = null
    },
    markShared: context.markShared,
    renameBoard: context.renameBoard,
  }
}

/** Bytes of the JSON payload for the info/status dropdowns. */
export function sceneSize(refs: EditorRefs): { bytes: number; elementsCount: number } {
  const scene = { elements: refs.elementsRef.current, files: refs.filesRef.current, appState: refs.appStateRef.current }
  return {
    bytes: new TextEncoder().encode(JSON.stringify(scene)).length,
    elementsCount: refs.elementsRef.current.filter((element) => !element.isDeleted).length,
  }
}
