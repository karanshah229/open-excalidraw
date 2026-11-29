import { useEffect, useState, useMemo, useRef, type ReactNode } from 'react'
import { isEmailAddress } from '../lib/email-address'
import * as Dialog from '@radix-ui/react-dialog'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import * as Popover from '@radix-ui/react-popover'
import { Check, ChevronDown, Globe, HelpCircle, Link2, Lock, Plus, Trash2, User as UserIcon } from 'lucide-react'
import {
  sharingService,
  type BoardCollaborator,
  type BoardShareConfig,
  type ShareAccessLevel,
  type ShareRole,
} from '../features/sharing/sharing-service'
import { useAuth } from '../lib/auth-context'
import { useUser } from '../lib/user-context'
import { projectService } from '../features/sharing/project-service'
import type { BoardScene } from '@agentic-whiteboard/storage'

export interface ShareModalProps {
  initialConfig?: BoardShareConfig
  onSaveConfig?: (config: BoardShareConfig) => Promise<BoardShareConfig | void>
  shareUrl?: string
  resourceType?: 'board' | 'project'
  open: boolean
  onOpenChange: (open: boolean) => void
  onShareConfigSaved?: () => void
  boardId: string
  boardName: string
  ownerId?: string
  ownerName?: string
  ownerEmail?: string
  ownerPhotoURL?: string
  scene?: BoardScene
}

type ResourceType = NonNullable<ShareModalProps['resourceType']>
type Owner = { id: string; isCurrent: boolean; name: string; email: string; photo: string | undefined }

const ROLE_LABELS: Record<ShareRole, string> = { viewer: 'Viewer', editor: 'Editor', presentation: 'Present' }
const roleLabel = (role: ShareRole) => ROLE_LABELS[role] ?? 'Viewer'
const ALL_ROLES: ShareRole[] = ['viewer', 'editor', 'presentation']

function accessDescription(access: ShareAccessLevel, role: ShareRole) {
  if (access !== 'anyone_with_link') return 'Only people with access can open with the link'
  if (role === 'editor') return 'Anyone on the internet with the link can edit'
  if (role === 'presentation') return 'Anyone with the link can present this board and read speaker notes.'
  return 'Anyone on the internet with the link can view'
}

/** The owner shown in the dialog: the given owner, else the signed-in user when they own it. */
function useOwner(props: ShareModalProps): Owner {
  const { user: authUser } = useAuth()
  const { fullName, user: localUser } = useUser()
  const { ownerId, ownerName, ownerEmail, ownerPhotoURL, initialConfig } = props
  const id = ownerId && ownerId !== 'local-user' ? ownerId : (authUser?.uid ?? 'local-user')
  const isCurrent = id === (authUser?.uid ?? 'local-user')
  const currentName = fullName || authUser?.displayName || 'User'
  const currentEmail = authUser?.email || localUser?.email || ''
  return {
    id,
    isCurrent,
    name: ownerName || initialConfig?.ownerName || (isCurrent ? currentName : 'Owner'),
    email: ownerEmail || initialConfig?.ownerEmail || (isCurrent ? currentEmail : ''),
    photo: ownerPhotoURL || initialConfig?.ownerPhotoURL || (isCurrent ? authUser?.photoURL : undefined) || undefined,
  }
}

function defaultConfig(boardId: string, boardName: string, owner: Owner, scene?: BoardScene): BoardShareConfig {
  const now = new Date().toISOString()
  return {
    boardId,
    boardName,
    ownerId: owner.id,
    ownerName: owner.name,
    ownerEmail: owner.email,
    ownerPhotoURL: owner.photo,
    generalAccess: 'restricted',
    generalRole: 'viewer',
    invitedEmails: [],
    collaborators: {},
    scene,
    createdAt: now,
    updatedAt: now,
  }
}

/** The stored policy with the owner and scene filled in from what the dialog knows. */
function withKnownDetails(config: BoardShareConfig, owner: Owner, scene?: BoardScene): BoardShareConfig {
  const storedSceneEmpty = !config.scene?.elements || config.scene.elements.length === 0
  return {
    ...config,
    ownerId: config.ownerId !== 'local-user' ? config.ownerId : owner.id,
    ownerName: config.ownerName || owner.name,
    ownerEmail: config.ownerEmail || owner.email,
    ownerPhotoURL: config.ownerPhotoURL || owner.photo,
    scene: storedSceneEmpty && scene?.elements?.length ? scene : config.scene,
  }
}

