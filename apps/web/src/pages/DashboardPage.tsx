import type { OnNavigate } from '../components/AppShell.js';
import {
  ciStateBadge,
  formatCount,
  formatRelativeTime,
  type ProjectsState,
} from '../projectsViewModel.js';
import { projectStatusMeta, summarizePortfolio } from '../ticketsViewModel.js';
import { CapacityStateView, useCapacity } from './CapacityPage.js';
import {
  formatBytes,
  formatMachineAge,
  formatPercentValue,
  useMachines,
  type MachinesState,
} from './MachinesPage.js';
import { useProjects } from './ProjectsPage.js';

export function DashboardPage({ onNavigate }: { onNavigate: OnNavigate }) {
  const capacity = useCapacity();
  const machines = useMachines();
  const { state: projects } = useProjects();

  return (
    <main className="content">
      <section className="hero">
        <p className="eyebrow">Control plane</p>
        <h2>A calm place to see what needs your attention.</h2>
        <p>
          Sonoran Hub is the private control plane for Sonoran Solutions development workflows.
          Provider credentials and host tokens remain entirely server-side.
        </p>
      </section>

      <section aria-labelledby="home-projects-title" className="home-projects">
        <div className="section-heading">
          <div>
            <p className="eyebrow">Portfolio</p>
            <h2 id="home-projects-title">Projects &amp; Tickets</h2>
          </div>
          <div className="dashboard-project-links">
            <a className="button button-sm" href="/projects?new=1" onClick={onNavigate}>
              + New Project
            </a>
            <a className="text-link" href="/projects" onClick={onNavigate}>
              Open Board →
            </a>
          </div>
        </div>
        <HomeProjectSummary onNavigate={onNavigate} state={projects} />
      </section>

      <section aria-labelledby="home-capacity-title" className="home-capacity">
        <div className="section-heading">
          <div>
            <p className="eyebrow">Decision support</p>
            <h2 id="home-capacity-title">Usage</h2>
          </div>
          <a className="text-link" href="/usage" onClick={onNavigate}>
            Open full view →
          </a>
        </div>
        <CapacityStateView compact state={capacity} />
      </section>

      <section aria-labelledby="home-machines-title" className="home-machines">
        <div className="section-heading">
          <div>
            <p className="eyebrow">Trusted hosts</p>
            <h2 id="home-machines-title">Machines</h2>
          </div>
          <a className="text-link" href="/machines" onClick={onNavigate}>
            Open full view →
          </a>
        </div>
        <HomeMachineSummary state={machines} />
      </section>
    </main>
  );
}

function HomeMachineSummary({ state }: { state: MachinesState }) {
  if (state.status === 'loading') return <div className="state-panel">Loading machines…</div>;
  if (state.status === 'error') {
    return <div className="state-panel state-error">Machine data is unavailable.</div>;
  }
  if (state.data.machines.length === 0) {
    return <div className="state-panel">No Agent enrolled yet.</div>;
  }
  return (
    <>
      {state.refreshError ? (
        <p className="refresh-status" role="status">
          Showing the last successful machine update. Refresh failed.
        </p>
      ) : null}
      <div className="home-machine-list">
        {state.data.machines.slice(0, 3).map((machine) => (
          <div className="home-machine-row" key={machine.identity.id}>
            <strong>{machine.identity.name}</strong>
            <span className={`machine-status machine-status-${machine.status.toLowerCase()}`}>
              {machine.status}
            </span>
            <small>
              CPU {formatPercentValue(machine.telemetry?.cpuPercent)} · RAM{' '}
              {machine.telemetry?.memoryUsedBytes !== undefined &&
              machine.telemetry.memoryTotalBytes !== undefined
                ? `${formatBytes(machine.telemetry.memoryUsedBytes)} / ${formatBytes(machine.telemetry.memoryTotalBytes)}`
                : 'Unavailable'}{' '}
              · Seen {formatMachineAge(machine.lastSeenAt)}
            </small>
          </div>
        ))}
      </div>
    </>
  );
}

