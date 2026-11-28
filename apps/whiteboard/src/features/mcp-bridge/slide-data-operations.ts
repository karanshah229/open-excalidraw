import { doc, getDoc } from 'firebase/firestore'
import type { SceneSnapshot } from '../scene/scene-session'
import { getSlides, slideMetadata } from '../slides/slide-model'
import { createSlidePreviewCache } from '../slides/slide-preview-cache'
import { queuedSlideRender, slideRenderKey } from '../slides/slide-renderer'
import { callNote, noteKey, readNoteDraft, replaceNoteDraft, type NoteDraft } from '../slides/notes-store'
import {
  sharingService,
  policyRole,
  readSharePolicy,
  strongestRole,
  type BoardShareConfig,
} from '../sharing/sharing-service'
import { projectService, type ProjectPolicy } from '../sharing/project-service'
import { getFirebaseAuth, getFirestoreDb, isFirebaseConfigured } from '../../lib/firebase'
import { ensureAuthenticatedUser } from '../collaboration/anonymous-user'

export type SlideDataContext = {
  boardId: string
  projectId: string
  identity: string
  role: 'owner' | 'editor' | 'viewer' | 'presentation' | null
  local: boolean
  scene: SceneSnapshot
  config?: BoardShareConfig
}
export const slideDataOperations = new Set([
  'get_slides',
  'get_slide_notes',
  'set_slide_notes',
  'get_slide_preview',
  'get_share_info',
  'share_board',
  'share_project',
])
export function describeSlides(scene: SceneSnapshot) {
  return getSlides(scene.elements).map((slide, index) => ({
    id: slide.id,
    number: index + 1,
    x: slide.x,
    y: slide.y,
    width: slide.width,
    height: slide.height,
    orderKey: slideMetadata(slide)!.orderKey,
    elementIds: scene.elements
      .filter((element) => !element.isDeleted && element.frameId === slide.id)
      .map((element) => element.id),
  }))
}
function patchPolicy<T extends ProjectPolicy>(current: T, operation: Record<string, any>): T {
  if (
    operation.expectedAccessRevision !== undefined &&
    operation.expectedAccessRevision !== (current.accessRevision ?? 0)
  )
    throw new Error(`access_revision_conflict: currentRevision=${current.accessRevision ?? 0}`)
  if (operation.inviteEmail && operation.removeEmail) throw new Error('Use inviteEmail or removeEmail, not both.')
  const next = { ...current, invitedEmails: [...current.invitedEmails], collaborators: { ...current.collaborators } }
  if (operation.generalAccess !== undefined) next.generalAccess = operation.generalAccess
  if (operation.generalRole !== undefined) next.generalRole = operation.generalRole
  if (operation.inheritProjectAccess !== undefined) next.inheritProjectAccess = operation.inheritProjectAccess
  if (operation.inviteEmail) {
    const email = String(operation.inviteEmail).trim().toLowerCase()
    if (!next.invitedEmails.includes(email)) next.invitedEmails.push(email)
    next.collaborators[email] = {
      email,
      role: operation.inviteRole ?? 'editor',
      addedAt: next.collaborators[email]?.addedAt ?? new Date().toISOString(),
    }
  }
  if (operation.removeEmail) {
    const email = String(operation.removeEmail).trim().toLowerCase()
    next.invitedEmails = next.invitedEmails.filter((entry) => entry !== email)
    delete next.collaborators[email]
  }
  return next
}
async function projectInfo(projectId: string) {
  const db = getFirestoreDb()
  if (!db) throw new Error('Project sharing requires cloud access.')
  // Non-owners get a view without other people's emails (see readSharePolicy).
  const stored = await readSharePolicy('project', projectId)
  const user = getFirebaseAuth()?.currentUser
  let policy: ProjectPolicy & { ownerId: string; name?: string }
  if (stored) policy = stored as typeof policy
  else {
    if (!user) throw new Error('Project sharing policy not found.')
    const owned = await getDoc(doc(db, 'users', user.uid, 'projects', projectId))
    if (!owned.exists()) throw new Error('Project sharing policy not found.')
    policy = {
      ownerId: user.uid,
      name: owned.data().name,
      generalAccess: 'restricted',
      generalRole: 'viewer',
      collaborators: {},
      invitedEmails: [],
      accessRevision: 0,
    }
  }
  const effectiveRole = policyRole(policy)
  if (!effectiveRole) throw new Error('Project access denied.')
  return { policy, effectiveRole }
}

