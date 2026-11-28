import { useEffect, useId, useMemo, useState } from 'react';
import type { RunStatus, RunsQuery, RunsResponse } from '@sonoran-hub/contracts';

import { fetchProjects, fetchRuns } from '../api/client.js';
import type { OnNavigate } from '../components/AppShell.js';
import { MachineSlotsStrip, RunsGroupedSections, useLiveNow } from '../components/RunsList.js';
import { createResourcePoller } from '../projectsViewModel.js';
import {
  DEFAULT_RUNS_POLL_INTERVAL_MS,
  RUN_STATUS_ORDER,
  extractRunFilterOptions,
  filterRuns,
  initialRunsState,
  runStatusMeta,
  type RunsState,
} from '../runsViewModel.js';

export function useRuns(filters?: RunsQuery): RunsState {
  const [state, setState] = useState<RunsState>(initialRunsState);

  const machineId = filters?.machineId;
  const projectId = filters?.projectId;
  const ticketId = filters?.ticketId;
  const status = filters?.status;
  const runner = filters?.runner;
  const limit = filters?.limit;

  useEffect(() => {
    const query: RunsQuery = {
      ...(machineId !== undefined ? { machineId } : {}),
      ...(projectId !== undefined ? { projectId } : {}),
      ...(ticketId !== undefined ? { ticketId } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(runner !== undefined ? { runner } : {}),
      ...(limit !== undefined ? { limit } : {}),
    };
    const poller = createResourcePoller<RunsResponse>({
      fetchData: (signal) => fetchRuns(query, signal),
      onState: setState,
      intervalMs: DEFAULT_RUNS_POLL_INTERVAL_MS,
    });
    poller.start();
    return () => poller.stop();
  }, [machineId, projectId, ticketId, status, runner, limit]);

  return state;
}

export function RunsPage({ onNavigate }: { readonly onNavigate: OnNavigate }) {
  const filterId = useId();
  const state = useRuns();

  const [machineFilter, setMachineFilter] = useState('all');
  const [projectFilter, setProjectFilter] = useState('all');
  const [runnerFilter, setRunnerFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState<RunStatus | 'all'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [projectNameById, setProjectNameById] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );

  useEffect(() => {
    const controller = new AbortController();
    void fetchProjects({ includeArchived: true, signal: controller.signal })
      .then((response) => {
        if (controller.signal.aborted) return;
        setProjectNameById(new Map(response.projects.map((project) => [project.id, project.name])));
      })
      .catch(() => {
        // Project name enrichment is optional; fallback displays projectHint/projectId.
      });
    return () => controller.abort();
  }, []);

  const runs = state.data?.runs ?? [];
  const machines = state.data?.machines ?? [];

  const hasRunning = useMemo(() => runs.some((run) => run.status === 'running'), [runs]);
  const nowMs = useLiveNow(hasRunning);

  const filterOptions = useMemo(
    () => extractRunFilterOptions(runs, machines, projectNameById),
    [runs, machines, projectNameById],
  );

  const filteredRuns = useMemo(
    () =>
      filterRuns(
        runs,
        {
          machineId: machineFilter,
          projectKey: projectFilter,
          runner: runnerFilter,
          status: statusFilter,
          q: searchQuery,
        },
        projectNameById,
      ),
    [runs, machineFilter, projectFilter, runnerFilter, statusFilter, searchQuery, projectNameById],
  );

  const hasActiveFilters =
    machineFilter !== 'all' ||
    projectFilter !== 'all' ||
    runnerFilter !== 'all' ||
    statusFilter !== 'all' ||
    searchQuery.trim().length > 0;

  const clearFilters = () => {
    setMachineFilter('all');
    setProjectFilter('all');
    setRunnerFilter('all');
    setStatusFilter('all');
    setSearchQuery('');
  };

  return (
    <main className="content runs-page">
      <section className="page-heading">
        <div>
          <p className="eyebrow">Operations</p>
          <h2>Super X Runs</h2>
          <p>
            Read-only telemetry for active, queued, stale, and completed agent or local heavy-slot
            runs across enrolled machines.
          </p>
        </div>
        <span className="updated">Refreshes every 5s</span>
      </section>

      <div className="readonly-ops-notice" role="note">
        <strong>Read-only Operations view (v1)</strong>
        <span>
          Inspect live run status, heavy-slot occupancy, and linked projects, tickets, or PRs.
          Launching, cancelling, or restarting runs from the web UI is disabled in v1.
        </span>
      </div>

      {state.status === 'loading' ? <div className="state-panel">Loading runs…</div> : null}

      {state.status === 'error' ? (
        <div className="state-panel state-error" role="alert">
          <strong>Runs API unavailable</strong>
          <span>{state.message ?? 'Run data could not be loaded.'}</span>
        </div>
      ) : null}

      {state.status === 'success' && state.refreshError ? (
        <p className="refresh-status" role="status">
          Showing the last successful runs update. Refresh failed: {state.refreshError}
        </p>
      ) : null}

      {state.status === 'success' ? (
        <>
          <MachineSlotsStrip machines={machines} nowMs={nowMs} />

          <search aria-label="Filter runs" className="runs-filter-bar">
            <div className="runs-filter-field">
              <label htmlFor={`${filterId}-machine`}>Machine</label>
              <select
                id={`${filterId}-machine`}
                name="machine"
                onChange={(e) => setMachineFilter(e.target.value)}
                value={machineFilter}
              >
                <option value="all">All machines</option>
                {filterOptions.machines.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="runs-filter-field">
              <label htmlFor={`${filterId}-project`}>Project</label>
              <select
                id={`${filterId}-project`}
                name="project"
                onChange={(e) => setProjectFilter(e.target.value)}
                value={projectFilter}
              >
                <option value="all">All projects</option>
                {filterOptions.projects.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="runs-filter-field">
              <label htmlFor={`${filterId}-runner`}>Runner</label>
              <select
                id={`${filterId}-runner`}
                name="runner"
                onChange={(e) => setRunnerFilter(e.target.value)}
                value={runnerFilter}
              >
                <option value="all">All runners</option>
                {filterOptions.runners.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="runs-filter-field">
              <label htmlFor={`${filterId}-status`}>Status</label>
              <select
                id={`${filterId}-status`}
                name="status"
                onChange={(e) => setStatusFilter(e.target.value as RunStatus | 'all')}
                value={statusFilter}
              >
                <option value="all">All statuses</option>
                {RUN_STATUS_ORDER.map((statusOption) => (
                  <option key={statusOption} value={statusOption}>
                    {runStatusMeta(statusOption).label}
                  </option>
                ))}
              </select>
            </div>

            <div className="runs-filter-field runs-filter-search">
              <label htmlFor={`${filterId}-search`}>Search</label>
              <input
                autoCapitalize="none"
                autoCorrect="off"
                id={`${filterId}-search`}
                name="q"
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Label, ticket key, model, host…"
                spellCheck={false}
                type="search"
                value={searchQuery}
              />
            </div>

            {hasActiveFilters ? (
              <div className="runs-filter-clear">
                <button
                  className="button button-muted button-sm"
                  onClick={clearFilters}
                  type="button"
                >
                  Clear filters
                </button>
              </div>
            ) : null}
          </search>

          <RunsGroupedSections
            emptyDescription={
              hasActiveFilters
                ? 'Try clearing one or more filters to view all reported runs.'
                : 'Active and recently completed runs from enrolled Sonoran Agents will appear here automatically.'
            }
            emptyTitle={
              hasActiveFilters ? 'No runs match the current filters.' : 'No runs reported yet.'
            }
            nowMs={nowMs}
            onNavigate={onNavigate}
            projectNameById={projectNameById}
            runs={filteredRuns}
          />
        </>
      ) : null}
    </main>
  );
}
