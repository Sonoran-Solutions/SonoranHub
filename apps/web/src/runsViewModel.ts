import type {
  MachineRunRecord,
  RunSlotMode,
  RunStaleReason,
  RunStatus,
  RunsMachineSummary,
  RunsResponse,
} from '@sonoran-hub/contracts';

export const DEFAULT_RUNS_POLL_INTERVAL_MS = 5_000;

export interface RunsState {
  readonly status: 'loading' | 'success' | 'error';
  readonly data?: RunsResponse;
  readonly message?: string;
  readonly refreshing: boolean;
  readonly refreshError?: string;
}

export function initialRunsState(): RunsState {
  return { status: 'loading', refreshing: false };
}

export const RUN_STATUS_ORDER: readonly RunStatus[] = [
  'running',
  'queued',
  'stale',
  'succeeded',
  'failed',
  'timed_out',
  'stopped',
];

export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = [
  'succeeded',
  'failed',
  'timed_out',
  'stopped',
];

const TERMINAL_RUN_STATUS_SET = new Set<RunStatus>(TERMINAL_RUN_STATUSES);

export function isTerminalRunStatus(status: RunStatus): boolean {
  return TERMINAL_RUN_STATUS_SET.has(status);
}

export interface GroupedRuns {
  readonly running: MachineRunRecord[];
  readonly queued: MachineRunRecord[];
  readonly stale: MachineRunRecord[];
  readonly recent: MachineRunRecord[];
}

export function compareRunsByUpdatedDesc(left: MachineRunRecord, right: MachineRunRecord): number {
  const leftMs = Date.parse(left.updatedAt);
  const rightMs = Date.parse(right.updatedAt);
  const leftSafe = Number.isFinite(leftMs) ? leftMs : 0;
  const rightSafe = Number.isFinite(rightMs) ? rightMs : 0;
  return rightSafe - leftSafe || left.id.localeCompare(right.id);
}

export function groupRuns(runs: readonly MachineRunRecord[]): GroupedRuns {
  const running: MachineRunRecord[] = [];
  const queued: MachineRunRecord[] = [];
  const stale: MachineRunRecord[] = [];
  const recent: MachineRunRecord[] = [];

  for (const run of runs) {
    if (run.status === 'running') {
      running.push(run);
    } else if (run.status === 'queued') {
      queued.push(run);
    } else if (run.status === 'stale') {
      stale.push(run);
    } else if (isTerminalRunStatus(run.status)) {
      recent.push(run);
    }
  }

  running.sort(compareRunsByUpdatedDesc);
  queued.sort(compareRunsByUpdatedDesc);
  stale.sort(compareRunsByUpdatedDesc);
  recent.sort(compareRunsByUpdatedDesc);

  return { running, queued, stale, recent };
}

