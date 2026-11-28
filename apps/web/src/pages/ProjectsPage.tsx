import { useCallback, useEffect, useState, type DragEvent } from 'react';
import type {
  ProjectDetail,
  ProjectStatus,
  ProjectSummary,
  ProjectsResponse,
} from '@sonoran-hub/contracts';

import { fetchProjects, updateProject } from '../api/client.js';
import type { OnNavigate } from '../components/AppShell.js';
import { useResponsiveBoardView } from '../components/ModalDialog.js';
import { ProjectFormModal } from '../components/ProjectFormModal.js';
import {
  ciStateBadge,
  createResourcePoller,
  formatCount,
  formatRelativeTime,
  freshnessBadge,
  initialProjectsState,
  type ProjectsState,
} from '../projectsViewModel.js';
import {
  ALL_PROJECT_STATUSES,
  compareProjects,
  groupProjectsByStatus,
  projectStatusMeta,
} from '../ticketsViewModel.js';

export function useProjects(includeArchived = false): {
  readonly state: ProjectsState;
  readonly reload: () => void;
} {
  const [state, setState] = useState<ProjectsState>(initialProjectsState);
  const [reloadNonce, setReloadNonce] = useState(0);

  useEffect(() => {
    const poller = createResourcePoller<ProjectsResponse>({
      fetchData: (signal) => fetchProjects({ includeArchived, signal }),
      onState: setState,
    });
    poller.start();
    return () => poller.stop();
  }, [includeArchived, reloadNonce]);

  const reload = useCallback(() => {
    setReloadNonce((n) => n + 1);
  }, []);

  return { state, reload };
}

export interface ProjectsPageProps {
  readonly onNavigate: OnNavigate;
  readonly initialCreateOpen?: boolean;
  readonly onConsumedInitialCreate?: () => void;
}