/** Loads the sharing configuration each time the dialog opens (cached policies answer at once). */
function useShareConfig(props: ShareModalProps, owner: Owner) {
  const { open, boardId, boardName, initialConfig, scene } = props
  const resourceType: ResourceType = props.resourceType ?? 'board'
  const [shareConfig, setShareConfig] = useState<BoardShareConfig | null>(
    () => initialConfig ?? sharingService.cachedShareConfig(boardId) ?? null,
  )
  const [isLoading, setIsLoading] = useState(!initialConfig && !sharingService.cachedShareConfig(boardId))
  const [saveError, setSaveError] = useState('')

  useEffect(() => {
    if (!open) return
    const known = initialConfig ?? (resourceType === 'board' ? sharingService.cachedShareConfig(boardId) : undefined)
    if (known) {
      setShareConfig((previous) =>
        previous && (previous.accessRevision ?? -1) > (known.accessRevision ?? -1) ? previous : known,
      )
      setIsLoading(false)
      return
    }
    if (resourceType === 'project') {
      setSaveError('Sharing settings are unavailable. Refresh the workspace.')
      setIsLoading(false)
      return
    }
    setIsLoading(true)
    setShareConfig(null)
    setSaveError('')
    let active = true
    sharingService
      .getShareConfig(boardId, {
        boardName,
        ownerId: owner.id,
        ownerName: owner.name,
        ownerEmail: owner.email,
        ownerPhotoURL: owner.photo,
        scene,
      })
      .then((config) => {
        if (active) setShareConfig(config)
      })
      .catch((error) => {
        if (active) setSaveError(error.message)
      })
      .finally(() => {
        if (active) setIsLoading(false)
      })
    return () => {
      active = false
    }
  }, [open, boardId, resourceType, initialConfig])

  const effectiveConfig = useMemo<BoardShareConfig>(
    () => (shareConfig ? withKnownDetails(shareConfig, owner, scene) : defaultConfig(boardId, boardName, owner, scene)),
    [shareConfig, boardId, boardName, owner.id, owner.name, owner.email, owner.photo, scene],
  )
  return { shareConfig, setShareConfig, effectiveConfig, isLoading, saveError, setSaveError }
}

function MenuCheck({ selected }: { selected: boolean }) {
  return selected ? (
    <Check size={16} className="google-share-check-icon" />
  ) : (
    <span className="google-share-empty-check" />
  )
}

function RoleMenu({
  triggerClassName,
  triggerLabel,
  triggerContent,
  align,
  children,
}: {
  triggerClassName: string
  triggerLabel: string
  triggerContent: ReactNode
  align: 'start' | 'end'
  children: ReactNode
}) {
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>
        <button type="button" className={triggerClassName} aria-label={triggerLabel}>
          {triggerContent}
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className="google-share-dropdown-menu" sideOffset={4} align={align}>
          {children}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  )
}

function RoleItems({
  value,
  disabled,
  onSelect,
}: {
  value: ShareRole
  disabled: boolean
  onSelect: (role: ShareRole) => void
}) {
  return ALL_ROLES.map((role) => (
    <DropdownMenu.Item
      key={role}
      disabled={disabled}
      className={`google-share-dropdown-item ${value === role ? 'selected' : ''}`}
      onSelect={() => onSelect(role)}
    >
      <MenuCheck selected={value === role} />
      <span>{roleLabel(role)}</span>
    </DropdownMenu.Item>
  ))
}

function ShareFaq({
  open,
  onOpenChange,
  resourceType,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  resourceType: ResourceType
}) {
  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className="google-share-icon-btn"
          title="Sharing options explained"
          aria-label="Sharing options explained"
        >
          <HelpCircle size={20} />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="google-share-popover-info"
          sideOffset={6}
          align="end"
          onEscapeKeyDown={(event) => event.stopPropagation()}
        >
          <p className="google-share-popover-title">Sharing options</p>
          <div className="google-share-faq-item">
            <strong>Restricted</strong>
            <p>Only people added by email can access this {resourceType}.</p>
          </div>
          <div className="google-share-faq-item">
            <strong>Anyone with the link</strong>
            <p>Anyone with the link can access without logging in.</p>
          </div>
          <div className="google-share-faq-item">
            <strong>Present</strong>
            <p>Opens the presentation start screen with speaker notes. Board changes appear automatically.</p>
          </div>
          <div className="google-share-faq-item">
            <strong>Viewer vs Editor</strong>
            <p>Viewers have read-only access (select with Cmd+A and copy with Cmd+C). Editors can edit directly.</p>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}

