import { WorkspaceLoading } from '../../components/workspace-loading'
import { AccessDenied } from '../../components/access-denied'
import { useEffect, useDeferredValue, useMemo, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router'
import { Plus, RotateCcw, Search as SearchIcon } from 'lucide-react'
import { Button } from '../../components/ui/button'
import { BoardPreview } from './board-preview'
import { CreateBoardModal } from './create-board-modal'
import { DeleteBoardModal } from './delete-board-modal'
import { ShareModal } from '../../components/share-modal'
import { GroupHeader, type SortOrder, WorkspaceFilters } from './workspace-filters'
import { SHARED_WITH_ME_PROJECT_ID, workspaceApi, workspaceChangeVersion, type WorkspaceBoard } from './workspace-api'
import { useAuth } from '../../lib/auth-context'
import { type VisibleProject } from '../sharing/project-service'
import { ProjectMenu, ProjectActionModal, type ProjectAction } from './project-actions'
import { DownloadBoardsModal } from './download-boards-modal'
import { WorkspaceEmptyState } from './workspace-empty-state'

const workspaceQueryKey = ['workspace'] as const
type WorkspaceData = { projects: VisibleProject[]; boards: WorkspaceBoard[]; version?: number }
type Ownership = 'all' | 'owned' | 'shared'
type BoardHandlers = { onDelete: (board: WorkspaceBoard) => void; onShare: (board: WorkspaceBoard) => void }
const RECENT_MS = 7 * 86_400_000
/** Workspace changes arrive in bursts (sign-in, one event per synced project and board). */
const REFRESH_COALESCE_MS = 250

/**
 * One list refresh per burst of local workspace changes, and none when the shown list already
 * includes them (the first listing waits for the initial sync, which raises these events itself).
 */
function useWorkspaceChangeRefresh(queryClient: QueryClient) {
  useEffect(() => {
    let timer: number | undefined
    const check = () => {
      const queries = queryClient.getQueryCache().findAll({ queryKey: workspaceQueryKey, type: 'active' })
      // A listing in flight may have read the store before the change: decide once it is done.
      if (queries.some((query) => query.state.fetchStatus === 'fetching')) {
        timer = window.setTimeout(check, REFRESH_COALESCE_MS)
        return
      }
      const version = workspaceChangeVersion()
      if (queries.some((query) => (query.state.data as WorkspaceData | undefined)?.version !== version))
        void queryClient.invalidateQueries({ queryKey: workspaceQueryKey })
    }
    const refresh = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(check, REFRESH_COALESCE_MS)
    }
    window.addEventListener('workspace-changed', refresh)
    return () => {
      window.removeEventListener('workspace-changed', refresh)
      window.clearTimeout(timer)
    }
  }, [queryClient])
}

/** Optimistically patch a project in every cached list, then (optionally) refetch. */
function patchProject(queryClient: QueryClient, patch?: Partial<VisibleProject>, refresh = true) {
  if (patch?.id)
    queryClient.setQueriesData<WorkspaceData>({ queryKey: workspaceQueryKey }, (previous) =>
      previous
        ? {
            projects: previous.projects.map((project) =>
              project.id === patch.id ? { ...project, ...patch } : project,
            ),
            boards: previous.boards.map((board) =>
              board.projectId === patch.id ? { ...board, project: { ...board.project, ...patch } } : board,
            ),
          }
        : previous,
    )
  if (refresh) void queryClient.invalidateQueries({ queryKey: workspaceQueryKey })
}

function useHeaderNavSlot() {
  const [navSlot, setNavSlot] = useState<HTMLElement | null>(() =>
    typeof document === 'undefined' ? null : document.getElementById('header-nav-slot'),
  )
  useEffect(() => {
    if (!navSlot) setNavSlot(document.getElementById('header-nav-slot'))
  }, [navSlot])
  return navSlot
}

function toggled<T>(current: Set<T>, value: T) {
  const next = new Set(current)
  if (next.has(value)) next.delete(value)
  else next.add(value)
  return next
}

function filterBoards<T extends { name: string; projectId: string; updatedAt: string }>(
  boards: T[],
  search: string,
  projectIds: Set<string>,
  order: SortOrder,
) {
  const normalized = search.trim().toLocaleLowerCase()
  const filtered = boards.filter(
    (board) =>
      (!normalized || board.name.toLocaleLowerCase().includes(normalized)) &&
      (projectIds.size === 0 || projectIds.has(board.projectId)),
  )
  return filtered.toSorted((left, right) => {
    if (order === 'latest') return right.updatedAt.localeCompare(left.updatedAt)
    if (order === 'oldest') return left.updatedAt.localeCompare(right.updatedAt)
    if (order === 'name-asc') return left.name.localeCompare(right.name)
    return right.name.localeCompare(left.name)
  })
}

