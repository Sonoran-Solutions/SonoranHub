import type { OnNavigate } from '../components/AppShell.js';

export function RunsPage({ onNavigate }: { onNavigate: OnNavigate }) {
  return (
    <main className="content">
      <section className="page-heading">
        <div>
          <p className="eyebrow">Execution loop</p>
          <h2>Runs</h2>
          <p>Isolated coding tasks, structured progress, test gates, and branch or PR results.</p>
        </div>
        <span className="updated">Route ready</span>
      </section>

      <div className="placeholder-panel">
        <h3>Task &amp; Run Dispatch Coming Next</h3>
        <p>
          This surface is reserved for dispatching isolated worktree runs to enrolled Sonoran Agents
          and streaming structured progress to desktop and mobile.
        </p>
        <div className="placeholder-actions">
          <a className="button" href="/projects" onClick={onNavigate}>
            Browse Projects →
          </a>
          <a className="button button-muted" href="/machines" onClick={onNavigate}>
            View Machines →
          </a>
        </div>
      </div>
    </main>
  );
}
