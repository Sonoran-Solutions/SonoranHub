import type { MachineRunRecord, RunsMachineSummary } from '@sonoran-hub/contracts';
import { describe, expect, it } from 'vitest';

import {
  extractRunFilterOptions,
  filterRuns,
  formatDurationMs,
  formatPrLinkLabel,
  formatRunDuration,
  formatRunExitSummary,
  formatRunRelativeAge,
  groupRuns,
  isSafePrUrl,
  runStatusMeta,
  runnerBadge,
  selectDashboardRecentRuns,
  slotModeBadge,
  staleReasonCopy,
  summarizeFleetHeavySlots,
  summarizeMachineHeavySlots,
} from './runsViewModel.js';

function makeRun(overrides: Partial<MachineRunRecord> = {}): MachineRunRecord {
  return {
    id: 'super-x:run-1',
    runId: 'run-1',
    machineId: 'super-x',
    machineName: 'Super X',
    machineStatus: 'ONLINE',
    runner: 'codex',
    kind: 'worker',
    label: 'Build web runs view',
    projectId: 'sonoran-hub',
    projectHint: 'sonoran-hub',
    ticketId: '11111111-1111-4111-8111-111111111111',
    ticketKey: 'SON-45',
    prUrl: 'https://github.com/Sonoran-Solutions/SonoranHub/pull/45',
    model: 'gpt-5-codex',
    slotMode: 'shared',
    status: 'running',
    staleReason: null,
    startedAt: '2026-11-28T21:50:00.000Z',
    updatedAt: '2026-11-28T22:00:00.000Z',
    ...overrides,
  };
}

function makeMachine(overrides: Partial<RunsMachineSummary> = {}): RunsMachineSummary {
  return {
    id: 'super-x',
    name: 'Super X',
    status: 'ONLINE',
    lastSeenAt: '2026-11-28T22:00:00.000Z',
    heavySlots: {
      totalSlots: 3,
      usedSlots: 2,
      exclusiveActive: false,
      exclusiveWaiting: false,
      capturedAt: '2026-11-28T22:00:00.000Z',
    },
    ...overrides,
  };
}