function editedLabel(value: string) {
  return Date.now() - new Date(value).getTime() < 86_400_000 ? 'just now' : 'yesterday'
}

function projectBadge(project: VisibleProject, uid: string | undefined) {
  if (project.id === SHARED_WITH_ME_PROJECT_ID) return undefined
  if (project.ownerId !== uid) return project.role === 'editor' ? 'Shared · Editor' : 'Shared'
  return project.isShared ? 'Shared by you' : undefined
}

function newestEdit(boards: WorkspaceBoard[]) {
  if (!boards.length) return undefined
  return editedLabel(boards.reduce((latest, board) => (board.updatedAt > latest ? board.updatedAt : latest), ''))
}

interface Filters {
  archived: boolean
  ownership: Ownership
  search: string
  projectIds: Set<string>
  sortOrder: SortOrder
}

const hasActiveFilters = (filters: Filters) =>
  Boolean(filters.search) || filters.projectIds.size > 0 || filters.archived || filters.ownership !== 'all'

function useVisibleGroups(data: WorkspaceData | undefined, filters: Filters, queryProjectId: string | undefined) {
  const { user } = useAuth()
  const deferredSearch = useDeferredValue(filters.search)
  const { projectIds, sortOrder, archived, ownership, search } = filters
  const boards = useMemo(
    () => filterBoards(data?.boards ?? [], deferredSearch, projectIds, sortOrder),
    [data?.boards, deferredSearch, projectIds, sortOrder],
  )
  const recentBoards = useMemo(
    () =>
      boards.filter((board) => Date.now() - new Date(board.updatedAt).getTime() < RECENT_MS && !board.project.archived),
    [boards],
  )
  const byProject = useMemo(() => {
    const ownershipMatches = (project: VisibleProject) =>
      ownership === 'all' || (ownership === 'owned') === (project.ownerId === user?.uid)
    return (data?.projects ?? [])
      .filter(
        (project) =>
          (projectIds.size === 0 || projectIds.has(project.id)) &&
          (queryProjectId === project.id || archived || !project.archived) &&
          ownershipMatches(project),
      )
      .map((project) => ({ project, boards: boards.filter((board) => board.projectId === project.id) }))
      .filter((group) => !search.trim() || group.boards.length > 0)
  }, [data?.projects, boards, projectIds, queryProjectId, archived, ownership, user?.uid, search])
  const showRecent = projectIds.size === 0 && !archived && ownership === 'all' && recentBoards.length > 0
  return { recentBoards: showRecent ? recentBoards : [], byProject }
}

function BoardGrid({ boards, onDelete, onShare }: { boards: WorkspaceBoard[] } & BoardHandlers) {
  return boards.length > 0 ? (
    <div className="board-grid">
      {boards.map((board, index) => (
        <BoardPreview key={board.id} board={board} index={index} onDelete={onDelete} onShare={onShare} />
      ))}
    </div>
  ) : (
    <div className="empty-boards">No boards match these filters.</div>
  )
}

function CollapsibleGroup({
  id,
  collapsed,
  onToggle,
  header,
  boards,
  handlers,
}: {
  id: string
  collapsed: Set<string>
  onToggle: (id: string) => void
  header: Omit<Parameters<typeof GroupHeader>[0], 'isOpen' | 'onToggle'>
  boards: WorkspaceBoard[]
  handlers: BoardHandlers
}) {
  const isOpen = !collapsed.has(id)
  return (
    <section className="board-group">
      <GroupHeader {...header} isOpen={isOpen} onToggle={() => onToggle(id)} />
      {isOpen && <BoardGrid boards={boards} {...handlers} />}
    </section>
  )
}

function FilteredEmpty({ search, onClear }: { search: string; onClear: () => void }) {
  return (
    <div className="empty-boards empty-boards--filtered">
      <SearchIcon size={24} className="empty-filtered-icon" />
      <p className="empty-filtered-title">No matching projects or boards</p>
      <p className="empty-filtered-desc">
        {search
          ? `No boards match "${search}". Try another search term or clear filters.`
          : 'No projects or boards match the selected filters.'}
      </p>
      <Button variant="outline" onClick={onClear}>
        <RotateCcw size={14} />
        Clear filters
      </Button>
    </div>
  )
}

