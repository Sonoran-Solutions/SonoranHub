import { useEffect, useState } from 'react';
import type { ProjectDetail, ProjectDetailResponse } from '@sonoran-hub/contracts';

import { ApiError, fetchProjectDetail } from '../api/client.js';
import type { OnNavigate } from '../components/AppShell.js';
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

export function ProjectDetailPage({
  projectId,
  onNavigate,
}: {
  projectId: string;
  onNavigate: OnNavigate;
}) {
  const state = useProjectDetail(projectId);
  const [activeTab, setActiveTab] = useState<
    'overview' | 'github' | 'tasks' | 'builds' | 'docs' | 'activity'
  >('overview');

  if (state.status === 'loading') {
    return (
      <main className="content">
        <div className="state-panel">Loading project cockpit…</div>
      </main>
    );
  }

  if (state.status === 'error' || !state.data) {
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

  const { project, sourceHealth } = state.data;
  const primaryRepo = project.primaryRepository;
  const freshness = freshnessBadge(project.freshness);
  const ci = ciStateBadge(primaryRepo?.ciState ?? 'unknown');

  const tabs: Array<{ id: typeof activeTab; label: string }> = [
    { id: 'overview', label: 'Overview' },
    { id: 'github', label: 'GitHub' },
    { id: 'tasks', label: 'Tasks' },
    { id: 'builds', label: 'Builds' },
    { id: 'docs', label: 'Docs' },
    { id: 'activity', label: 'Activity' },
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

      <header className="cockpit-header">
        <div>
          <div className="cockpit-title-row">
            <h2>{project.name}</h2>
            <span className={freshness.className}>{freshness.label}</span>
            <span className={ci.className}>{ci.label}</span>
          </div>
          {project.description ? (
            <p className="cockpit-description">{project.description}</p>
          ) : null}
          {primaryRepo ? (
            <p className="cockpit-meta">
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
            </p>
          ) : null}
        </div>
      </header>

      {(project.attention.failingCi ?? 0) > 0 || (project.attention.attentionIssues ?? 0) > 0 ? (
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

      {!sourceHealth.configured ? (
        <div className="state-panel">
          GitHub App credentials are not configured. Showing offline metadata.
        </div>
      ) : null}

      <div aria-label="Project sections" className="cockpit-tabs" role="tablist">
        {tabs.map((tab) => (
          <button
            aria-selected={activeTab === tab.id}
            className={activeTab === tab.id ? 'cockpit-tab active' : 'cockpit-tab'}
            key={tab.id}
            onClick={() => setActiveTab(tab.id)}
            role="tab"
            type="button"
          >
            {tab.label}
          </button>
        ))}
      </div>

      <div className="cockpit-body">
        {activeTab === 'overview' ? (
          <OverviewTab project={project} />
        ) : activeTab === 'github' ? (
          <GitHubTab project={project} />
        ) : (
          <PlaceholderTab tabName={tabs.find((t) => t.id === activeTab)?.label ?? activeTab} />
        )}
      </div>
    </main>
  );
}

function OverviewTab({ project }: { project: ProjectDetail }) {
  const primaryRepo = project.primaryRepository;
  const ci = ciStateBadge(primaryRepo?.ciState ?? 'unknown');

  return (
    <div className="overview-tab">
      <section className="stats-grid">
        <div className="stat-card">
          <small className="muted">CI Status</small>
          <span className={ci.className}>{ci.label}</span>
        </div>
        <div className="stat-card">
          <small className="muted">Open PRs</small>
          <strong className="stat-value">{formatCount(project.attention.openPullRequests)}</strong>
        </div>
        <div className="stat-card">
          <small className="muted">Attention Issues</small>
          <strong
            className={`stat-value ${(project.attention.attentionIssues ?? 0) > 0 ? 'text-warning' : ''}`}
          >
            {formatCount(
              project.attention.attentionIssues,
              project.attention.attentionIssuesHasMore,
            )}
          </strong>
        </div>
        <div className="stat-card">
          <small className="muted">Total Issues</small>
          <strong className="stat-value">
            {formatCount(primaryRepo?.openIssueCount, primaryRepo?.openIssueHasMore)}
          </strong>
        </div>
        <div className="stat-card">
          <small className="muted">Default Branch</small>
          <strong className="stat-value">
            {formatBranch(primaryRepo?.snapshot?.defaultBranch)}
          </strong>
        </div>
        <div className="stat-card">
          <small className="muted">Last Active</small>
          <strong className="stat-value">{formatRelativeTime(project.lastFetchedAt)}</strong>
        </div>
      </section>

      <section className="cockpit-section">
        <h3>Repositories</h3>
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
      </section>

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

function GitHubTab({ project }: { project: ProjectDetail }) {
  const primaryRepo = project.primaryRepository;

  return (
    <div className="github-tab">
      <section className="cockpit-section">
        <div className="section-heading">
          <h3>Repository &amp; Branch State</h3>
          {primaryRepo?.snapshot?.url && isSafeGitHubUrl(primaryRepo.snapshot.url) ? (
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
        {primaryRepo?.snapshot ? (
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

function PlaceholderTab({ tabName }: { tabName: string }) {
  return (
    <div className="placeholder-panel">
      <h3>{tabName}</h3>
      <p>
        This capability is planned for an upcoming milestone. Current cockpit tabs provide read-only
        repository, pull request, issue, and CI status visibility.
      </p>
    </div>
  );
}

function useProjectDetail(projectId: string): ProjectDetailState {
  const [state, setState] = useState<ProjectDetailState>(initialProjectDetailState);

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
  }, [projectId]);

  return state;
}