function OwnerRow({ owner, config }: { owner: Owner; config: BoardShareConfig }) {
  const [imgError, setImgError] = useState(false)
  return (
    <div className="google-share-user-row">
      <div className="google-share-avatar-col">
        {owner.photo && !imgError ? (
          <img
            src={owner.photo}
            alt={config.ownerName}
            className="google-share-avatar-img"
            referrerPolicy="no-referrer"
            onError={() => setImgError(true)}
          />
        ) : (
          <div className="google-share-avatar-placeholder">
            {config.ownerName.charAt(0).toUpperCase() || <UserIcon size={16} />}
          </div>
        )}
      </div>
      <div className="google-share-user-info">
        <div className="google-share-user-name">
          {config.ownerName} {owner.isCurrent && <span className="google-share-you-tag">(you)</span>}
        </div>
        {config.ownerEmail && <div className="google-share-user-email">{config.ownerEmail}</div>}
      </div>
      <div className="google-share-role-col">
        <span className="google-share-owner-badge">Owner</span>
      </div>
    </div>
  )
}

function CollaboratorAvatar({ email }: { email: string }) {
  return (
    <div className="google-share-avatar-col">
      <div className="google-share-avatar-placeholder google-share-avatar-collaborator">
        {email.charAt(0).toUpperCase()}
      </div>
    </div>
  )
}

function CollaboratorRow({
  collaborator,
  disabled,
  onRoleChange,
  onRemove,
}: {
  collaborator: BoardCollaborator
  disabled: boolean
  onRoleChange: (email: string, role: ShareRole) => void
  onRemove: (email: string) => void
}) {
  return (
    <div className="google-share-user-row">
      <CollaboratorAvatar email={collaborator.email} />
      <div className="google-share-user-info">
        <div className="google-share-user-name">{collaborator.email}</div>
      </div>
      <div className="google-share-role-col">
        <RoleMenu
          triggerClassName="google-share-role-trigger"
          triggerLabel="Change permission"
          align="end"
          triggerContent={
            <>
              <span>{roleLabel(collaborator.role)}</span>
              <ChevronDown size={14} />
            </>
          }
        >
          <RoleItems
            value={collaborator.role}
            disabled={disabled}
            onSelect={(role) => onRoleChange(collaborator.email, role)}
          />
          <DropdownMenu.Separator className="google-share-dropdown-separator" />
          <DropdownMenu.Item
            disabled={disabled}
            className="google-share-dropdown-item google-share-dropdown-danger"
            onSelect={() => onRemove(collaborator.email)}
          >
            <Trash2 size={15} className="google-share-trash-icon" />
            <span>Remove access</span>
          </DropdownMenu.Item>
        </RoleMenu>
      </div>
    </div>
  )
}

function GeneralAccess({
  access,
  role,
  disabled,
  onAccessChange,
  onRoleChange,
}: {
  access: ShareAccessLevel
  role: ShareRole
  disabled: boolean
  onAccessChange: (access: ShareAccessLevel) => void
  onRoleChange: (role: ShareRole) => void
}) {
  const isPublic = access === 'anyone_with_link'
  return (
    <div className="google-share-section">
      <h3 className="google-share-section-title">General access</h3>
      <div className="google-share-general-row">
        <div className={`google-share-access-icon-badge ${isPublic ? 'anyone-link' : 'restricted'}`}>
          {isPublic ? <Globe size={18} /> : <Lock size={18} />}
        </div>
        <div className="google-share-general-info">
          <RoleMenu
            triggerClassName="google-share-general-select-btn"
            triggerLabel="General access setting"
            align="start"
            triggerContent={
              <>
                <span>{isPublic ? 'Anyone with the link' : 'Restricted'}</span>
                <ChevronDown size={14} className="google-share-select-chevron" />
              </>
            }
          >
            <DropdownMenu.Item
              disabled={disabled}
              className={`google-share-dropdown-item ${access === 'restricted' ? 'selected' : ''}`}
              onSelect={() => onAccessChange('restricted')}
            >
              <MenuCheck selected={access === 'restricted'} />
              <span>Restricted</span>
            </DropdownMenu.Item>
            <DropdownMenu.Item
              disabled={disabled}
              className={`google-share-dropdown-item ${isPublic ? 'selected' : ''}`}
              onSelect={() => onAccessChange('anyone_with_link')}
            >
              <MenuCheck selected={isPublic} />
              <span>Anyone with the link</span>
            </DropdownMenu.Item>
          </RoleMenu>
          <p className="google-share-general-desc">{accessDescription(access, role)}</p>
        </div>
        {isPublic && (
          <div className="google-share-general-role-col">
            <RoleMenu
              triggerClassName="google-share-role-trigger"
              triggerLabel="General access role"
              align="end"
              triggerContent={
                <>
                  <span>{roleLabel(role)}</span>
                  <ChevronDown size={14} />
                </>
              }
            >
              <RoleItems value={role} disabled={disabled} onSelect={onRoleChange} />
            </RoleMenu>
          </div>
        )}
      </div>
    </div>
  )
}