type Operation = Record<string, any>
type Slide = ReturnType<typeof getSlides>[number]
type PreviewCaches = {
  previews: ReturnType<typeof createSlidePreviewCache>
  pending: Map<string, Promise<Blob | null>>
}

const projectShareUrl = (projectId: string) => `${location.origin}/?projectId=${projectId}`
const boardShareUrl = (boardId: string) => `${location.origin}/boards/${boardId}`

async function shareProject(operation: Operation) {
  if (operation.boardId) throw new Error('Choose boardId or projectId, not both.')
  const projectId = String(operation.projectId)
  const { policy, effectiveRole } = await projectInfo(projectId)
  if (operation.type !== 'share_project')
    return { ok: true, projectId, shareUrl: projectShareUrl(projectId), ...policy, effectiveRole }
  if (effectiveRole !== 'owner') throw new Error('Only the project owner can change sharing.')
  const next = patchPolicy(policy, operation)
  const result = await projectService.manage(projectId, 'share', {
    policy: next,
    expectedRevision: next.accessRevision ?? 0,
  })
  return { ok: true, projectId, shareUrl: projectShareUrl(projectId), ...result.policy }
}

async function updateBoardShare(operation: Operation, current: BoardShareConfig, targetBoardId: string) {
  const updated = await sharingService.saveShareConfig(patchPolicy(current, operation))
  return {
    ok: true,
    boardId: targetBoardId,
    shareUrl: boardShareUrl(targetBoardId),
    generalAccess: updated.generalAccess,
    generalRole: updated.generalRole,
    accessRevision: updated.accessRevision,
    inheritProjectAccess: updated.inheritProjectAccess,
    invitedEmails: updated.invitedEmails,
    collaborators: updated.collaborators,
  }
}

async function boardShareInfo(current: BoardShareConfig, targetBoardId: string, context: SlideDataContext) {
  const { scene: _scene, ...info } = current
  let projectPolicy = current.projectPolicy
  if (current.projectId && getFirestoreDb()) {
    const parent = await readSharePolicy('project', current.projectId).catch(() => null)
    projectPolicy = parent ? (parent as ProjectPolicy & { ownerId?: string }) : undefined
  }
  const projectRole = current.inheritProjectAccess === false ? null : policyRole(projectPolicy)
  const fallbackRole = targetBoardId === context.boardId ? context.role : null
  return {
    ok: true,
    ...info,
    projectPolicy,
    projectRole,
    effectiveRole: strongestRole(policyRole(current), projectRole) ?? fallbackRole,
    shareUrl: boardShareUrl(targetBoardId),
  }
}

async function handleSharing(operation: Operation, context: SlideDataContext) {
  if (operation.type === 'share_project' || operation.projectId) return shareProject(operation)
  const targetBoardId = operation.boardId || context.boardId
  const current = await sharingService.getShareConfig(targetBoardId)
  if (operation.type === 'share_board') return updateBoardShare(operation, current, targetBoardId)
  return boardShareInfo(current, targetBoardId, context)
}

function blobToBase64(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1])
    reader.onerror = () => reject(reader.error ?? new Error('Slide preview could not be read.'))
    reader.readAsDataURL(blob)
  })
}

/** Renders once per (size, content) key; concurrent requests for the same key share the render. */
async function renderPreview(caches: PreviewCaches, slide: Slide, scene: SceneSnapshot, size: any) {
  const key = `${size}:${slideRenderKey(slide, scene)}`
  const slot = `${slide.id}:${size}`
  const stored = caches.previews.get(slot, key)
  if (stored) return { blob: stored, cached: true }
  if (!caches.pending.has(key))
    caches.pending.set(
      key,
      queuedSlideRender(slide, scene, size, () => true),
    )
  let blob: Blob | null | undefined
  try {
    blob = await caches.pending.get(key)
  } finally {
    caches.pending.delete(key)
  }
  if (!blob) throw new Error('Slide preview unavailable.')
  caches.previews.put(slot, key, blob)
  return { blob, cached: false }
}

async function slidePreview(caches: PreviewCaches, operation: Operation, slide: Slide, context: SlideDataContext) {
  const { blob, cached } = await renderPreview(caches, slide, context.scene, operation.size)
  if (blob.size > 8 * 1024 * 1024) throw new Error('Slide preview exceeds the image size limit.')
  const image = await blobToBase64(blob)
  return { boardId: context.boardId, slideId: slide.id, size: operation.size, cached, image }
}

const announceNotes = (boardId: string, slideId: string) =>
  window.dispatchEvent(new CustomEvent('slide-notes-updated', { detail: { boardId, slideId } }))