export function ProjectsPage({
  onNavigate,
  initialCreateOpen = false,
  onConsumedInitialCreate,
}: ProjectsPageProps) {
  const { viewMode, setViewMode } = useResponsiveBoardView();
  const [includeArchived, setIncludeArchived] = useState(false);
  const { state, reload } = useProjects(includeArchived);

  const [projectsList, setProjectsList] = useState<ProjectSummary[]>([]);
  const [draggedProjectId, setDraggedProjectId] = useState<string | null>(null);
  const [dropTargetStatus, setDropTargetStatus] = useState<ProjectStatus | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [modalMode, setModalMode] = useState<'create' | 'edit'>('create');
  const [modalOpen, setModalOpen] = useState(false);
  const [modalDefaultStatus, setModalDefaultStatus] = useState<ProjectStatus>('idea');
  const [editingProject, setEditingProject] = useState<ProjectSummary | undefined>(undefined);

  useEffect(() => {
    if (state.data) {
      setProjectsList(state.data.projects);
    }
  }, [state.data]);

  useEffect(() => {
    if (initialCreateOpen) {
      setModalMode('create');
      setModalDefaultStatus('idea');
      setEditingProject(undefined);
      setModalOpen(true);
      onConsumedInitialCreate?.();
    }
  }, [initialCreateOpen, onConsumedInitialCreate]);

  const openCreateModal = (defaultStatus: ProjectStatus = 'idea') => {
    setModalMode('create');
    setModalDefaultStatus(defaultStatus);
    setEditingProject(undefined);
    setModalOpen(true);
  };

  const openEditModal = (project: ProjectSummary) => {
    setModalMode('edit');
    setEditingProject(project);
    setModalOpen(true);
  };

  const handleMoveProjectStatus = async (projectId: string, nextStatus: ProjectStatus) => {
    const existing = projectsList.find((p) => p.id === projectId);
    if (!existing || existing.status === nextStatus) {
      return;
    }

    const snapshot = projectsList;
    setActionError(null);

    if (nextStatus === 'archived' && !includeArchived) {
      setProjectsList((prev) => prev.filter((p) => p.id !== projectId));
    } else {
      setProjectsList((prev) =>
        prev.map((p) => (p.id === projectId ? { ...p, status: nextStatus } : p)),
      );
    }

    try {
      const response = await updateProject(projectId, { status: nextStatus });
      setProjectsList((prev) => {
        if (response.project.status === 'archived' && !includeArchived) {
          return prev.filter((p) => p.id !== projectId);
        }
        return prev.map((p) => (p.id === projectId ? response.project : p));
      });
    } catch (err) {
      setProjectsList(snapshot);
      setActionError(err instanceof Error ? err.message : 'Unable to move project status.');
    }
  };

  const handleSavedProject = (saved: ProjectDetail) => {
    setProjectsList((prev) => {
      if (saved.status === 'archived' && !includeArchived) {
        return prev.filter((p) => p.id !== saved.id);
      }
      const exists = prev.some((p) => p.id === saved.id);
      if (exists) {
        return prev.map((p) => (p.id === saved.id ? saved : p));
      }
      return [...prev, saved].sort(compareProjects);
    });
    reload();
  };

  const handleDeletedProject = (deletedId: string) => {
    setProjectsList((prev) => prev.filter((p) => p.id !== deletedId));
    reload();
  };

  const handleColumnDragOver = (event: DragEvent<HTMLElement>, status: ProjectStatus) => {
    if (!draggedProjectId) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    if (dropTargetStatus !== status) {
      setDropTargetStatus(status);
    }
  };

  const handleColumnDragLeave = (event: DragEvent<HTMLElement>, status: ProjectStatus) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      if (dropTargetStatus === status) {
        setDropTargetStatus(null);
      }
    }
  };

  const handleColumnDrop = (event: DragEvent<HTMLElement>, status: ProjectStatus) => {
    event.preventDefault();
    const projectId = event.dataTransfer.getData('text/plain') || draggedProjectId;
    setDraggedProjectId(null);
    setDropTargetStatus(null);
    if (projectId) {
      void handleMoveProjectStatus(projectId, status);
    }
  };

  const columns = groupProjectsByStatus(projectsList, includeArchived);
  const sortedListProjects = [...projectsList].sort(compareProjects);

  return (
    <main className="content">
      <section className="page-heading portfolio-heading">
        <div>
          <p className="eyebrow">Portfolio</p>
          <h2>Projects</h2>
          <p>
            Track ideas from initial sketch through active execution and shipped releases, with
            optional GitHub repository telemetry.
          </p>
        </div>
        <div className="portfolio-header-actions">
          <a className="button button-muted" href="/import" onClick={onNavigate}>
            Import Linear
          </a>
          <button
            className="button button-primary"
            onClick={() => openCreateModal('idea')}
            type="button"
          >
            + New Project
          </button>
        </div>
      </section>

      <div aria-label="Portfolio view controls" className="board-toolbar" role="toolbar">
        <div aria-label="Layout mode" className="segmented-control" role="group">
          <button
            aria-pressed={viewMode === 'board'}
            className={viewMode === 'board' ? 'segment-btn active' : 'segment-btn'}
            onClick={() => setViewMode('board')}
            type="button"
          >
            Kanban Board
          </button>
          <button
            aria-pressed={viewMode === 'list'}
            className={viewMode === 'list' ? 'segment-btn active' : 'segment-btn'}
            onClick={() => setViewMode('list')}
            type="button"
          >
            List View
          </button>
        </div>

        <div className="toolbar-right-controls">
          <label className="inline-check-label pill-toggle-label">
            <input
              checked={includeArchived}
              onChange={(e) => setIncludeArchived(e.target.checked)}
              type="checkbox"
            />
            <span>Show archived</span>
          </label>
          <span className="updated">Polls every 15s</span>
        </div>
      </div>

      {actionError ? (
        <div className="form-alert" role="alert">
          <strong>Portfolio update failed</strong>
          <span>{actionError}</span>
        </div>
      ) : null}

      {state.status === 'loading' && projectsList.length === 0 ? (
        <div className="state-panel">Loading projects…</div>
      ) : null}

      {state.status === 'error' && projectsList.length === 0 ? (
        <div className="state-panel state-error" role="alert">
          <strong>Project API unavailable</strong>
          <span>{state.message}</span>
        </div>
      ) : null}

      {state.status === 'success' && state.data && !state.data.sourceHealth.configured ? (
        <div className="state-panel state-panel-compact">
          GitHub App credentials are not configured on the Hub API. Repository CI/PR badges show
          offline status; project &amp; ticket management works normally.
        </div>
      ) : null}

      {state.status === 'success' && state.refreshError ? (
        <p className="refresh-status" role="status">
          Showing the last successful project update. Refresh failed: {state.refreshError}
        </p>
      ) : null}

      {state.status === 'success' || projectsList.length > 0 ? (
        viewMode === 'board' ? (
          <section
            aria-label="Portfolio Kanban board"
            className={
              includeArchived ? 'portfolio-kanban portfolio-kanban-five' : 'portfolio-kanban'
            }
          >
            {columns.map((column) => {
              const isDropTarget = dropTargetStatus === column.status;
              return (
                <section
                  aria-label={`${column.title} column`}
                  className={
                    isDropTarget ? 'kanban-column kanban-column-drop-active' : 'kanban-column'
                  }
                  key={column.status}
                  onDragLeave={(e) => handleColumnDragLeave(e, column.status)}
                  onDragOver={(e) => handleColumnDragOver(e, column.status)}
                  onDrop={(e) => handleColumnDrop(e, column.status)}
                >
                  <header className="kanban-column-header">
                    <div className="kanban-column-title-group">
                      <h3>{column.title}</h3>
                      <span className="column-count-pill">{column.projects.length}</span>
                    </div>
                    {column.status !== 'archived' ? (
                      <button
                        aria-label={`New ${projectStatusMeta(column.status).label} project`}
                        className="icon-add-btn"
                        onClick={() => openCreateModal(column.status)}
                        title={`Add ${projectStatusMeta(column.status).label} project`}
                        type="button"
                      >
                        +
                      </button>
                    ) : null}
                  </header>

                  <div className="kanban-column-cards">
                    {column.projects.length === 0 ? (
                      <div className="kanban-empty-slot">
                        No {column.title.toLowerCase()} projects
                      </div>
                    ) : (
                      column.projects.map((project) => (
                        <PortfolioProjectCard
                          compact
                          draggableCard
                          isDragging={draggedProjectId === project.id}
                          key={project.id}
                          onDragEnd={() => {
                            setDraggedProjectId(null);
                            setDropTargetStatus(null);
                          }}
                          onDragStart={(id) => setDraggedProjectId(id)}
                          onEdit={openEditModal}
                          onMoveStatus={(nextStatus) =>
                            void handleMoveProjectStatus(project.id, nextStatus)
                          }
                          onNavigate={onNavigate}
                          project={project}
                        />
                      ))
                    )}
                  </div>
                </section>
              );
            })}
          </section>
        ) : sortedListProjects.length === 0 ? (
          <div className="state-panel">
            <strong>No projects yet</strong>
            <span>Create an idea or link an active repository to get started.</span>
          </div>
        ) : (
          <section aria-label="Projects list" className="project-grid">
            {sortedListProjects.map((project) => (
              <PortfolioProjectCard
                compact={false}
                draggableCard={false}
                isDragging={false}
                key={project.id}
                onEdit={openEditModal}
                onMoveStatus={(nextStatus) => void handleMoveProjectStatus(project.id, nextStatus)}
                onNavigate={onNavigate}
                project={project}
              />
            ))}
          </section>
        )
      ) : null}

      <ProjectFormModal
        defaultStatus={modalDefaultStatus}
        initialProject={editingProject}
        mode={modalMode}
        onClose={() => setModalOpen(false)}
        onDeleted={handleDeletedProject}
        onSaved={handleSavedProject}
        open={modalOpen}
      />
    </main>
  );
}

