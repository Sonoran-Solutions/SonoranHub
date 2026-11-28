import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ProjectDetail, ProjectDetailResponse, RunsResponse } from '@sonoran-hub/contracts';

import { ApiError, fetchProjectDetail, fetchProjectRuns } from '../api/client.js';
import type { OnNavigate } from '../components/AppShell.js';
import { ProjectFormModal } from '../components/ProjectFormModal.js';
import { RunsGroupedSections, useLiveNow } from '../components/RunsList.js';
import { TicketBoard } from '../components/TicketBoard.js';
import {
  ciStateBadge,
  createResourcePoller,
  formatBranch,
  formatCount,
  formatRelativeTime,
  formatVisibility,
  freshnessBadge,
  initialProjectDetailState,
  isSafeGitHubUrl,
  type ProjectDetailState,
} from '../projectsViewModel.js';
import {
  DEFAULT_RUNS_POLL_INTERVAL_MS,
  initialRunsState,
  type RunsState,
} from '../runsViewModel.js';
import { projectStatusMeta } from '../ticketsViewModel.js';

type CockpitTabId = 'tickets' | 'overview' | 'github' | 'runs';

export function ProjectDetailPage({
  projectId,
  username,
  onNavigate,
  onNavigateToProjects,
}: {
  readonly projectId: string;
  readonly username?: string;
  readonly onNavigate: OnNavigate;
  readonly onNavigateToProjects?: () => void;
}) {
  const { state, reload } = useProjectDetail(projectId);
  const [activeTab, setActiveTab] = useState<CockpitTabId>('tickets');
  const [projectOverride, setProjectOverride] = useState<ProjectDetail | null>(null);
  const [editModalOpen, setEditModalOpen] = useState(false);

  useEffect(() => {
    setProjectOverride(null);
    setActiveTab('tickets');
  }, [projectId]);

  useEffect(() => {
    if (state.data) {
      setProjectOverride(state.data.project);
    }
  }, [state.data]);

  if (state.status === 'loading' && !projectOverride) {
    return (
      <main className="content">
        <div className="state-panel">Loading project cockpit…</div>
      </main>
    );
  }

  const project = projectOverride ?? state.data?.project;
  const sourceHealth = state.data?.sourceHealth;

  if ((state.status === 'error' && !project) || !project) {
    return (
      <main className="content">
        <nav aria-label="Breadcrumb" className="breadcrumb">
          <a href="/projects" onClick={onNavigate}>
            ← Back to Projects
          </a>
        </nav>
        <div className="state-panel state-error" role="alert">
          <strong>Project cockpit unavailable</strong>
          <span>{state.message ?? 'Project could not be loaded.'}</span>
        </div>
      </main>
    );
  }

  const hasLinkedRepo = project.repositories.length > 0 && Boolean(project.primaryRepository);
  const primaryRepo = project.primaryRepository;
  const statusMeta = projectStatusMeta(project.status);
  const freshness = freshnessBadge(project.freshness);
  const ci = ciStateBadge(primaryRepo?.ciState ?? 'unknown');
  const counts = project.ticketCounts;

  const tabs: Array<{ id: CockpitTabId; label: string }> = [
    {
      id: 'tickets',
      label: counts.total > 0 ? `Tickets (${counts.total})` : 'Tickets',
    },
    { id: 'overview', label: 'Overview' },
    { id: 'github', label: 'GitHub' },
    { id: 'runs', label: 'Runs' },
  ];

  return (
    <main className="content cockpit">
      <nav aria-label="Breadcrumb" className="breadcrumb">
        <a href="/projects" onClick={onNavigate}>
          Projects
        </a>
        <span className="breadcrumb-separator">/</span>
        <span>{project.name}</span>
      </nav>

      <header className="cockpit-header cockpit-header-split">
        <div>
          <div className="cockpit-title-row">
            <h2>{project.name}</h2>
            {project.keyPrefix ? (
              <span className="key-prefix-pill">{project.keyPrefix}</span>
            ) : null}
            <span className={statusMeta.className}>{statusMeta.label}</span>
            {counts.blocked > 0 ? (
              <span className="blocked-pill">{counts.blocked} blocked</span>
            ) : null}
            {hasLinkedRepo ? (
              <>
                <span className={freshness.className}>{freshness.label}</span>
                <span className={ci.className}>CI: {ci.label}</span>
              </>
            ) : (
              <span className="no-repo-pill">Idea / No repo linked</span>
            )}
          </div>

          {project.description ? (
            <p className="cockpit-description">{project.description}</p>
          ) : null}

          <p className="cockpit-meta">
            <span>
              Tickets:{' '}
              <strong>
                {counts.done}/{counts.total} done
              </strong>{' '}
              ({counts.inProgress} in progress)
            </span>
            {hasLinkedRepo && primaryRepo ? (
              <>
                {' · '}
                Primary repository:{' '}
                {primaryRepo.snapshot?.url && isSafeGitHubUrl(primaryRepo.snapshot.url) ? (
                  <a
                    className="external-link"
                    href={primaryRepo.snapshot.url}
                    rel="noreferrer noopener"
                    target="_blank"
                  >
                    {primaryRepo.owner}/{primaryRepo.name} ↗
                  </a>
                ) : (
                  <span>
                    {primaryRepo.owner}/{primaryRepo.name}
                  </span>
                )}
                {' · '}
                Branch: <strong>{formatBranch(primaryRepo.snapshot?.defaultBranch)}</strong>
                {' · '}
                Updated: <strong>{formatRelativeTime(project.lastFetchedAt)}</strong>
              </>
            ) : null}
          </p>
        </div>

        <div className="cockpit-header-actions">
          <button
            className="button button-muted"
            onClick={() => setEditModalOpen(true)}
            type="button"
          >
            Edit Project
          </button>
        </div>
      </header>

      {hasLinkedRepo &&
      ((project.attention.failingCi ?? 0) > 0 || (project.attention.attentionIssues ?? 0) > 0) ? (
        <div className="attention-banner" role="alert">
          <strong>Attention required:</strong>{' '}
          {(project.attention.failingCi ?? 0) > 0
            ? `${project.attention.failingCi} failing CI checks. `
            : ''}
          {(project.attention.attentionIssues ?? 0) > 0
            ? `${formatCount(project.attention.attentionIssues, project.attention.attentionIssuesHasMore)} issues flagged for attention.`
            : ''}
        </div>
      ) : null}

      {hasLinkedRepo && sourceHealth && !sourceHealth.configured ? (
        <div className="state-panel state-panel-compact">
          GitHub App credentials are not configured. Showing offline repository metadata.
        </div>
      ) : null}

      <div aria-label="Project sections" className="cockpit-tabs" role="tablist">
        {tabs.map((tab) => (
          <button
            aria-selected={activeTab === tab.id}
            className={activeTab === tab.id ? 'cockpit-tab active' : 'cockpit-tab'}
            id={`cockpit-tab-${tab.id}`}
            key={tab.id}
            onClick={() => setActiveTab(tab.id)}
            role="tab"
            type="button"
          >
            {tab.label}
          </button>
        ))}
      </div>

      <div aria-labelledby={`cockpit-tab-${activeTab}`} className="cockpit-body" role="tabpanel">
        {activeTab === 'tickets' ? (
          <TicketBoard
            currentAuthorLabel={username}
            onTicketsMutated={reload}
            projectId={project.id}
          />
        ) : activeTab === 'overview' ? (
          <OverviewTab onEditProject={() => setEditModalOpen(true)} project={project} />
        ) : activeTab === 'github' ? (
          <GitHubTab onEditProject={() => setEditModalOpen(true)} project={project} />
        ) : (
          <RunsTab onNavigate={onNavigate} projectId={project.id} />
        )}
      </div>

      <ProjectFormModal
        initialProject={project}
        mode="edit"
        onClose={() => setEditModalOpen(false)}
        onDeleted={() => {
          if (onNavigateToProjects) {
            onNavigateToProjects();
          } else {
            window.location.assign('/projects');
          }
        }}
        onSaved={(updated) => {
          setProjectOverride(updated);
          reload();
        }}
        open={editModalOpen}
      />
    </main>
  );
}