describe('Runs View Model Helpers', () => {
  it('groups runs into running, queued, stale, and recent terminal buckets sorted newest first', () => {
    const runs: MachineRunRecord[] = [
      makeRun({
        id: 'super-x:succeeded-old',
        runId: 'succeeded-old',
        status: 'succeeded',
        updatedAt: '2026-11-28T21:00:00.000Z',
      }),
      makeRun({
        id: 'super-x:running-old',
        runId: 'running-old',
        status: 'running',
        updatedAt: '2026-11-28T21:55:00.000Z',
      }),
      makeRun({
        id: 'super-x:queued-1',
        runId: 'queued-1',
        status: 'queued',
        updatedAt: '2026-11-28T21:58:00.000Z',
      }),
      makeRun({
        id: 'super-x:stale-1',
        runId: 'stale-1',
        status: 'stale',
        staleReason: 'machine_offline',
        updatedAt: '2026-11-28T21:40:00.000Z',
      }),
      makeRun({
        id: 'super-x:failed-1',
        runId: 'failed-1',
        status: 'failed',
        updatedAt: '2026-11-28T21:30:00.000Z',
      }),
      makeRun({
        id: 'super-x:timed-out-1',
        runId: 'timed-out-1',
        status: 'timed_out',
        updatedAt: '2026-11-28T21:35:00.000Z',
      }),
      makeRun({
        id: 'super-x:stopped-1',
        runId: 'stopped-1',
        status: 'stopped',
        updatedAt: '2026-11-28T21:45:00.000Z',
      }),
      makeRun({
        id: 'super-x:running-new',
        runId: 'running-new',
        status: 'running',
        updatedAt: '2026-11-28T22:00:00.000Z',
      }),
    ];

    const grouped = groupRuns(runs);
    expect(grouped.running.map((r) => r.runId)).toEqual(['running-new', 'running-old']);
    expect(grouped.queued.map((r) => r.runId)).toEqual(['queued-1']);
    expect(grouped.stale.map((r) => r.runId)).toEqual(['stale-1']);
    expect(grouped.recent.map((r) => r.runId)).toEqual([
      'stopped-1',
      'timed-out-1',
      'failed-1',
      'succeeded-old',
    ]);
  });

  it('formats durations from durationMs, live elapsed startedAt when running, or startedAt/endedAt fallback', () => {
    expect(formatDurationMs(undefined)).toBe('—');
    expect(formatDurationMs(null)).toBe('—');
    expect(formatDurationMs(0)).toBe('0s');
    expect(formatDurationMs(450)).toBe('<1s');
    expect(formatDurationMs(12_400)).toBe('12s');
    expect(formatDurationMs(95_000)).toBe('1m 35s');
    expect(formatDurationMs(120_000)).toBe('2m');
    expect(formatDurationMs(3_660_000)).toBe('1h 1m');
    expect(formatDurationMs(7_200_000)).toBe('2h');
    expect(formatDurationMs(90_000_000)).toBe('1d 1h');

    const nowMs = Date.parse('2026-11-28T22:00:00.000Z');
    expect(
      formatRunDuration(
        {
          status: 'running',
          startedAt: '2026-11-28T21:57:30.000Z',
          durationMs: 1_000,
        },
        nowMs,
      ),
    ).toBe('2m 30s');

    expect(
      formatRunDuration(
        {
          status: 'succeeded',
          startedAt: '2026-11-28T21:50:00.000Z',
          endedAt: '2026-11-28T21:55:00.000Z',
          durationMs: 42_000,
        },
        nowMs,
      ),
    ).toBe('42s');

    expect(
      formatRunDuration(
        {
          status: 'failed',
          startedAt: '2026-11-28T21:50:00.000Z',
          endedAt: '2026-11-28T21:53:10.000Z',
        },
        nowMs,
      ),
    ).toBe('3m 10s');

    expect(formatRunDuration({ status: 'queued' }, nowMs)).toBe('—');
  });

  it('formats relative updated ages deterministically', () => {
    const nowMs = Date.parse('2026-11-28T22:00:00.000Z');
    expect(formatRunRelativeAge(null, nowMs)).toBe('Unknown');
    expect(formatRunRelativeAge(undefined, nowMs)).toBe('Unknown');
    expect(formatRunRelativeAge('not-a-timestamp', nowMs)).toBe('Invalid date');
    expect(formatRunRelativeAge('2026-11-28T21:59:55.000Z', nowMs)).toBe('just now');
    expect(formatRunRelativeAge('2026-11-28T21:59:30.000Z', nowMs)).toBe('30s ago');
    expect(formatRunRelativeAge('2026-11-28T21:48:00.000Z', nowMs)).toBe('12m ago');
    expect(formatRunRelativeAge('2026-11-28T19:00:00.000Z', nowMs)).toBe('3h ago');
    expect(formatRunRelativeAge('2026-11-26T22:00:00.000Z', nowMs)).toBe('2d ago');
  });

  it('maps runner badges for known runners and custom fallback runners', () => {
    expect(runnerBadge('codex')).toMatchObject({ label: 'Codex', key: 'codex' });
    expect(runnerBadge('PI')).toMatchObject({ label: 'Pi', key: 'pi' });
    expect(runnerBadge('agy')).toMatchObject({ label: 'Agy', key: 'agy' });
    expect(runnerBadge('claude')).toMatchObject({ label: 'Claude', key: 'claude' });
    expect(runnerBadge('claude-code')).toMatchObject({ label: 'Claude', key: 'claude' });
    expect(runnerBadge('godot')).toMatchObject({ label: 'Godot', key: 'godot' });
    expect(runnerBadge('build')).toMatchObject({ label: 'Build', key: 'build' });
    expect(runnerBadge('benchmark')).toMatchObject({ label: 'Benchmark', key: 'benchmark' });
    expect(runnerBadge('cmd')).toMatchObject({ label: 'Cmd', key: 'cmd' });
    expect(runnerBadge('orchestrator')).toMatchObject({
      label: 'Orchestrator',
      className: 'run-runner-badge run-runner-other',
    });
  });

  it('maps status badges, slot mode badges (hiding none), and explicit stale reason copy', () => {
    expect(runStatusMeta('running').label).toBe('Running');
    expect(runStatusMeta('queued').label).toBe('Queued');
    expect(runStatusMeta('stale').label).toBe('Stale');
    expect(runStatusMeta('succeeded').label).toBe('Succeeded');
    expect(runStatusMeta('failed').label).toBe('Failed');
    expect(runStatusMeta('timed_out').label).toBe('Timed out');
    expect(runStatusMeta('stopped').label).toBe('Stopped');

    expect(slotModeBadge('shared')).toEqual({
      slotMode: 'shared',
      label: 'Shared slot',
      className: 'slot-mode-pill slot-mode-shared',
    });
    expect(slotModeBadge('exclusive')).toEqual({
      slotMode: 'exclusive',
      label: 'Exclusive',
      className: 'slot-mode-pill slot-mode-exclusive',
    });
    expect(slotModeBadge('none')).toBeNull();

    expect(staleReasonCopy('machine_offline')).toBe(
      'Machine offline — status is stale, not failed',
    );
    expect(staleReasonCopy('machine_stale')).toBe(
      'Heartbeat delayed — status is stale, not failed',
    );
    expect(staleReasonCopy(null, 'OFFLINE')).toBe('Machine offline — status is stale, not failed');
    expect(staleReasonCopy(undefined, 'STALE')).toBe(
      'Heartbeat delayed — status is stale, not failed',
    );
  });

  it('summarizes machine and fleet heavy-slot occupancy accurately', () => {
    const activeMachine = makeMachine({
      heavySlots: {
        totalSlots: 3,
        usedSlots: 2,
        exclusiveActive: true,
        exclusiveWaiting: true,
        capturedAt: '2026-11-28T22:00:00.000Z',
      },
    });
    const noTelemetryMachine = makeMachine({
      id: 'laptop',
      name: 'Field Laptop',
      status: 'OFFLINE',
      heavySlots: null,
    });

    expect(summarizeMachineHeavySlots(activeMachine)).toMatchObject({
      hasTelemetry: true,
      usedSlots: 2,
      totalSlots: 3,
      fillPercent: 67,
      exclusiveActive: true,
      exclusiveWaiting: true,
      summaryLabel: 'Slots: 2 / 3 shared',
    });

    expect(summarizeMachineHeavySlots(noTelemetryMachine)).toMatchObject({
      hasTelemetry: false,
      usedSlots: 0,
      totalSlots: 0,
      fillPercent: 0,
      exclusiveActive: false,
      exclusiveWaiting: false,
      summaryLabel: 'Slots: Not reported',
    });

    expect(summarizeFleetHeavySlots([activeMachine, noTelemetryMachine])).toEqual({
      totalMachines: 2,
      reportingMachines: 1,
      usedSlots: 2,
      totalSlots: 3,
      exclusiveActiveCount: 1,
      exclusiveWaitingCount: 1,
      summaryLabel: '2 / 3 shared',
    });

    expect(summarizeFleetHeavySlots([noTelemetryMachine]).summaryLabel).toBe('No slot telemetry');
  });

  it('validates safe prUrl values (http/https only) and formats PR link labels', () => {
    expect(isSafePrUrl('https://github.com/Sonoran-Solutions/SonoranHub/pull/45')).toBe(true);
    expect(isSafePrUrl('http://localhost:3000/pull/12')).toBe(true);
    expect(isSafePrUrl('javascript:alert(1)')).toBe(false);
    expect(isSafePrUrl('data:text/html,hi')).toBe(false);
    expect(isSafePrUrl('file:///etc/passwd')).toBe(false);
    expect(isSafePrUrl('not-a-url')).toBe(false);
    expect(isSafePrUrl('')).toBe(false);
    expect(isSafePrUrl(null)).toBe(false);
    expect(isSafePrUrl(undefined)).toBe(false);

    expect(formatPrLinkLabel('https://github.com/Sonoran-Solutions/SonoranHub/pull/45')).toBe(
      'PR #45',
    );
    expect(formatPrLinkLabel('https://github.com/Sonoran-Solutions/SonoranHub')).toBe('PR');
  });

  it('formats exit summaries and filters/extracts options cleanly', () => {
    expect(formatRunExitSummary({ exitCode: 0 })).toBe('Exit 0');
    expect(formatRunExitSummary({ exitCode: 124, exitReason: 'wall_timeout' })).toBe(
      'Exit 124 · wall timeout',
    );
    expect(formatRunExitSummary({ exitReason: 'not_reported_in_snapshot' })).toBe(
      'not reported in snapshot',
    );
    expect(formatRunExitSummary({})).toBeNull();

    const runs = [
      makeRun({
        id: 'super-x:1',
        runId: '1',
        runner: 'codex',
        status: 'running',
        projectId: 'sonoran-hub',
        label: 'Implement UI',
      }),
      makeRun({
        id: 'laptop:2',
        runId: '2',
        machineId: 'laptop',
        machineName: 'Laptop',
        runner: 'godot',
        status: 'failed',
        projectId: null,
        projectHint: undefined,
        ticketKey: undefined,
        label: 'Export headless build',
      }),
    ];
    const projectNames = new Map([['sonoran-hub', 'Sonoran Hub']]);

    expect(filterRuns(runs, { machineId: 'laptop' })).toHaveLength(1);
    expect(filterRuns(runs, { projectKey: 'id:sonoran-hub' })).toHaveLength(1);
    expect(filterRuns(runs, { projectKey: '__unlinked__' })).toHaveLength(1);
    expect(filterRuns(runs, { runner: 'GODOT' })).toHaveLength(1);
    expect(filterRuns(runs, { status: 'running' })).toHaveLength(1);
    expect(filterRuns(runs, { q: 'sonoran hub' }, projectNames)).toHaveLength(1);
    expect(filterRuns(runs, { q: 'headless' }, projectNames)).toHaveLength(1);

    const options = extractRunFilterOptions(runs, [makeMachine()], projectNames);
    expect(options.machines).toEqual([
      { value: 'laptop', label: 'Laptop' },
      { value: 'super-x', label: 'Super X' },
    ]);
    expect(options.projects).toEqual([
      { value: 'id:sonoran-hub', label: 'Sonoran Hub' },
      { value: '__unlinked__', label: 'Unlinked runs' },
    ]);
    expect(options.runners).toEqual([
      { value: 'codex', label: 'Codex' },
      { value: 'godot', label: 'Godot' },
    ]);

    expect(selectDashboardRecentRuns(runs, 1).map((r) => r.runId)).toEqual(['1']);
  });
});