interface PortfolioProjectCardProps {
  readonly project: ProjectSummary;
  readonly compact: boolean;
  readonly draggableCard: boolean;
  readonly isDragging: boolean;
  readonly onNavigate: OnNavigate;
  readonly onMoveStatus: (nextStatus: ProjectStatus) => void;
  readonly onEdit: (project: ProjectSummary) => void;
  readonly onDragStart?: (projectId: string) => void;
  readonly onDragEnd?: () => void;
}

function PortfolioProjectCard({
  project,
  compact,
  draggableCard,
  isDragging,
  onNavigate,
  onMoveStatus,
  onEdit,
  onDragStart,
  onDragEnd,
}: PortfolioProjectCardProps) {
  const statusMeta = projectStatusMeta(project.status);
  const hasLinkedRepo = project.repositories.length > 0 && Boolean(project.primaryRepository);
  const primaryRepo = project.primaryRepository;
  const ci = ciStateBadge(primaryRepo?.ciState ?? 'unknown');
  const freshness = freshnessBadge(project.freshness);
  const counts = project.ticketCounts;
  const progressPercent = counts.total > 0 ? Math.round((counts.done / counts.total) * 100) : 0;

  return (
    <article
      className={[
        'project-card',
        compact ? 'project-card-compact' : '',
        isDragging ? 'card-dragging' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      draggable={draggableCard}
      onDragEnd={onDragEnd}
      onDragStart={(event) => {
        event.dataTransfer.setData('text/plain', project.id);
        event.dataTransfer.effectAllowed = 'move';
        onDragStart?.(project.id);
      }}
    >
      <header className="project-card-heading">
        <div className="project-card-title-wrap">
          <div className="project-title-inline">
            <h3>
              <a href={`/projects/${encodeURIComponent(project.id)}`} onClick={onNavigate}>
                {project.name}
              </a>
            </h3>
            {project.keyPrefix ? (
              <span className="key-prefix-pill">{project.keyPrefix}</span>
            ) : null}
          </div>
          <p className="project-repo-slug">
            {hasLinkedRepo && primaryRepo ? (
              <>
                {primaryRepo.owner}/{primaryRepo.name}
                {project.repositories.length > 1 ? ` (+${project.repositories.length - 1})` : ''}
              </>
            ) : (
              <span className="no-repo-calm">Idea / No repo linked</span>
            )}
          </p>
        </div>

        <div className="project-badges">
          <span className={statusMeta.className}>{statusMeta.label}</span>
          {counts.blocked > 0 ? (
            <span className="blocked-pill">{counts.blocked} blocked</span>
          ) : null}
        </div>
      </header>

      {project.description ? (
        <p
          className={
            compact ? 'project-description project-description-clamp' : 'project-description'
          }
        >
          {project.description}
        </p>
      ) : null}

      <div className="project-ticket-summary">
        <div className="project-ticket-row">
          <span>
            <strong>
              {counts.done}/{counts.total}
            </strong>{' '}
            <span className="muted">tickets done</span>
          </span>
          <span className="muted">{counts.inProgress} in progress</span>
        </div>
        {counts.total > 0 ? (
          <div aria-hidden="true" className="ticket-progress-bar">
            <span style={{ width: `${progressPercent}%` }} />
          </div>
        ) : null}
      </div>

      {hasLinkedRepo && primaryRepo ? (
        <div className="project-github-strip">
          <span className={ci.className}>CI: {ci.label}</span>
          <span className="github-pr-pill">
            {formatCount(project.attention.openPullRequests)} PRs
          </span>
          {!compact ? (
            <>
              <span className={freshness.className}>{freshness.label}</span>
              <span className="muted">Updated {formatRelativeTime(project.lastFetchedAt)}</span>
            </>
          ) : null}
        </div>
      ) : null}

      <footer className="project-card-footer project-card-footer-split">
        <div className="project-card-quick-controls">
          <label className="visually-hidden" htmlFor={`move-project-${project.id}`}>
            Move {project.name} status
          </label>
          <select
            aria-label={`Move ${project.name} status`}
            className="compact-status-select"
            id={`move-project-${project.id}`}
            onChange={(e) => onMoveStatus(e.target.value as ProjectStatus)}
            value={project.status}
          >
            {ALL_PROJECT_STATUSES.map((statusOption) => (
              <option key={statusOption} value={statusOption}>
                {projectStatusMeta(statusOption).label}
              </option>
            ))}
          </select>
          <button
            className="button button-muted button-sm"
            onClick={() => onEdit(project)}
            type="button"
          >
            Edit
          </button>
        </div>

        <a
          className="button button-sm"
          href={`/projects/${encodeURIComponent(project.id)}`}
          onClick={onNavigate}
        >
          Cockpit →
        </a>
      </footer>
    </article>
  );
}