function HomeProjectSummary({
  state,
  onNavigate,
}: {
  state: ProjectsState;
  onNavigate: OnNavigate;
}) {
  if (state.status === 'loading') return <div className="state-panel">Loading projects…</div>;
  if (state.status === 'error') {
    return <div className="state-panel state-error">Project data is unavailable.</div>;
  }
  const projects = state.data?.projects ?? [];
  const portfolio = summarizePortfolio(projects);

  if (projects.length === 0) {
    return (
      <div className="state-panel">
        <strong>No projects configured yet.</strong>
        <span>Capture an early Idea or link an active repository on the Portfolio Board.</span>
        <div>
          <a className="button button-sm" href="/projects?new=1" onClick={onNavigate}>
            + New Project
          </a>
        </div>
      </div>
    );
  }

  const repoBackedProjects = projects.filter((p) => p.repositories.length > 0);
  const hasUnknownCi =
    repoBackedProjects.length > 0 && repoBackedProjects.some((p) => p.attention.failingCi === null);
  const failingCiTotal =
    repoBackedProjects.length === 0
      ? 0
      : hasUnknownCi
        ? null
        : repoBackedProjects.reduce((sum, p) => sum + (p.attention.failingCi ?? 0), 0);

  const hasUnknownPr =
    repoBackedProjects.length > 0 &&
    repoBackedProjects.some((p) => p.attention.openPullRequests === null);
  const openPrsTotal =
    repoBackedProjects.length === 0
      ? 0
      : hasUnknownPr
        ? null
        : repoBackedProjects.reduce((sum, p) => sum + (p.attention.openPullRequests ?? 0), 0);

  const hasUnknownIssues =
    repoBackedProjects.length > 0 &&
    repoBackedProjects.some((p) => p.attention.attentionIssues === null);
  const attentionIssuesTotal =
    repoBackedProjects.length === 0
      ? 0
      : hasUnknownIssues
        ? null
        : repoBackedProjects.reduce((sum, p) => sum + (p.attention.attentionIssues ?? 0), 0);
  const attentionIssuesHasMore = repoBackedProjects.some((p) => p.attention.attentionIssuesHasMore);

  const allFresh =
    repoBackedProjects.length > 0 && repoBackedProjects.every((p) => p.freshness === 'fresh');
  const anyStaleOrUnavailable = repoBackedProjects.some(
    (p) => p.freshness === 'stale' || p.freshness === 'unavailable',
  );

  return (
    <>
      {state.refreshError ? (
        <p className="refresh-status" role="status">
          Showing the last successful project update. Refresh failed.
        </p>
      ) : null}
      {repoBackedProjects.length > 0 && !state.data?.sourceHealth.configured ? (
        <p className="refresh-status">
          GitHub integration unconfigured. Displaying configured repositories in offline mode.
        </p>
      ) : null}

      <div className="portfolio-summary-strip">
        <div className="portfolio-stat-tile">
          <small className="muted">Ideas</small>
          <strong>{portfolio.idea}</strong>
        </div>
        <div className="portfolio-stat-tile">
          <small className="muted">Planned</small>
          <strong>{portfolio.planned}</strong>
        </div>
        <div className="portfolio-stat-tile">
          <small className="muted">Active</small>
          <strong>{portfolio.active}</strong>
        </div>
        <div className="portfolio-stat-tile">
          <small className="muted">Shipped</small>
          <strong>{portfolio.shipped}</strong>
        </div>
        <div className="portfolio-stat-tile">
          <small className="muted">Open Tickets</small>
          <strong>{portfolio.openTickets}</strong>
        </div>
        <div className="portfolio-stat-tile">
          <small className="muted">Blocked Tickets</small>
          <strong className={portfolio.blockedTickets > 0 ? 'text-danger' : ''}>
            {portfolio.blockedTickets}
          </strong>
        </div>
      </div>

      {repoBackedProjects.length > 0 ? (
        <div className="home-attention-card">
          {allFresh &&
          failingCiTotal === 0 &&
          attentionIssuesTotal === 0 &&
          portfolio.blockedTickets === 0 ? (
            <div className="home-healthy-banner">
              All configured projects healthy · 0 blocked tickets
            </div>
          ) : (
            <div className="home-attention-metrics">
              {portfolio.blockedTickets > 0 ? (
                <span className="metric-pill metric-pill-danger">
                  <strong>{portfolio.blockedTickets}</strong> blocked tickets
                </span>
              ) : null}
              <span
                className={`metric-pill ${(failingCiTotal ?? 0) > 0 ? 'metric-pill-danger' : ''}`}
              >
                <strong>{formatCount(failingCiTotal)}</strong> failing CI
              </span>
              <span className="metric-pill">
                <strong>{formatCount(openPrsTotal)}</strong> open PRs
              </span>
              <span
                className={`metric-pill ${(attentionIssuesTotal ?? 0) > 0 ? 'metric-pill-warning' : ''}`}
              >
                <strong>{formatCount(attentionIssuesTotal, attentionIssuesHasMore)}</strong>{' '}
                attention issues
              </span>
              {anyStaleOrUnavailable ? (
                <span className="metric-pill metric-pill-muted">
                  GitHub state is stale/unavailable
                </span>
              ) : null}
            </div>
          )}
        </div>
      ) : null}

      <div className="home-project-list">
        {projects.slice(0, 4).map((project) => {
          const statusMeta = projectStatusMeta(project.status);
          const hasRepo = project.repositories.length > 0 && Boolean(project.primaryRepository);
          const ci = ciStateBadge(project.primaryRepository?.ciState ?? 'unknown');
          const counts = project.ticketCounts;
          return (
            <div className="home-project-row" key={project.id}>
              <div>
                <a
                  className="project-title-link"
                  href={`/projects/${encodeURIComponent(project.id)}`}
                  onClick={onNavigate}
                >
                  <strong>{project.name}</strong>
                </a>
                <span className="muted">
                  {' · '}
                  {hasRepo && project.primaryRepository
                    ? `${project.primaryRepository.owner}/${project.primaryRepository.name}`
                    : 'Idea / No repo linked'}
                </span>
              </div>
              <div className="home-project-row-badges">
                <span className={statusMeta.className}>{statusMeta.label}</span>
                {counts.blocked > 0 ? (
                  <span className="blocked-pill">{counts.blocked} blocked</span>
                ) : null}
                <span className="muted">
                  {counts.done}/{counts.total} done
                </span>
                {hasRepo ? (
                  <>
                    <span className={ci.className}>{ci.label}</span>
                    <span className="muted">
                      {formatCount(project.attention.openPullRequests)} PRs · Updated{' '}
                      {formatRelativeTime(project.lastFetchedAt)}
                    </span>
                  </>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    </>
  );
}