export function formatDurationMs(durationMs: number | null | undefined): string {
  if (durationMs === null || durationMs === undefined || !Number.isFinite(durationMs)) {
    return '—';
  }
  const clamped = Math.max(0, Math.floor(durationMs));
  if (clamped === 0) {
    return '0s';
  }
  if (clamped < 1_000) {
    return '<1s';
  }

  const totalSeconds = Math.floor(clamped / 1_000);
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;

  if (days > 0) {
    return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  }
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  if (minutes > 0) {
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  return `${seconds}s`;
}

export function formatRunDuration(
  run: Pick<MachineRunRecord, 'status' | 'durationMs' | 'startedAt' | 'endedAt'>,
  nowMs = Date.now(),
): string {
  if (run.status === 'running') {
    if (run.startedAt) {
      const startedMs = Date.parse(run.startedAt);
      if (Number.isFinite(startedMs)) {
        return formatDurationMs(Math.max(0, nowMs - startedMs));
      }
    }
    return formatDurationMs(run.durationMs);
  }

  if (run.durationMs !== undefined && Number.isFinite(run.durationMs)) {
    return formatDurationMs(run.durationMs);
  }

  if (run.startedAt && run.endedAt) {
    const startedMs = Date.parse(run.startedAt);
    const endedMs = Date.parse(run.endedAt);
    if (Number.isFinite(startedMs) && Number.isFinite(endedMs)) {
      return formatDurationMs(Math.max(0, endedMs - startedMs));
    }
  }

  return '—';
}

export function formatRunRelativeAge(
  isoString: string | null | undefined,
  nowMs = Date.now(),
): string {
  if (!isoString) {
    return 'Unknown';
  }
  const timestamp = Date.parse(isoString);
  if (Number.isNaN(timestamp)) {
    return 'Invalid date';
  }

  const seconds = Math.max(0, Math.round((nowMs - timestamp) / 1_000));
  if (seconds < 10) {
    return 'just now';
  }
  if (seconds < 60) {
    return `${seconds}s ago`;
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m ago`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${hours}h ago`;
  }
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export interface RunnerBadgeMeta {
  readonly key: string;
  readonly label: string;
  readonly className: string;
}

export function runnerBadge(runner: string): RunnerBadgeMeta {
  const normalized = runner.trim().toLowerCase();
  switch (normalized) {
    case 'codex':
      return { key: 'codex', label: 'Codex', className: 'run-runner-badge run-runner-codex' };
    case 'pi':
      return { key: 'pi', label: 'Pi', className: 'run-runner-badge run-runner-pi' };
    case 'agy':
    case 'antigravity':
      return { key: 'agy', label: 'Agy', className: 'run-runner-badge run-runner-agy' };
    case 'claude':
    case 'claude-code':
    case 'claude_code':
      return { key: 'claude', label: 'Claude', className: 'run-runner-badge run-runner-claude' };
    case 'godot':
      return { key: 'godot', label: 'Godot', className: 'run-runner-badge run-runner-godot' };
    case 'build':
      return { key: 'build', label: 'Build', className: 'run-runner-badge run-runner-build' };
    case 'benchmark':
    case 'bench':
      return {
        key: 'benchmark',
        label: 'Benchmark',
        className: 'run-runner-badge run-runner-benchmark',
      };
    case 'cmd':
    case 'command':
    case 'shell':
      return { key: 'cmd', label: 'Cmd', className: 'run-runner-badge run-runner-cmd' };
    default: {
      const cleaned = runner.trim();
      const label = cleaned ? cleaned[0]!.toUpperCase() + cleaned.slice(1) : 'Unknown';
      return {
        key: normalized || 'unknown',
        label,
        className: 'run-runner-badge run-runner-other',
      };
    }
  }
}

export interface RunStatusMeta {
  readonly status: RunStatus;
  readonly label: string;
  readonly className: string;
}

export function runStatusMeta(status: RunStatus): RunStatusMeta {
  switch (status) {
    case 'running':
      return { status, label: 'Running', className: 'run-status-pill run-status-running' };
    case 'queued':
      return { status, label: 'Queued', className: 'run-status-pill run-status-queued' };
    case 'stale':
      return { status, label: 'Stale', className: 'run-status-pill run-status-stale' };
    case 'succeeded':
      return { status, label: 'Succeeded', className: 'run-status-pill run-status-succeeded' };
    case 'failed':
      return { status, label: 'Failed', className: 'run-status-pill run-status-failed' };
    case 'timed_out':
      return { status, label: 'Timed out', className: 'run-status-pill run-status-timed-out' };
    case 'stopped':
      return { status, label: 'Stopped', className: 'run-status-pill run-status-stopped' };
  }
}

export interface SlotModeBadgeMeta {
  readonly slotMode: Exclude<RunSlotMode, 'none'>;
  readonly label: string;
  readonly className: string;
}

export function slotModeBadge(slotMode: RunSlotMode): SlotModeBadgeMeta | null {
  switch (slotMode) {
    case 'shared':
      return {
        slotMode: 'shared',
        label: 'Shared slot',
        className: 'slot-mode-pill slot-mode-shared',
      };
    case 'exclusive':
      return {
        slotMode: 'exclusive',
        label: 'Exclusive',
        className: 'slot-mode-pill slot-mode-exclusive',
      };
    case 'none':
    default:
      return null;
  }
}

export function staleReasonCopy(
  reason: RunStaleReason | null | undefined,
  machineStatus?: MachineRunRecord['machineStatus'],
): string {
  if (reason === 'machine_offline') {
    return 'Machine offline — status is stale, not failed';
  }
  if (reason === 'machine_stale') {
    return 'Heartbeat delayed — status is stale, not failed';
  }
  if (machineStatus === 'OFFLINE') {
    return 'Machine offline — status is stale, not failed';
  }
  return 'Heartbeat delayed — status is stale, not failed';
}

export interface MachineHeavySlotSummary {
  readonly machineId: string;
  readonly machineName: string;
  readonly machineStatus: RunsMachineSummary['status'];
  readonly lastSeenAt: string;
  readonly hasTelemetry: boolean;
  readonly usedSlots: number;
  readonly totalSlots: number;
  readonly fillPercent: number;
  readonly exclusiveActive: boolean;
  readonly exclusiveWaiting: boolean;
  readonly summaryLabel: string;
}

export function summarizeMachineHeavySlots(machine: RunsMachineSummary): MachineHeavySlotSummary {
  const slots = machine.heavySlots;
  if (!slots) {
    return {
      machineId: machine.id,
      machineName: machine.name,
      machineStatus: machine.status,
      lastSeenAt: machine.lastSeenAt,
      hasTelemetry: false,
      usedSlots: 0,
      totalSlots: 0,
      fillPercent: 0,
      exclusiveActive: false,
      exclusiveWaiting: false,
      summaryLabel: 'Slots: Not reported',
    };
  }

  const totalSlots = Math.max(0, slots.totalSlots);
  const usedSlots = Math.min(Math.max(0, slots.usedSlots), totalSlots);
  const fillPercent = totalSlots > 0 ? Math.round((usedSlots / totalSlots) * 100) : 0;

  return {
    machineId: machine.id,
    machineName: machine.name,
    machineStatus: machine.status,
    lastSeenAt: machine.lastSeenAt,
    hasTelemetry: true,
    usedSlots,
    totalSlots,
    fillPercent,
    exclusiveActive: slots.exclusiveActive,
    exclusiveWaiting: slots.exclusiveWaiting,
    summaryLabel: `Slots: ${usedSlots} / ${totalSlots} shared`,
  };
}

export interface FleetHeavySlotSummary {
  readonly totalMachines: number;
  readonly reportingMachines: number;
  readonly usedSlots: number;
  readonly totalSlots: number;
  readonly exclusiveActiveCount: number;
  readonly exclusiveWaitingCount: number;
  readonly summaryLabel: string;
}

export function summarizeFleetHeavySlots(
  machines: readonly RunsMachineSummary[],
): FleetHeavySlotSummary {
  let reportingMachines = 0;
  let usedSlots = 0;
  let totalSlots = 0;
  let exclusiveActiveCount = 0;
  let exclusiveWaitingCount = 0;

  for (const machine of machines) {
    const summary = summarizeMachineHeavySlots(machine);
    if (!summary.hasTelemetry) continue;
    reportingMachines += 1;
    usedSlots += summary.usedSlots;
    totalSlots += summary.totalSlots;
    if (summary.exclusiveActive) exclusiveActiveCount += 1;
    if (summary.exclusiveWaiting) exclusiveWaitingCount += 1;
  }

  const summaryLabel =
    reportingMachines > 0 ? `${usedSlots} / ${totalSlots} shared` : 'No slot telemetry';

  return {
    totalMachines: machines.length,
    reportingMachines,
    usedSlots,
    totalSlots,
    exclusiveActiveCount,
    exclusiveWaitingCount,
    summaryLabel,
  };
}

export function isSafePrUrl(url: string | null | undefined): boolean {
  if (!url || typeof url !== 'string') {
    return false;
  }
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

export function formatPrLinkLabel(prUrl: string): string {
  try {
    const parsed = new URL(prUrl.trim());
    const match = /\/pull\/(\d+)(?:\/|$)/.exec(parsed.pathname);
    if (match?.[1]) {
      return `PR #${match[1]}`;
    }
  } catch {
    // Fall through to generic label.
  }
  return 'PR';
}

export function formatRunExitSummary(
  run: Pick<MachineRunRecord, 'exitCode' | 'exitReason'>,
): string | null {
  const parts: string[] = [];
  if (run.exitCode !== undefined) {
    parts.push(`Exit ${run.exitCode}`);
  }
  const reason = run.exitReason?.trim();
  if (reason) {
    parts.push(reason.replace(/_/g, ' '));
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

export interface RunsFilterState {
  readonly machineId?: string;
  readonly projectKey?: string;
  readonly runner?: string;
  readonly status?: RunStatus | 'all';
  readonly q?: string;
}

export function resolveRunProjectKey(
  run: Pick<MachineRunRecord, 'projectId' | 'projectHint'>,
): string | null {
  if (run.projectId) {
    return `id:${run.projectId}`;
  }
  if (run.projectHint) {
    return `hint:${run.projectHint.toLowerCase()}`;
  }
  return null;
}

export function filterRuns(
  runs: readonly MachineRunRecord[],
  filters: RunsFilterState = {},
  projectNameById: ReadonlyMap<string, string> = new Map(),
): MachineRunRecord[] {
  const machineId =
    filters.machineId && filters.machineId !== 'all' ? filters.machineId : undefined;
  const projectKey =
    filters.projectKey && filters.projectKey !== 'all' ? filters.projectKey : undefined;
  const runner =
    filters.runner && filters.runner !== 'all' ? filters.runner.trim().toLowerCase() : undefined;
  const status = filters.status && filters.status !== 'all' ? filters.status : undefined;
  const query = filters.q?.trim().toLowerCase() ?? '';

  return runs.filter((run) => {
    if (machineId && run.machineId !== machineId) {
      return false;
    }
    if (projectKey) {
      if (projectKey === '__unlinked__') {
        if (run.projectId || run.projectHint) return false;
      } else if (resolveRunProjectKey(run) !== projectKey) {
        return false;
      }
    }
    if (runner && run.runner.trim().toLowerCase() !== runner) {
      return false;
    }
    if (status && run.status !== status) {
      return false;
    }
    if (query) {
      const resolvedProjectName = run.projectId ? (projectNameById.get(run.projectId) ?? '') : '';
      const haystack = [
        run.label,
        run.runId,
        run.runner,
        runnerBadge(run.runner).label,
        run.kind,
        run.model ?? '',
        run.machineName,
        run.machineId,
        run.projectId ?? '',
        run.projectHint ?? '',
        resolvedProjectName,
        run.ticketKey ?? '',
        run.exitReason ?? '',
      ];
      if (!haystack.some((value) => value.toLowerCase().includes(query))) {
        return false;
      }
    }
    return true;
  });
}

export interface RunSelectOption {
  readonly value: string;
  readonly label: string;
}

export interface RunFilterOptions {
  readonly machines: RunSelectOption[];
  readonly projects: RunSelectOption[];
  readonly runners: RunSelectOption[];
}

export function extractRunFilterOptions(
  runs: readonly MachineRunRecord[],
  machines: readonly RunsMachineSummary[],
  projectNameById: ReadonlyMap<string, string> = new Map(),
): RunFilterOptions {
  const machineMap = new Map<string, string>();
  for (const machine of machines) {
    machineMap.set(machine.id, machine.name);
  }
  for (const run of runs) {
    if (!machineMap.has(run.machineId)) {
      machineMap.set(run.machineId, run.machineName);
    }
  }

  const projectMap = new Map<string, string>();
  let hasUnlinked = false;
  const runnerMap = new Map<string, string>();

  for (const run of runs) {
    const key = resolveRunProjectKey(run);
    if (key) {
      if (!projectMap.has(key)) {
        const label = run.projectId
          ? (projectNameById.get(run.projectId) ?? run.projectHint ?? run.projectId)
          : (run.projectHint ?? key);
        projectMap.set(key, label);
      }
    } else {
      hasUnlinked = true;
    }

    const normalizedRunner = run.runner.trim().toLowerCase();
    if (normalizedRunner && !runnerMap.has(normalizedRunner)) {
      runnerMap.set(normalizedRunner, runnerBadge(run.runner).label);
    }
  }

  const machineOptions = [...machineMap.entries()]
    .map(([value, label]) => ({ value, label }))
    .sort((a, b) => a.label.localeCompare(b.label));

  const projectOptions = [...projectMap.entries()]
    .map(([value, label]) => ({ value, label }))
    .sort((a, b) => a.label.localeCompare(b.label));
  if (hasUnlinked) {
    projectOptions.push({ value: '__unlinked__', label: 'Unlinked runs' });
  }

  const runnerOptions = [...runnerMap.entries()]
    .map(([value, label]) => ({ value, label }))
    .sort((a, b) => a.label.localeCompare(b.label));

  return {
    machines: machineOptions,
    projects: projectOptions,
    runners: runnerOptions,
  };
}

export function selectDashboardRecentRuns(
  runs: readonly MachineRunRecord[],
  limit = 3,
): MachineRunRecord[] {
  const grouped = groupRuns(runs);
  return [...grouped.running, ...grouped.stale, ...grouped.queued, ...grouped.recent].slice(
    0,
    Math.max(0, limit),
  );
}