function ProjectBreadcrumb({ navSlot, name }: { navSlot: HTMLElement | null; name: string }) {
  if (!navSlot) return null
  return createPortal(
    <nav className="header-breadcrumb" aria-label="Breadcrumb">
      <Link to="/" className="breadcrumb-item breadcrumb-link" title="Workspace">
        Workspace
      </Link>
      <span className="breadcrumb-separator" aria-hidden="true">
        /
      </span>
      <span className="breadcrumb-item breadcrumb-current" title={name}>
        {name}
      </span>
    </nav>,
    navSlot,
  )
}

export function WorkspaceIntro({
  project,
  canCreate,
  onCreate,
}: {
  project: VisibleProject | undefined
  canCreate: boolean
  /** Absent while the workspace loads: a look-alike placeholder holds the button's place. */
  onCreate?: () => void
}) {
  return (
    <section className="workspace-intro">
      <p>{project ? 'PROJECT' : 'WORKSPACE'}</p>
      <div className="intro-title">
        <div>
          <h1>{project ? project.name : 'Your ideas, in one place.'}</h1>
          {!project && (
            <span>Create and organize boards by project. Every change is saved to your workspace automatically.</span>
          )}
        </div>
        {onCreate ? (
          <Button onClick={onCreate} disabled={!canCreate}>
            <Plus size={16} />
            New board
          </Button>
        ) : (
          <span className="ui-button ui-button--default" style={{ opacity: 0.6 }} aria-hidden="true">
            <Plus size={16} />
            New board
          </span>
        )}
      </div>
    </section>
  )
}

type ProjectActionState = { project: VisibleProject; action: Exclude<ProjectAction, 'archive'> } | null

function ProjectActionDialog({
  state,
  onClose,
  onComplete,
}: {
  state: ProjectActionState
  onClose: () => void
  onComplete: (patch?: Partial<VisibleProject>, refresh?: boolean) => void
}) {
  if (!state) return null
  if (state.action === 'download')
    return <DownloadBoardsModal projectId={state.project.id} name={state.project.name} onClose={onClose} />
  return <ProjectActionModal project={state.project} action={state.action} onClose={onClose} onComplete={onComplete} />
}

function BoardShareDialog({ board, onClose }: { board: WorkspaceBoard | null; onClose: () => void }) {
  if (!board) return null
  return (
    <ShareModal
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      boardId={board.id}
      boardName={board.name}
      ownerId={board.project.ownerId}
      scene={board.scene}
    />
  )
}

function ProjectGroups({
  recentBoards,
  byProject,
  collapsed,
  onToggle,
  handlers,
  uid,
  onProjectAction,
  empty,
}: {
  recentBoards: WorkspaceBoard[]
  byProject: { project: VisibleProject; boards: WorkspaceBoard[] }[]
  collapsed: Set<string>
  onToggle: (id: string) => void
  handlers: BoardHandlers
  uid: string | undefined
  onProjectAction: (project: VisibleProject, action: ProjectAction) => void
  empty: ReactNode
}) {
  const projectMenu = (project: VisibleProject) =>
    project.id === SHARED_WITH_ME_PROJECT_ID ? undefined : (
      <ProjectMenu
        project={project}
        canManage={project.ownerId === uid || project.role === 'editor'}
        onAction={(action) => onProjectAction(project, action)}
      />
    )
  return (
    <>
      {recentBoards.length > 0 && (
        <CollapsibleGroup
          id="recent"
          collapsed={collapsed}
          onToggle={onToggle}
          header={{ name: 'Last 7 days', count: recentBoards.length }}
          boards={recentBoards}
          handlers={handlers}
        />
      )}
      {byProject.map(({ project, boards }) => (
        <CollapsibleGroup
          key={project.id}
          id={project.id}
          collapsed={collapsed}
          onToggle={onToggle}
          header={{
            name: project.name,
            count: boards.length,
            newest: newestEdit(boards),
            badge: projectBadge(project, uid),
            actions: projectMenu(project),
          }}
          boards={boards}
          handlers={handlers}
        />
      ))}
      {byProject.length === 0 && empty}
    </>
  )
}