function AddPeople({ onAdd }: { onAdd: (email: string) => void }) {
  const [emailInput, setEmailInput] = useState('')
  const [emailError, setEmailError] = useState<string | null>(null)
  const add = () => {
    const trimmed = emailInput.trim().toLowerCase()
    if (!trimmed) return
    if (!isEmailAddress(trimmed)) {
      setEmailError('Please enter a valid email address')
      return
    }
    setEmailError(null)
    onAdd(trimmed)
    setEmailInput('')
  }
  return (
    <div className="google-share-input-section">
      <div className="google-share-input-box">
        <div className="google-share-input-row">
          <input
            id="share-email-input"
            type="email"
            className="google-share-text-input"
            placeholder="Add people by email..."
            value={emailInput}
            onChange={(e) => {
              setEmailInput(e.target.value)
              if (emailError) setEmailError(null)
            }}
            onKeyDown={(e) => {
              // Excalidraw does not classify email inputs as writable targets.
              // Keep typing here from triggering canvas shortcuts.
              if (e.key !== 'Escape') e.stopPropagation()
              if (e.key === 'Enter') {
                e.preventDefault()
                add()
              }
            }}
          />
          {emailInput.trim() && (
            <button type="button" className="google-share-add-btn" onClick={add}>
              <Plus size={15} />
              <span>Add</span>
            </button>
          )}
        </div>
      </div>
      {emailError && <p className="google-share-error-message">{emailError}</p>}
    </div>
  )
}

function SharingSource({
  inheritsProject,
  onUseProjectAccess,
}: {
  inheritsProject: boolean
  onUseProjectAccess: () => void
}) {
  return (
    <div className="board-sharing-source">
      <p>
        {inheritsProject
          ? 'Uses project access. Changing sharing here replaces project access for this board.'
          : 'Board-specific access. Project sharing does not apply to this board.'}
      </p>
      {!inheritsProject && (
        <button type="button" onClick={onUseProjectAccess}>
          Use project access
        </button>
      )}
    </div>
  )
}

function InheritedCollaboratorRow({ collaborator }: { collaborator: BoardCollaborator }) {
  return (
    <div className="google-share-user-row">
      <CollaboratorAvatar email={collaborator.email} />
      <div className="google-share-user-info">
        <div className="google-share-user-name">{collaborator.email}</div>
        <div className="google-share-user-email">Via project</div>
      </div>
      <div className="google-share-role-col">
        <span className="google-share-owner-badge">{roleLabel(collaborator.role)}</span>
      </div>
    </div>
  )
}

function ShareFooter({
  copied,
  disabled,
  onCopy,
  onDone,
}: {
  copied: boolean
  disabled: boolean
  onCopy: () => void
  onDone: () => void
}) {
  return (
    <div className="google-share-footer">
      <button
        type="button"
        className={`google-share-copy-btn ${copied ? 'copied' : ''}`}
        onClick={onCopy}
        disabled={disabled}
      >
        {copied ? <Check size={16} /> : <Link2 size={16} />}
        <span>{copied ? 'Link copied' : 'Copy Link'}</span>
      </button>
      <button type="button" className="google-share-done-btn" onClick={onDone} disabled={disabled}>
        Done
      </button>
    </div>
  )
}