type NotesState = { key: string; draft: NoteDraft | undefined; cloud: boolean; canEdit: boolean }

async function writeCloudNotes(context: SlideDataContext, slideId: string, state: NotesState, next: NoteDraft) {
  const { boardId } = context
  const result = await callNote('write', boardId, context.projectId, slideId, next)
  if (result.conflict) return { ok: false, error: 'note_revision_conflict', currentRevision: result.revision }
  await replaceNoteDraft(state.key, state.draft?.mutationId, { ...next, revision: result.revision })
  announceNotes(boardId, slideId)
  return { boardId, slideId, noteRevision: result.revision, text: result.text }
}

async function writeLocalNotes(context: SlideDataContext, slideId: string, state: NotesState, next: NoteDraft) {
  const current = state.draft?.revision ?? 0
  if (current !== next.revision) return { ok: false, error: 'note_revision_conflict', currentRevision: current }
  next.revision++
  if (!(await replaceNoteDraft(state.key, state.draft?.mutationId, next)))
    throw new Error('note_draft_conflict: local notes changed during this operation.')
  announceNotes(context.boardId, slideId)
  return { boardId: context.boardId, slideId, noteRevision: next.revision, text: next.text }
}

async function setNotes(operation: Operation, context: SlideDataContext, slideId: string, state: NotesState) {
  const { draft, cloud } = state
  if (cloud && draft?.dirty)
    throw new Error('Unsynced speaker-note draft exists. Sync or resolve it in the board first.')
  if (!cloud && draft && draft.mutationId !== operation.expectedDraftMutationId)
    throw new Error('note_draft_conflict: read the current local notes before replacing them.')
  const next: NoteDraft = {
    key: state.key,
    text: operation.text,
    revision: operation.expectedRevision,
    dirty: false,
    mutationId: operation.mutationId ?? crypto.randomUUID(),
  }
  return cloud ? writeCloudNotes(context, slideId, state, next) : writeLocalNotes(context, slideId, state, next)
}

async function getNotes(context: SlideDataContext, slideId: string, state: NotesState) {
  const { draft, cloud } = state
  const note = cloud ? await callNote('read', context.boardId, context.projectId, slideId) : draft
  return {
    boardId: context.boardId,
    slideId,
    text: note?.text ?? '',
    noteRevision: note?.revision ?? 0,
    draftMutationId: draft?.mutationId,
    hasUnsyncedDraft: cloud && Boolean(draft?.dirty),
    readOnly: !state.canEdit,
  }
}

async function handleNotes(operation: Operation, context: SlideDataContext, slideId: string, canEdit: boolean) {
  if (!canEdit && context.role !== 'presentation') throw new Error('Speaker notes require editor or Present access.')
  if (operation.type === 'set_slide_notes' && !canEdit)
    throw new Error('Speaker notes are view-only with Present access.')
  const auth = getFirebaseAuth()
  if (!context.local && auth) await ensureAuthenticatedUser(auth)
  const identity = auth?.currentUser?.uid ?? context.identity
  const key = noteKey(identity, context.boardId, slideId)
  const draft = canEdit ? await readNoteDraft(key) : undefined
  const state: NotesState = { key, draft, cloud: !context.local && isFirebaseConfigured, canEdit }
  if (operation.type === 'get_slide_notes') return getNotes(context, slideId, state)
  return setNotes(operation, context, slideId, state)
}

const sharingOperations = new Set(['get_share_info', 'share_board', 'share_project'])

/** Shared by editor and audience adapters; these operations never need an Excalidraw API. */
export function createSlideDataHandler() {
  const caches: PreviewCaches = { previews: createSlidePreviewCache(), pending: new Map() }
  return {
    clear() {
      caches.previews.clear()
      caches.pending.clear()
    },
    async handle(operation: Operation, context: SlideDataContext) {
      if (!context.role) throw new Error('Board access denied.')
      if (operation.type === 'get_slides') return { boardId: context.boardId, slides: describeSlides(context.scene) }
      if (sharingOperations.has(operation.type)) return handleSharing(operation, context)
      const slide = getSlides(context.scene.elements).find((entry) => entry.id === operation.slideId)
      if (!slide) throw new Error('Slide not found.')
      if (operation.type === 'get_slide_preview') return slidePreview(caches, operation, slide, context)
      const canEdit = context.role === 'owner' || context.role === 'editor'
      return handleNotes(operation, context, slide.id, canEdit)
    },
  }
}
