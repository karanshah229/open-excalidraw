/**
 * Mutable per-editor state shared between the board editor's hooks: the
 * Excalidraw API, the scene mirror (read by the MCP bridge, Share and Make a
 * copy), remote-apply bookkeeping and the interaction flags.
 */
import { useRef, useState, type MutableRefObject } from 'react'
import type { BinaryFiles, ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types'
import { generateSessionId } from '../collaboration'

export interface EditorRefs {
  // DOM / API
  apiRef: MutableRefObject<ExcalidrawImperativeAPI | null>
  /** Per-page connection id of the live room and presence (B49). */
  sessionIdRef: MutableRefObject<string>
  // Scene mirror
  elementsRef: MutableRefObject<any[]>
  filesRef: MutableRefObject<BinaryFiles>
  appStateRef: MutableRefObject<Record<string, unknown>>
  // Remote apply
  applyingRemoteSceneRef: MutableRefObject<boolean>
  remoteSceneApplyRafRef: MutableRefObject<number | null>
  // Fencing
  boardEpochRef: MutableRefObject<number>
  importRequestRef: MutableRefObject<number>
  // Interaction
  userHasInteractedRef: MutableRefObject<boolean>
  awaitingInitialSceneRef: MutableRefObject<boolean>
  hasAutoZoomedRef: MutableRefObject<boolean>
  // Access mirror
  isSharedBoardRef: MutableRefObject<boolean>
  // MCP
  /** Id of the MCP operation currently mutating the canvas; suppresses scene echo. */
  operationRef: MutableRefObject<string | null>
}

/** Creates the shared refs once per editor instance (the instance survives board changes). */
export function useEditorRefs(): EditorRefs {
  const [sessionId] = useState(generateSessionId)
  const refs: EditorRefs = {
    apiRef: useRef<ExcalidrawImperativeAPI | null>(null),
    sessionIdRef: useRef(sessionId),
    elementsRef: useRef<any[]>([]),
    filesRef: useRef<BinaryFiles>({}),
    appStateRef: useRef<Record<string, unknown>>({}),
    applyingRemoteSceneRef: useRef(false),
    remoteSceneApplyRafRef: useRef<number | null>(null),
    boardEpochRef: useRef(0),
    importRequestRef: useRef(0),
    userHasInteractedRef: useRef(false),
    awaitingInitialSceneRef: useRef(true),
    hasAutoZoomedRef: useRef(false),
    isSharedBoardRef: useRef(false),
    operationRef: useRef<string | null>(null),
  }
  // The bag itself is stable: every member is a stable ref object.
  const stable = useRef(refs)
  return stable.current
}
