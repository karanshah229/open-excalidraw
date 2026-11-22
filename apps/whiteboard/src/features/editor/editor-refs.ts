/**
 * Mutable per-editor state shared between the board editor's hooks.
 *
 * These refs used to be 56 `useRef` calls inside `BoardEditor`. Refs that only
 * one hook needs now live in that hook; the ones here are read or written by
 * more than one concern (load, save pipeline, remote apply, restore gating,
 * collaboration, import, MCP bridge). Most are internal to the v1 persistence
 * boundary (`useBoardPersistence`); the editor-level hooks only touch the
 * scene mirror, the API ref and the interaction flags.
 */
import { useRef, useState, type MutableRefObject } from 'react'
import type { BinaryFiles, ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types'
import type { BoardDocument, BoardScene } from '@agentic-whiteboard/storage'
import type { BoardShareConfig } from '../sharing/sharing-service'
import { generateSessionId } from '../collaboration'
import type { PendingSceneOwner } from './pending-scene'

export interface HistoryHead {
  generation: number
  restoreFence?: number
  restoreOperationId?: string | null
  currentVersionId?: string
  headRevisionId?: string
  nameRevision?: number
}

export interface EditorRefs {
  // DOM / API
  apiRef: MutableRefObject<ExcalidrawImperativeAPI | null>
  /** Per-page connection id shared by RTDB activeSessions and presence (B49). */
  sessionIdRef: MutableRefObject<string>
  // Scene mirror: the source of truth for saves
  documentRef: MutableRefObject<BoardDocument | null>
  elementsRef: MutableRefObject<any[]>
  deletionLedgerRef: MutableRefObject<NonNullable<BoardScene['deletionLedger']>>
  filesRef: MutableRefObject<BinaryFiles>
  appStateRef: MutableRefObject<Record<string, unknown>>
  // Save pipeline
  saveTimer: MutableRefObject<number | undefined>
  remoteSceneSaveTimer: MutableRefObject<number | undefined>
  saveChainRef: MutableRefObject<Promise<void>>
  draftChainRef: MutableRefObject<Promise<unknown>>
  pendingSceneRef: MutableRefObject<BoardScene | null>
  /** Board and account the pending scene was captured for (risk H2). */
  pendingSceneOwnerRef: MutableRefObject<PendingSceneOwner | null>
  savedSignature: MutableRefObject<string | undefined>
  committedSignatureRef: MutableRefObject<string | undefined>
  // Remote apply
  applyingRemoteSceneRef: MutableRefObject<boolean>
  remoteSceneBaseSignatureRef: MutableRefObject<string | null | undefined>
  remoteSceneContentSignatureRef: MutableRefObject<string | null>
  remoteSceneApplyRafRef: MutableRefObject<number | null>
  persistRemoteSceneRef: MutableRefObject<((scene: BoardScene) => void) | null>
  // Fencing
  boardEpochRef: MutableRefObject<number>
  sceneGenerationRef: MutableRefObject<number | undefined>
  generationConflictRef: MutableRefObject<boolean>
  generationConflictReasonRef: MutableRefObject<string | null>
  historyProtocolRef: MutableRefObject<boolean>
  historyHeadRef: MutableRefObject<HistoryHead | undefined>
  restoreGateRef: MutableRefObject<boolean>
  restoreGateBaseRef: MutableRefObject<{ generation?: number; restoreFence?: number; currentVersionId?: string } | undefined>
  restoreHydrateRef: MutableRefObject<() => Promise<void>>
  baselineInFlightRef: MutableRefObject<Promise<unknown> | undefined>
  historyBaselineSceneRef: MutableRefObject<BoardScene | undefined>
  historyReadContextRef: MutableRefObject<{ contextId: string; notesPageCount: number; generation: number } | undefined>
  reconnectBarrierRef: MutableRefObject<boolean>
  importRequestRef: MutableRefObject<number>
  // Interaction
  userHasInteractedRef: MutableRefObject<boolean>
  awaitingInitialSceneRef: MutableRefObject<boolean>
  hasAutoZoomedRef: MutableRefObject<boolean>
  // Access mirrors
  ownedSyncBlockedRef: MutableRefObject<boolean>
  canEditBoardRef: MutableRefObject<boolean>
  isSharedBoardRef: MutableRefObject<boolean>
  accessDeniedRef: MutableRefObject<boolean>
  sharedConfigRef: MutableRefObject<BoardShareConfig | undefined>
  isLazyCollabActiveRef: MutableRefObject<boolean>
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
    documentRef: useRef<BoardDocument | null>(null),
    elementsRef: useRef<any[]>([]),
    deletionLedgerRef: useRef<NonNullable<BoardScene['deletionLedger']>>([]),
    filesRef: useRef<BinaryFiles>({}),
    appStateRef: useRef<Record<string, unknown>>({}),
    saveTimer: useRef<number>(),
    remoteSceneSaveTimer: useRef<number>(),
    saveChainRef: useRef<Promise<void>>(Promise.resolve()),
    draftChainRef: useRef<Promise<unknown>>(Promise.resolve()),
    pendingSceneRef: useRef<BoardScene | null>(null),
    pendingSceneOwnerRef: useRef<PendingSceneOwner | null>(null),
    savedSignature: useRef<string>(),
    committedSignatureRef: useRef<string>(),
    applyingRemoteSceneRef: useRef(false),
    remoteSceneBaseSignatureRef: useRef<string | null | undefined>(undefined),
    remoteSceneContentSignatureRef: useRef<string | null>(null),
    remoteSceneApplyRafRef: useRef<number | null>(null),
    persistRemoteSceneRef: useRef<((scene: BoardScene) => void) | null>(null),
    boardEpochRef: useRef(0),
    sceneGenerationRef: useRef<number>(),
    generationConflictRef: useRef(false),
    generationConflictReasonRef: useRef<string | null>(null),
    historyProtocolRef: useRef(false),
    historyHeadRef: useRef<HistoryHead>(),
    restoreGateRef: useRef(false),
    restoreGateBaseRef: useRef<{ generation?: number; restoreFence?: number; currentVersionId?: string }>(),
    restoreHydrateRef: useRef<() => Promise<void>>(async () => {}),
    baselineInFlightRef: useRef<Promise<unknown>>(),
    historyBaselineSceneRef: useRef<BoardScene>(),
    historyReadContextRef: useRef<{ contextId: string; notesPageCount: number; generation: number }>(),
    reconnectBarrierRef: useRef(false),
    importRequestRef: useRef(0),
    userHasInteractedRef: useRef(false),
    awaitingInitialSceneRef: useRef(true),
    hasAutoZoomedRef: useRef(false),
    ownedSyncBlockedRef: useRef(false),
    canEditBoardRef: useRef(false),
    isSharedBoardRef: useRef(false),
    accessDeniedRef: useRef(false),
    sharedConfigRef: useRef<BoardShareConfig | undefined>(),
    isLazyCollabActiveRef: useRef(false),
    operationRef: useRef<string | null>(null),
  }
  // The bag itself is stable: every member is a stable ref object.
  const stable = useRef(refs)
  return stable.current
}