function OverviewTab({
  project,
  onEditProject,
}: {
  readonly project: ProjectDetail;
  readonly onEditProject: () => void;
}) {
  const hasLinkedRepo = project.repositories.length > 0 && Boolean(project.primaryRepository);
  const primaryRepo = project.primaryRepository;
  const ci = ciStateBadge(primaryRepo?.ciState ?? 'unknown');
  const counts = project.ticketCounts;

  return (
    <div className="overview-tab">
      <section className="stats-grid">
        <div className="stat-card">
          <small className="muted">Tickets Done</small>
          <strong className="stat-value">
            {counts.done}/{counts.total}
          </strong>
        </div>
        <div className="stat-card">
          <small className="muted">In Progress</small>
          <strong className="stat-value">{counts.inProgress}</strong>
        </div>
        <div className="stat-card">
          <small className="muted">Blocked</small>
          <strong className={`stat-value ${counts.blocked > 0 ? 'text-danger' : ''}`}>
            {counts.blocked}
          </strong>
        </div>
        <div className="stat-card">
          <small className="muted">CI Status</small>
          {hasLinkedRepo ? (
            <span className={ci.className}>{ci.label}</span>
          ) : (
            <span className="no-repo-pill">No repo</span>
          )}
        </div>
        <div className="stat-card">
          <small className="muted">Open PRs</small>
          <strong className="stat-value">
            {hasLinkedRepo ? formatCount(project.attention.openPullRequests) : '—'}
          </strong>
        </div>
        <div className="stat-card">
          <small className="muted">Attention Issues</small>
          <strong
            className={`stat-value ${(project.attention.attentionIssues ?? 0) > 0 ? 'text-warning' : ''}`}
          >
            {hasLinkedRepo
              ? formatCount(
                  project.attention.attentionIssues,
                  project.attention.attentionIssuesHasMore,
                )
              : '—'}
          </strong>
        </div>
      </section>

      <section className="cockpit-section">
        <div className="section-heading">
          <h3>Repositories</h3>
          <button className="button button-muted button-sm" onClick={onEditProject} type="button">
            {project.repositories.length === 0 ? '+ Link repository' : 'Manage repositories'}
          </button>
        </div>

        {project.repositories.length === 0 ? (
          <div className="state-panel">
            <strong>Idea / No repo linked</strong>
            <span>
              This project currently tracks planning and tickets without a GitHub repository. Attach
              1–10 repositories whenever code is ready.
            </span>
          </div>
        ) : (
          <div className="repo-grid">
            {project.repositories.map((repo) => (
              <div className="repo-card" key={`${repo.owner}/${repo.name}`}>
                <div className="repo-card-header">
                  <strong>
                    {repo.owner}/{repo.name}{' '}
                    {repo.primary ? <span className="primary-pill">Primary</span> : null}
                  </strong>
                  {repo.snapshot?.url && isSafeGitHubUrl(repo.snapshot.url) ? (
                    <a
                      className="text-link"
                      href={repo.snapshot.url}
                      rel="noreferrer noopener"
                      target="_blank"
                    >
                      View on GitHub ↗
                    </a>
                  ) : null}
                </div>
                {repo.snapshot?.description ? (
                  <p className="repo-description">{repo.snapshot.description}</p>
                ) : null}
                <div className="repo-meta">
                  {repo.snapshot?.primaryLanguage ? (
                    <span>Language: {repo.snapshot.primaryLanguage}</span>
                  ) : null}
                  <span>Visibility: {formatVisibility(repo.snapshot?.isPrivate)}</span>
                  <span>Branch: {formatBranch(repo.snapshot?.defaultBranch)}</span>
                  <span>Pushed: {formatRelativeTime(repo.snapshot?.pushedAt)}</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {hasLinkedRepo ? (
        <>
          <section className="cockpit-section">
            <div className="section-heading">
              <h3>Open Pull Requests</h3>
              {primaryRepo?.snapshot?.url && isSafeGitHubUrl(primaryRepo.snapshot.url) ? (
                <a
                  className="text-link"
                  href={`${primaryRepo.snapshot.url}/pulls`}
                  rel="noreferrer noopener"
                  target="_blank"
                >
                  View all on GitHub ↗
                </a>
              ) : null}
            </div>
            {project.openPullRequests.length === 0 ? (
              <div className="state-panel">No open pull requests.</div>
            ) : (
              <div className="pr-list">
                {project.openPullRequests.slice(0, 5).map((pr) => {
                  const prCi = ciStateBadge(pr.ciState);
                  return (
                    <div className="pr-row" key={pr.number}>
                      <div>
                        {isSafeGitHubUrl(pr.url) ? (
                          <a
                            className="pr-title"
                            href={pr.url}
                            rel="noreferrer noopener"
                            target="_blank"
                          >
                            #{pr.number} {pr.title} ↗
                          </a>
                        ) : (
                          <span className="pr-title">
                            #{pr.number} {pr.title}
                          </span>
                        )}
                        <small className="muted">
                          {pr.author ? `by ${pr.author} · ` : ''}Updated{' '}
                          {formatRelativeTime(pr.updatedAt)}
                          {pr.draft ? ' · Draft' : ''}
                        </small>
                      </div>
                      <span className={prCi.className}>{prCi.label}</span>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section className="cockpit-section">
            <div className="section-heading">
              <h3>Attention Issues</h3>
              {primaryRepo?.snapshot?.url && isSafeGitHubUrl(primaryRepo.snapshot.url) ? (
                <a
                  className="text-link"
                  href={`${primaryRepo.snapshot.url}/issues`}
                  rel="noreferrer noopener"
                  target="_blank"
                >
                  View all on GitHub ↗
                </a>
              ) : null}
            </div>
            {project.attentionIssues.length === 0 ? (
              <div className="state-panel">No issues currently requiring attention.</div>
            ) : (
              <div className="issue-list">
                {project.attentionIssues.slice(0, 5).map((issue) => (
                  <div className="issue-row" key={issue.number}>
                    <div>
                      {isSafeGitHubUrl(issue.url) ? (
                        <a
                          className="issue-title"
                          href={issue.url}
                          rel="noreferrer noopener"
                          target="_blank"
                        >
                          #{issue.number} {issue.title} ↗
                        </a>
                      ) : (
                        <span className="issue-title">
                          #{issue.number} {issue.title}
                        </span>
                      )}
                      <div className="issue-labels">
                        {issue.labels.map((label) => (
                          <span className="issue-label" key={label}>
                            {label}
                          </span>
                        ))}
                        <small className="muted">
                          · Updated {formatRelativeTime(issue.updatedAt)}
                        </small>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      ) : null}
    </div>
  );
}

function GitHubTab({
  project,
  onEditProject,
}: {
  readonly project: ProjectDetail;
  readonly onEditProject: () => void;
}) {
  const primaryRepo = project.primaryRepository;

  if (project.repositories.length === 0 || !primaryRepo) {
    return (
      <div className="placeholder-panel">
        <h3>Idea / No Repository Linked</h3>
        <p>
          Link one or more GitHub repositories to inspect branch metadata, pull requests, attention
          issues, and CI workflow runs.
        </p>
        <div className="placeholder-actions">
          <button className="button" onClick={onEditProject} type="button">
            Link GitHub Repository
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="github-tab">
      <section className="cockpit-section">
        <div className="section-heading">
          <h3>Repository &amp; Branch State</h3>
          {primaryRepo.snapshot?.url && isSafeGitHubUrl(primaryRepo.snapshot.url) ? (
            <a
              className="text-link"
              href={primaryRepo.snapshot.url}
              rel="noreferrer noopener"
              target="_blank"
            >
              View repository on GitHub ↗
            </a>
          ) : null}
        </div>
        {primaryRepo.snapshot ? (
          <div className="repo-card">
            <h4>
              {primaryRepo.owner}/{primaryRepo.name}
            </h4>
            <p className="repo-description">
              {primaryRepo.snapshot.description ?? 'No description.'}
            </p>
            <div className="repo-meta">
              <span>
                Default Branch: <strong>{formatBranch(primaryRepo.snapshot.defaultBranch)}</strong>
              </span>
              <span>
                Visibility: <strong>{formatVisibility(primaryRepo.snapshot.isPrivate)}</strong>
              </span>
              <span>
                Archived: <strong>{primaryRepo.snapshot.isArchived ? 'Yes' : 'No'}</strong>
              </span>
              <span>
                Primary Language: <strong>{primaryRepo.snapshot.primaryLanguage ?? 'None'}</strong>
              </span>
              <span>
                Last Push: <strong>{formatRelativeTime(primaryRepo.snapshot.pushedAt)}</strong>
              </span>
            </div>
          </div>
        ) : (
          <div className="state-panel">Repository snapshot is not available.</div>
        )}
      </section>

      <section className="cockpit-section">
        <div className="section-heading">
          <h3>Latest CI &amp; Actions</h3>
          {project.latestCi?.runUrl && isSafeGitHubUrl(project.latestCi.runUrl) ? (
            <a
              className="text-link"
              href={project.latestCi.runUrl}
              rel="noreferrer noopener"
              target="_blank"
            >
              View Actions run on GitHub ↗
            </a>
          ) : null}
        </div>
        {project.latestCi ? (
          <div className="ci-card">
            <div className="ci-card-row">
              <div>
                <strong>{project.latestCi.workflowName ?? 'Latest Check Suite'}</strong>
                <p className="muted">
                  {project.latestCi.updatedAt
                    ? `Updated ${formatRelativeTime(project.latestCi.updatedAt)}`
                    : 'Recent run'}
                  {project.latestCi.conclusion ? ` · ${project.latestCi.conclusion}` : ''}
                </p>
              </div>
              <span className={ciStateBadge(project.latestCi.status).className}>
                {ciStateBadge(project.latestCi.status).label}
              </span>
            </div>
          </div>
        ) : (
          <div className="state-panel">No recent CI status recorded.</div>
        )}
      </section>

      <section className="cockpit-section">
        <div className="section-heading">
          <h3>Open Pull Requests ({project.openPullRequests.length})</h3>
          {primaryRepo.snapshot?.url && isSafeGitHubUrl(primaryRepo.snapshot.url) ? (
            <a
              className="text-link"
              href={`${primaryRepo.snapshot.url}/pulls`}
              rel="noreferrer noopener"
              target="_blank"
            >
              View all on GitHub ↗
            </a>
          ) : null}
        </div>
        {project.openPullRequests.length === 0 ? (
          <div className="state-panel">No open pull requests.</div>
        ) : (
          <div className="pr-list">
            {project.openPullRequests.slice(0, 20).map((pr) => {
              const prCi = ciStateBadge(pr.ciState);
              return (
                <div className="pr-row" key={pr.number}>
                  <div>
                    {isSafeGitHubUrl(pr.url) ? (
                      <a
                        className="pr-title"
                        href={pr.url}
                        rel="noreferrer noopener"
                        target="_blank"
                      >
                        #{pr.number} {pr.title} ↗
                      </a>
                    ) : (
                      <span className="pr-title">
                        #{pr.number} {pr.title}
                      </span>
                    )}
                    <small className="muted">
                      {pr.author ? `by ${pr.author} · ` : ''}Updated{' '}
                      {formatRelativeTime(pr.updatedAt)}
                      {pr.draft ? ' · Draft' : ''}
                    </small>
                  </div>
                  <span className={prCi.className}>{prCi.label}</span>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section className="cockpit-section">
        <div className="section-heading">
          <h3>
            Attention Issues (
            {formatCount(
              project.attention.attentionIssues ?? project.attentionIssues.length,
              project.attention.attentionIssuesHasMore,
            )}
            )
          </h3>
          {primaryRepo.snapshot?.url && isSafeGitHubUrl(primaryRepo.snapshot.url) ? (
            <a
              className="text-link"
              href={`${primaryRepo.snapshot.url}/issues`}
              rel="noreferrer noopener"
              target="_blank"
            >
              View all on GitHub ↗
            </a>
          ) : null}
        </div>
        {project.attentionIssues.length === 0 ? (
          <div className="state-panel">No issues currently flagged for attention.</div>
        ) : (
          <div className="issue-list">
            {project.attentionIssues.slice(0, 20).map((issue) => (
              <div className="issue-row" key={issue.number}>
                <div>
                  {isSafeGitHubUrl(issue.url) ? (
                    <a
                      className="issue-title"
                      href={issue.url}
                      rel="noreferrer noopener"
                      target="_blank"
                    >
                      #{issue.number} {issue.title} ↗
                    </a>
                  ) : (
                    <span className="issue-title">
                      #{issue.number} {issue.title}
                    </span>
                  )}
                  <div className="issue-labels">
                    {issue.labels.map((label) => (
                      <span className="issue-label" key={label}>
                        {label}
                      </span>
                    ))}
                    <small className="muted">· Updated {formatRelativeTime(issue.updatedAt)}</small>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

function RunsTab({
  projectId,
  onNavigate,
}: {
  readonly projectId: string;
  readonly onNavigate: OnNavigate;
}) {
  const [state, setState] = useState<RunsState>(initialRunsState);

  useEffect(() => {
    const poller = createResourcePoller<RunsResponse>({
      fetchData: (signal) => fetchProjectRuns(projectId, undefined, signal),
      onState: setState,
      intervalMs: DEFAULT_RUNS_POLL_INTERVAL_MS,
    });
    poller.start();
    return () => poller.stop();
  }, [projectId]);

  const runs = state.data?.runs ?? [];
  const hasRunning = useMemo(() => runs.some((run) => run.status === 'running'), [runs]);
  const nowMs = useLiveNow(hasRunning);

  return (
    <div className="project-runs-tab">
      <div className="section-heading">
        <div>
          <h3>Project Runs</h3>
          <p className="muted">
            Read-only Super X and local heavy-slot runs linked to this project. Refreshes every 5s.
          </p>
        </div>
        <a className="text-link" href="/runs" onClick={onNavigate}>
          Open All Runs →
        </a>
      </div>

      {state.status === 'loading' ? <div className="state-panel">Loading project runs…</div> : null}

      {state.status === 'error' ? (
        <div className="state-panel state-error" role="alert">
          <strong>Project runs unavailable</strong>
          <span>{state.message ?? 'Runs could not be loaded for this project.'}</span>
        </div>
      ) : null}

      {state.status === 'success' && state.refreshError ? (
        <p className="refresh-status" role="status">
          Showing the last successful runs update. Refresh failed: {state.refreshError}
        </p>
      ) : null}

      {state.status === 'success' ? (
        <RunsGroupedSections
          emptyDescription="Runs tagged with this project ID or repository hint will appear here automatically."
          emptyTitle="No runs recorded for this project yet."
          hideProjectLink
          nowMs={nowMs}
          onNavigate={onNavigate}
          runs={runs}
        />
      ) : null}
    </div>
  );
}

function useProjectDetail(projectId: string): {
  readonly state: ProjectDetailState;
  readonly reload: () => void;
} {
  const [state, setState] = useState<ProjectDetailState>(initialProjectDetailState);
  const [reloadNonce, setReloadNonce] = useState(0);

  useEffect(() => {
    const poller = createResourcePoller<ProjectDetailResponse>({
      fetchData: async (signal) => {
        try {
          return await fetchProjectDetail(projectId, signal);
        } catch (error) {
          if (error instanceof ApiError && error.status === 404) {
            throw new Error('Project not found', { cause: error });
          }
          throw error;
        }
      },
      onState: setState,
    });
    poller.start();
    return () => poller.stop();
  }, [projectId, reloadNonce]);

  const reload = useCallback(() => {
    setReloadNonce((n) => n + 1);
  }, []);

  return { state, reload };
}