/** What to show instead of the list while it loads, failed, or the project is not accessible. */
function workspaceStatus(
  workspace: { isPending: boolean; isError: boolean },
  isProjectPage: boolean,
  hasProject: boolean,
): ReactNode {
  // The workspace heading is static: show it at once, with the list loading below it.
  if (workspace.isPending && !isProjectPage)
    return (
      <main className="workspace-shell">
        <WorkspaceIntro project={undefined} canCreate={false} />
        <WorkspaceLoading inline />
      </main>
    )
  if (workspace.isPending) return <WorkspaceLoading />
  if (workspace.isError)
    return (
      <main className="workspace-shell">
        <div className="workspace-loading">Could not load the local workspace.</div>
      </main>
    )
  if (isProjectPage && !hasProject) return <AccessDenied resourceType="project" />
  return null
}

export function WorkspaceHome() {
  const queryClient = useQueryClient()
  const { user } = useAuth()
  const navigate = useNavigate()
  const searchParams = useSearch({ strict: false }) as { projectId?: string }
  const params = useParams({ strict: false }) as { projectId?: string }
  const queryProjectId = params.projectId || searchParams.projectId
  const isProjectPage = Boolean(queryProjectId)
  const navSlot = useHeaderNavSlot()

  const [projectAction, setProjectAction] = useState<ProjectActionState>(null)
  const [archiveFilter, setArchiveFilter] = useState(false)
  const [ownershipFilter, setOwnershipFilter] = useState<Ownership>('all')
  const [actionError, setActionError] = useState('')
  const [search, setSearch] = useState('')
  const [projectIds, setProjectIds] = useState<Set<string>>(() =>
    queryProjectId ? new Set([queryProjectId]) : new Set(),
  )
  const [sortOrder, setSortOrder] = useState<SortOrder>('latest')
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false)
  const [initialBoardName, setInitialBoardName] = useState<string | undefined>(undefined)
  const [boardToDelete, setBoardToDelete] = useState<WorkspaceBoard | null>(null)
  const [boardToShare, setBoardToShare] = useState<WorkspaceBoard | null>(null)
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set())

  useEffect(() => {
    setProjectIds(queryProjectId ? new Set([queryProjectId]) : new Set())
  }, [queryProjectId])
  useWorkspaceChangeRefresh(queryClient)
  // The page's listings follow the archive preferences with a listener; stop it when the page closes.
  useEffect(() => () => workspaceApi.releaseArchivePreferences(), [])

  const workspace = useQuery({
    queryKey: [...workspaceQueryKey, user?.uid ?? 'guest', queryProjectId ?? 'all'],
    queryFn: () => workspaceApi.listWorkspace(queryProjectId, { followPreferences: true }),
    staleTime: 5_000,
    refetchOnMount: 'always',
    refetchInterval: 10_000,
  })
  const filters: Filters = {
    archived: archiveFilter,
    ownership: ownershipFilter,
    search,
    projectIds,
    sortOrder,
  }
  const { recentBoards, byProject } = useVisibleGroups(workspace.data, filters, queryProjectId)
  const currentProject = useMemo(
    () => workspace.data?.projects.find((p) => p.id === queryProjectId),
    [workspace.data?.projects, queryProjectId],
  )

  const openCreateModal = (suggestedName?: string) => {
    setInitialBoardName(suggestedName)
    setIsCreateModalOpen(true)
  }
  const toggleGroup = (groupId: string) => setCollapsedGroups((previous) => toggled(previous, groupId))
  const clearFilters = (alsoSearch: boolean) => {
    if (alsoSearch) setSearch('')
    setProjectIds(new Set())
    setArchiveFilter(false)
    setOwnershipFilter('all')
    if (isProjectPage) navigate({ to: '/' })
  }
  const complete = (patch?: Partial<VisibleProject>, refresh = true) => patchProject(queryClient, patch, refresh)

  const handleProjectAction = async (project: VisibleProject, action: ProjectAction) => {
    setActionError('')
    if (action !== 'archive') {
      setProjectAction({ project, action })
      return
    }
    try {
      complete({ id: project.id, archived: !project.archived }, false)
      await workspaceApi.archiveProject(project.id, !project.archived)
      complete({ id: project.id, archived: !project.archived })
    } catch (error) {
      complete({ id: project.id, archived: project.archived })
      setActionError(error instanceof Error ? error.message : 'Archive failed.')
    }
  }
  const handleCreateBoard = async ({
    boardName,
    projectId,
    newProjectName,
  }: {
    boardName: string
    projectId?: string
    newProjectName?: string
  }) => {
    // A project created here is new, owned and not shared; a chosen one is in the loaded list, so
    // creating does not wait for the workspace to be listed again.
    const project: VisibleProject | undefined =
      newProjectName || !projectId
        ? await workspaceApi.createProject(newProjectName || 'General')
        : workspace.data?.projects.find((candidate) => candidate.id === projectId)
    const newBoard = await workspaceApi.createBoard(project?.id ?? projectId!, boardName, project)
    // Mark the list stale without refetching it now: the editor opens at once (a refetch here would
    // queue a callable ahead of the new board's first open), and the home page refetches on mount.
    void queryClient.invalidateQueries({ queryKey: workspaceQueryKey, refetchType: 'none' })
    navigate({ to: '/boards/$boardId', params: { boardId: newBoard.id } })
  }
  const handleConfirmDelete = async () => {
    if (!boardToDelete) return
    await workspaceApi.deleteBoard(boardToDelete.id)
    await queryClient.invalidateQueries({ queryKey: workspaceQueryKey })
    setBoardToDelete(null)
  }

  const status = workspaceStatus(workspace, isProjectPage, Boolean(currentProject))
  if (status || !workspace.data) return status

  const handlers: BoardHandlers = { onDelete: setBoardToDelete, onShare: setBoardToShare }
  const projects = workspace.data.projects
  const toggleProjectFilter = (id: string) => {
    if (isProjectPage && id === queryProjectId && projectIds.has(id) && projectIds.size === 1) {
      navigate({ to: '/' })
      return
    }
    setProjectIds((current) => toggled(current, id))
  }
  const emptyList = hasActiveFilters(filters) ? (
    <FilteredEmpty search={search} onClear={() => clearFilters(true)} />
  ) : (
    <WorkspaceEmptyState
      isProjectPage={isProjectPage || undefined}
      projectName={isProjectPage ? currentProject?.name : undefined}
      onCreateBoard={openCreateModal}
    />
  )
  const noProjects = !isProjectPage && (projects?.length ?? 0) === 0
  const groups = noProjects ? (
    <WorkspaceEmptyState onCreateBoard={openCreateModal} />
  ) : (
    <>
      <WorkspaceFilters
        projects={projects}
        archived={archiveFilter}
        onArchivedChange={(value) => {
          setArchiveFilter(value)
          setProjectIds(new Set())
        }}
        ownership={ownershipFilter}
        onOwnershipChange={setOwnershipFilter}
        query={search}
        onQueryChange={setSearch}
        selectedProjectIds={projectIds}
        onToggleProject={toggleProjectFilter}
        onClearFilters={() => clearFilters(false)}
        sortOrder={sortOrder}
        onSort={setSortOrder}
      />
      <ProjectGroups
        recentBoards={recentBoards}
        byProject={byProject}
        collapsed={collapsedGroups}
        onToggle={toggleGroup}
        handlers={handlers}
        uid={user?.uid}
        onProjectAction={(project, action) => void handleProjectAction(project, action)}
        empty={emptyList}
      />
    </>
  )

  return (
    <main className="workspace-shell">
      {isProjectPage && <ProjectBreadcrumb navSlot={navSlot} name={currentProject?.name ?? 'Project'} />}
      <WorkspaceIntro
        project={isProjectPage ? currentProject : undefined}
        canCreate={!isProjectPage || Boolean(user && currentProject && currentProject.role !== 'viewer')}
        onCreate={() => openCreateModal()}
      />
      {actionError && <p role="alert">{actionError}</p>}
      {groups}
      <CreateBoardModal
        open={isCreateModalOpen}
        onOpenChange={setIsCreateModalOpen}
        projects={projects.filter((project) => project.role !== 'viewer')}
        defaultProjectId={queryProjectId}
        initialBoardName={initialBoardName}
        onCreateBoard={handleCreateBoard}
      />
      <ProjectActionDialog state={projectAction} onClose={() => setProjectAction(null)} onComplete={complete} />
      <DeleteBoardModal
        open={!!boardToDelete}
        onOpenChange={(open) => {
          if (!open) setBoardToDelete(null)
        }}
        boardName={boardToDelete?.name ?? ''}
        onConfirm={handleConfirmDelete}
      />
      <BoardShareDialog board={boardToShare} onClose={() => setBoardToShare(null)} />
    </main>
  )
}
