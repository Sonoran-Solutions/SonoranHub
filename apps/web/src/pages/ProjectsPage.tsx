import { useEffect, useState } from 'react';
import type { ProjectSummary, ProjectsResponse } from '@sonoran-hub/contracts';

import { fetchProjects } from '../api/client.js';
import type { OnNavigate } from '../components/AppShell.js';
import {
  ciStateBadge,
  createResourcePoller,
  formatBranch,
  formatCount,
  formatRelativeTime,
  freshnessBadge,
  initialProjectsState,
  type ProjectsState,
} from '../projectsViewModel.js';

export function useProjects(): ProjectsState {
  const [state, setState] = useState<ProjectsState>(initialProjectsState);

  useEffect(() => {
    const poller = createResourcePoller<ProjectsResponse>({
      fetchData: (signal) => fetchProjects(signal),
      onState: setState,
    });
    poller.start();
    return () => poller.stop();
  }, []);

  return state;
}

export function ProjectsPage({ onNavigate }: { onNavigate: OnNavigate }) {
  const state = useProjects();
  return (
    <main className="content">
      <section className="page-heading">
        <div>
          <p className="eyebrow">Portfolio</p>
          <h2>Projects</h2>
          <p>Sonoran Solutions repositories tracked with GitHub as the durable source of truth.</p>
        </div>
        <span className="updated">Hub polls every 15s</span>
      </section>

      {state.status === 'loading' ? <div className="state-panel">Loading projects…</div> : null}
      {state.status === 'error' ? (
        <div className="state-panel state-error" role="alert">
          <strong>Project API unavailable</strong>
          <span>{state.message}</span>
        </div>
      ) : null}
      {state.status === 'success' && state.data && !state.data.sourceHealth.configured ? (
        <div className="state-panel">
          GitHub App credentials are not configured on the Hub API. Showing configured projects with
          offline status.
        </div>
      ) : null}
      {state.status === 'success' && state.refreshError ? (
        <p className="refresh-status" role="status">
          Showing the last successful project update. Refresh failed: {state.refreshError}
        </p>
      ) : null}
      {state.status === 'success' && state.data ? (
        <section className="project-grid">
          {state.data.projects.map((project) => (
            <ProjectCard key={project.id} onNavigate={onNavigate} project={project} />
          ))}
        </section>
      ) : null}
    </main>
  );
}

function ProjectCard({ project, onNavigate }: { project: ProjectSummary; onNavigate: OnNavigate }) {
  const primaryRepo = project.primaryRepository;
  const ci = ciStateBadge(primaryRepo?.ciState ?? 'unknown');
  const freshness = freshnessBadge(project.freshness);

  return (
    <article className="project-card">
      <header className="project-card-heading">
        <div>
          <h3>
            <a href={`/projects/${encodeURIComponent(project.id)}`} onClick={onNavigate}>
              {project.name}
            </a>
          </h3>
          <p className="project-repo-slug">
            {primaryRepo
              ? `${primaryRepo.owner}/${primaryRepo.name}`
              : 'No repositories configured'}
          </p>
        </div>
        <div className="project-badges">
          <span className={freshness.className}>{freshness.label}</span>
          <span className={ci.className}>{ci.label}</span>
        </div>
      </header>
      {project.description ? <p className="project-description">{project.description}</p> : null}
      <div className="project-card-metrics">
        <div>
          <small className="muted">Pull requests</small>
          <strong>{formatCount(project.attention.openPullRequests)} open</strong>
        </div>
        <div>
          <small className="muted">Issues</small>
          <strong>
            {formatCount(primaryRepo?.openIssueCount, primaryRepo?.openIssueHasMore)} open
            {project.attention.attentionIssues !== null && project.attention.attentionIssues > 0 ? (
              <span className="attention-tag">
                {' '}
                (
                {formatCount(
                  project.attention.attentionIssues,
                  project.attention.attentionIssuesHasMore,
                )}{' '}
                attention)
              </span>
            ) : null}
          </strong>
        </div>
        <div>
          <small className="muted">Default branch</small>
          <strong>{formatBranch(primaryRepo?.snapshot?.defaultBranch)}</strong>
        </div>
        <div>
          <small className="muted">Updated</small>
          <strong>{formatRelativeTime(project.lastFetchedAt)}</strong>
        </div>
      </div>

      <footer className="project-card-footer">
        <a
          className="button"
          href={`/projects/${encodeURIComponent(project.id)}`}
          onClick={onNavigate}
        >
          Open Cockpit →
        </a>
      </footer>
    </article>
  );
}