function useCopyLink(link: string, setSaveError: (message: string) => void) {
  const [copied, setCopied] = useState(false)
  const timeout = useRef<number>()
  useEffect(() => () => window.clearTimeout(timeout.current), [])
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link)
      setCopied(true)
      window.clearTimeout(timeout.current)
      timeout.current = window.setTimeout(() => setCopied(false), 2500)
    } catch (err) {
      setSaveError('The link could not be copied. Keep this window active and try again.')
      console.error('Failed to copy link:', err)
    }
  }
  return { copied, copy }
}

export function ShareModal(props: ShareModalProps) {
  const { onSaveConfig, shareUrl, open, onOpenChange, onShareConfigSaved, boardId, boardName, scene } = props
  const resourceType: ResourceType = props.resourceType ?? 'board'
  const owner = useOwner(props)
  const { shareConfig, setShareConfig, effectiveConfig, isLoading, saveError, setSaveError } = useShareConfig(
    props,
    owner,
  )
  const [faqOpen, setFaqOpen] = useState(false)
  const [isSaving, setIsSaving] = useState(false)
  const needsSave = useRef(false)
  const { copied, copy } = useCopyLink(shareUrl ?? `${window.location.origin}/boards/${boardId}`, setSaveError)

  const inheritsProject =
    resourceType === 'board' && Boolean(effectiveConfig.projectId) && effectiveConfig.inheritProjectAccess !== false
  const parentPolicy = inheritsProject ? effectiveConfig.projectPolicy : undefined
  const parentIsPublic = parentPolicy?.generalAccess === 'anyone_with_link'
  const displayAccess = parentIsPublic ? 'anyone_with_link' : effectiveConfig.generalAccess
  const displayRole = parentIsPublic ? parentPolicy.generalRole : effectiveConfig.generalRole
  const currentScene = scene ?? effectiveConfig.scene
  // An explicit board edit replaces inherited grants; never copy project invitees into board invitations.
  const boardOverride: Partial<BoardShareConfig> =
    resourceType === 'board' && effectiveConfig.projectId
      ? { inheritProjectAccess: false, generalAccess: displayAccess, generalRole: displayRole }
      : {}

  /** After a revision conflict, show the latest committed policy. */
  const reloadAfterConflict = async () => {
    try {
      if (resourceType === 'board') {
        setShareConfig(await sharingService.getShareConfig(boardId))
        return
      }
      const latest = await projectService.list(boardId, true)
      const policy =
        latest.ownedPolicies?.projects.find((candidate) => candidate.projectId === boardId) ??
        latest.projects.find((project) => project.id === boardId)?.sharePolicy
      if (policy) setShareConfig({ ...effectiveConfig, ...policy })
    } catch {
      /* Keep the conflict visible if refreshing also fails. */
    }
  }

  const persistShare = async (config: BoardShareConfig) => {
    needsSave.current = true
    setIsSaving(true)
    setSaveError('')
    try {
      const committed = onSaveConfig ? await onSaveConfig(config) : await sharingService.saveShareConfig(config)
      if (committed) setShareConfig(committed)
      needsSave.current = false
    } catch (error) {
      setShareConfig(effectiveConfig)
      if ((error as { code?: string })?.code === 'functions/aborted') {
        needsSave.current = false
        await reloadAfterConflict()
      }
      setSaveError(error instanceof Error ? error.message : 'Sharing could not be saved.')
      throw error
    } finally {
      setIsSaving(false)
    }
  }

  /** Show the change at once, save it, and report a failure (`failure`: console message, if any). */
  const applyChange = async (updated: BoardShareConfig, failure?: string) => {
    setShareConfig(updated)
    try {
      await persistShare(updated)
      onShareConfigSaved?.()
    } catch (error) {
      if (failure) console.error(failure, error)
    }
  }
  const boardEdit = (patch: Partial<BoardShareConfig>): BoardShareConfig => ({
    ...effectiveConfig,
    ...boardOverride,
    ...patch,
    scene: currentScene,
  })

  const handleGeneralAccessChange = (nextAccess: ShareAccessLevel) => {
    if (!inheritsProject && effectiveConfig.generalAccess === nextAccess) return
    void applyChange(boardEdit({ generalAccess: nextAccess }), 'Failed to update general access:')
  }
  const handleGeneralRoleChange = (nextRole: ShareRole) => {
    if (!inheritsProject && effectiveConfig.generalRole === nextRole) return
    void applyChange(boardEdit({ generalRole: nextRole }), 'Failed to update general role:')
  }
  const handleCollaboratorRoleChange = (email: string, role: ShareRole) => {
    const normalized = email.toLowerCase()
    const existing = effectiveConfig.collaborators[normalized]
    if (!existing || existing.role === role) return
    const collaborators = { ...effectiveConfig.collaborators, [normalized]: { ...existing, role } }
    void applyChange(boardEdit({ collaborators }), 'Failed to update collaborator role:')
  }
  /** Adds a collaborator as viewer; the owner and people already invited are ignored. */
  const handleAddEmail = (email: string) => {
    if (email === owner.email.toLowerCase() || effectiveConfig.invitedEmails.includes(email)) return
    const collaborators = {
      ...effectiveConfig.collaborators,
      [email]: { email, role: 'viewer' as const, addedAt: new Date().toISOString() },
    }
    const invitedEmails = Array.from(new Set([...effectiveConfig.invitedEmails, email]))
    void applyChange(boardEdit({ collaborators, invitedEmails }), 'Failed to add collaborator:')
  }
  const handleRemoveCollaborator = (emailToRemove: string) => {
    const normalized = emailToRemove.toLowerCase()
    const collaborators = { ...effectiveConfig.collaborators }
    delete collaborators[normalized]
    const invitedEmails = effectiveConfig.invitedEmails.filter((e) => e.toLowerCase() !== normalized)
    void applyChange(boardEdit({ collaborators, invitedEmails }), 'Failed to remove collaborator:')
  }

  const handleDone = async () => {
    if (!needsSave.current) {
      onOpenChange(false)
      return
    }
    setIsSaving(true)
    try {
      await persistShare({ ...effectiveConfig, scene: currentScene })
      onShareConfigSaved?.()
      onOpenChange(false)
    } catch (err) {
      console.error('Failed to save share config on done:', err)
    } finally {
      setIsSaving(false)
    }
  }

  const controlsDisabled = isSaving || isLoading || !shareConfig

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!isSaving) onOpenChange(next)
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay animate-fade-in" />
        <Dialog.Content
          onEscapeKeyDown={(event) => {
            if (faqOpen) event.preventDefault()
          }}
          className="dialog-content google-share-dialog animate-scale-in"
          aria-describedby="share-description"
        >
          <Dialog.Description id="share-description" className="sr-only">
            Manage access to this {resourceType}.
          </Dialog.Description>
          <div className="google-share-header">
            <Dialog.Title className="google-share-title" title={`Share '${boardName}'`}>
              Share '{boardName}'
            </Dialog.Title>
            <div className="google-share-header-actions">
              <ShareFaq open={faqOpen} onOpenChange={setFaqOpen} resourceType={resourceType} />
            </div>
          </div>

          {saveError && <p role="alert">{saveError}</p>}

          <fieldset disabled={controlsDisabled} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
            {resourceType === 'board' && effectiveConfig.projectId && (
              <SharingSource
                inheritsProject={inheritsProject}
                onUseProjectAccess={() => void applyChange({ ...effectiveConfig, inheritProjectAccess: true })}
              />
            )}
            <AddPeople onAdd={handleAddEmail} />

            <div className="google-share-section">
              <h3 className="google-share-section-title">People with access</h3>
              <div className="google-share-list">
                <OwnerRow owner={owner} config={effectiveConfig} />
                {Object.values(parentPolicy?.collaborators ?? {}).map((collab) => (
                  <InheritedCollaboratorRow key={`project:${collab.email}`} collaborator={collab} />
                ))}
                {Object.values(effectiveConfig.collaborators).map((collab) => (
                  <CollaboratorRow
                    key={collab.email}
                    collaborator={collab}
                    disabled={controlsDisabled}
                    onRoleChange={handleCollaboratorRoleChange}
                    onRemove={handleRemoveCollaborator}
                  />
                ))}
              </div>
            </div>

            <GeneralAccess
              access={displayAccess}
              role={displayRole}
              disabled={controlsDisabled}
              onAccessChange={handleGeneralAccessChange}
              onRoleChange={handleGeneralRoleChange}
            />
          </fieldset>
          <ShareFooter
            copied={copied}
            disabled={controlsDisabled}
            onCopy={() => void copy()}
            onDone={() => void handleDone()}
          />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
