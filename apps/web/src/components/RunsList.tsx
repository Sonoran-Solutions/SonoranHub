import { useEffect, useId, useState } from 'react';
import type { MachineRunRecord, RunsMachineSummary } from '@sonoran-hub/contracts';

import type { OnNavigate } from './AppShell.js';
import {
  formatPrLinkLabel,
  formatRunDuration,
  formatRunExitSummary,
  formatRunRelativeAge,
  groupRuns,
  isSafePrUrl,
  runStatusMeta,
  runnerBadge,
  slotModeBadge,
  staleReasonCopy,
  summarizeMachineHeavySlots,
} from '../runsViewModel.js';

export function useLiveNow(active: boolean): number {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    setNowMs(Date.now());
    if (!active) {
      return;
    }
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [active]);

  return nowMs;
}

export function MachineSlotsStrip({
  machines,
  nowMs,
}: {
  readonly machines: readonly RunsMachineSummary[];
  readonly nowMs: number;
}) {
  const baseId = useId();

  if (machines.length === 0) {
    return (
      <div className="state-panel state-panel-compact">
        No enrolled machines reported yet. Start a Sonoran Agent to stream runs and heavy-slot
        telemetry.
      </div>
    );
  }

  return (
    <section aria-labelledby={`${baseId}-heading`} className="runs-machines-strip">
      <div className="runs-strip-heading">
        <h3 id={`${baseId}-heading`}>Machines &amp; Heavy Slots</h3>
        <span className="muted">
          {machines.length} host{machines.length === 1 ? '' : 's'}
        </span>
      </div>
      <ul className="runs-machine-cards" role="list">
        {machines.map((machine) => {
          const summary = summarizeMachineHeavySlots(machine);
          const progressId = `${baseId}-slots-${machine.id}`;
          const isHighLoad =
            summary.hasTelemetry &&
            (summary.exclusiveActive ||
              (summary.totalSlots > 0 && summary.usedSlots >= summary.totalSlots));
          return (
            <li className="runs-machine-card" key={machine.id}>
              <div className="runs-machine-card-top">
                <div className="runs-machine-identity">
                  <strong>{summary.machineName}</strong>
                  <small className="muted">
                    Seen {formatRunRelativeAge(summary.lastSeenAt, nowMs)}
                  </small>
                </div>
                <span
                  className={`machine-status machine-status-${summary.machineStatus.toLowerCase()}`}
                >
                  {summary.machineStatus}
                </span>
              </div>

              <div className="heavy-slots-block">
                <div className="heavy-slots-header">
                  {summary.hasTelemetry ? (
                    <label className="heavy-slots-label" htmlFor={progressId}>
                      {summary.summaryLabel}
                    </label>
                  ) : (
                    <span className="heavy-slots-label muted">{summary.summaryLabel}</span>
                  )}

                  {summary.exclusiveActive || summary.exclusiveWaiting ? (
                    <div className="heavy-slots-flags">
                      {summary.exclusiveActive ? (
                        <span className="slot-mode-pill slot-mode-exclusive">Exclusive active</span>
                      ) : null}
                      {summary.exclusiveWaiting ? (
                        <span className="slot-mode-pill slot-mode-waiting">Exclusive waiting</span>
                      ) : null}
                    </div>
                  ) : null}
                </div>

                {summary.hasTelemetry ? (
                  <progress
                    className={
                      isHighLoad
                        ? 'heavy-slots-progress heavy-slots-progress-busy'
                        : 'heavy-slots-progress'
                    }
                    id={progressId}
                    max={Math.max(1, summary.totalSlots)}
                    value={summary.usedSlots}
                  />
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export interface RunRowCardProps {
  readonly run: MachineRunRecord;
  readonly nowMs: number;
  readonly onNavigate?: OnNavigate;
  readonly projectNameById?: ReadonlyMap<string, string>;
  readonly hideProjectLink?: boolean;
  readonly compact?: boolean;
}

export function RunRowCard({
  run,
  nowMs,
  onNavigate,
  projectNameById,
  hideProjectLink = false,
  compact = false,
}: RunRowCardProps) {
  const statusMeta = runStatusMeta(run.status);
  const runner = runnerBadge(run.runner);
  const slotBadge = slotModeBadge(run.slotMode);
  const durationLabel = formatRunDuration(run, nowMs);
  const updatedAge = formatRunRelativeAge(run.updatedAt, nowMs);
  const exitSummary = formatRunExitSummary(run);
  const projectHref = run.projectId ? `/projects/${encodeURIComponent(run.projectId)}` : null;
  const projectDisplayName = run.projectId
    ? (projectNameById?.get(run.projectId) ?? run.projectHint ?? run.projectId)
    : (run.projectHint ?? null);
  const safePrUrl = isSafePrUrl(run.prUrl) ? run.prUrl!.trim() : null;

  return (
    <article className={compact ? 'run-card run-card-compact' : 'run-card'}>
      <div className="run-card-main">
        <div className="run-card-title-row">
          <span className={statusMeta.className}>{statusMeta.label}</span>
          <span className={runner.className}>{runner.label}</span>
          {slotBadge ? <span className={slotBadge.className}>{slotBadge.label}</span> : null}
          <strong className="run-card-label">{run.label}</strong>
        </div>

        <div className="run-card-meta">
          <span>
            Host: <strong>{run.machineName}</strong>
          </span>
          {run.model ? (
            <span>
              Model: <strong>{run.model}</strong>
            </span>
          ) : null}
          {run.kind ? <span className="muted">Kind: {run.kind}</span> : null}
          <span>
            Duration: <strong className="run-duration-value">{durationLabel}</strong>
          </span>
          <span className="muted">Updated {updatedAge}</span>
        </div>

        {run.status === 'stale' ? (
          <p className="run-stale-note">{staleReasonCopy(run.staleReason, run.machineStatus)}</p>
        ) : null}

        {exitSummary && run.status !== 'running' && run.status !== 'queued' ? (
          <p
            className={
              run.status === 'failed' || run.status === 'timed_out'
                ? 'run-exit-summary run-exit-summary-error'
                : 'run-exit-summary'
            }
          >
            {exitSummary}
          </p>
        ) : null}
      </div>

      <div className="run-card-links">
        {!hideProjectLink && projectDisplayName ? (
          projectHref && onNavigate ? (
            <a
              aria-label={`Open project ${projectDisplayName}`}
              className="run-link-chip"
              href={projectHref}
              onClick={onNavigate}
            >
              Project: {projectDisplayName}
            </a>
          ) : (
            <span className="run-link-chip run-link-chip-static">
              Project: {projectDisplayName}
            </span>
          )
        ) : null}

        {run.ticketKey ? (
          projectHref && onNavigate ? (
            <a
              aria-label={`Open project for ticket ${run.ticketKey}`}
              className="run-link-chip run-link-chip-ticket"
              href={projectHref}
              onClick={onNavigate}
            >
              {run.ticketKey}
            </a>
          ) : (
            <span className="run-link-chip run-link-chip-ticket run-link-chip-static">
              {run.ticketKey}
            </span>
          )
        ) : null}

        {safePrUrl ? (
          <a
            aria-label={`Open ${formatPrLinkLabel(safePrUrl)} for ${run.label} on GitHub`}
            className="run-link-chip run-link-chip-pr"
            href={safePrUrl}
            rel="noreferrer noopener"
            target="_blank"
          >
            {formatPrLinkLabel(safePrUrl)} ↗
          </a>
        ) : null}
      </div>
    </article>
  );
}

export interface RunsGroupedSectionsProps {
  readonly runs: readonly MachineRunRecord[];
  readonly nowMs: number;
  readonly onNavigate?: OnNavigate;
  readonly projectNameById?: ReadonlyMap<string, string>;
  readonly hideProjectLink?: boolean;
  readonly emptyTitle?: string;
  readonly emptyDescription?: string;
}

export function RunsGroupedSections({
  runs,
  nowMs,
  onNavigate,
  projectNameById,
  hideProjectLink = false,
  emptyTitle = 'No runs reported yet.',
  emptyDescription = 'Active and recently completed runs from enrolled Sonoran Agents will appear here automatically.',
}: RunsGroupedSectionsProps) {
  const grouped = groupRuns(runs);

  if (runs.length === 0) {
    return (
      <div className="state-panel">
        <strong>{emptyTitle}</strong>
        <span>{emptyDescription}</span>
      </div>
    );
  }

  return (
    <div className="runs-groups">
      <section className="runs-group-section">
        <div className="runs-group-header">
          <h3>Running ({grouped.running.length})</h3>
          <span className="muted">Live elapsed time · Read-only</span>
        </div>
        {grouped.running.length === 0 ? (
          <div className="state-panel state-panel-compact">No active runs right now.</div>
        ) : (
          <ul className="runs-card-list" role="list">
            {grouped.running.map((run) => (
              <li key={run.id}>
                <RunRowCard
                  hideProjectLink={hideProjectLink}
                  nowMs={nowMs}
                  onNavigate={onNavigate}
                  projectNameById={projectNameById}
                  run={run}
                />
              </li>
            ))}
          </ul>
        )}
      </section>

      {grouped.queued.length > 0 ? (
        <section className="runs-group-section">
          <div className="runs-group-header">
            <h3>Queued ({grouped.queued.length})</h3>
            <span className="muted">Waiting for an available slot or runner</span>
          </div>
          <ul className="runs-card-list" role="list">
            {grouped.queued.map((run) => (
              <li key={run.id}>
                <RunRowCard
                  hideProjectLink={hideProjectLink}
                  nowMs={nowMs}
                  onNavigate={onNavigate}
                  projectNameById={projectNameById}
                  run={run}
                />
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {grouped.stale.length > 0 ? (
        <section className="runs-group-section runs-group-section-stale">
          <div className="runs-group-header">
            <h3>Stale ({grouped.stale.length})</h3>
            <span className="muted">Host asleep or offline — not marked failed</span>
          </div>
          <p className="runs-stale-banner">
            These runs were active when their host stopped sending heartbeats or went offline. They
            are shown as <strong>stale</strong> rather than failed until the machine reconnects.
          </p>
          <ul className="runs-card-list" role="list">
            {grouped.stale.map((run) => (
              <li key={run.id}>
                <RunRowCard
                  hideProjectLink={hideProjectLink}
                  nowMs={nowMs}
                  onNavigate={onNavigate}
                  projectNameById={projectNameById}
                  run={run}
                />
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="runs-group-section">
        <div className="runs-group-header">
          <h3>Recent Completed ({grouped.recent.length})</h3>
          <span className="muted">Succeeded, Failed, Timed out, and Stopped</span>
        </div>
        {grouped.recent.length === 0 ? (
          <div className="state-panel state-panel-compact">No recently completed runs.</div>
        ) : (
          <ul className="runs-card-list" role="list">
            {grouped.recent.map((run) => (
              <li key={run.id}>
                <RunRowCard
                  hideProjectLink={hideProjectLink}
                  nowMs={nowMs}
                  onNavigate={onNavigate}
                  projectNameById={projectNameById}
                  run={run}
                />
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
