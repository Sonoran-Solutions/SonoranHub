import type { Pool } from 'pg';

import type { StructuredLogger } from '@sonoran-hub/config';
import {
  RUNS_LIST_DEFAULT_LIMIT,
  RUNS_LIST_MAX_LIMIT,
  type RunSlotMode,
  type RunStatus,
} from '@sonoran-hub/contracts';

import { inTransaction } from './postgres.js';

export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = [
  'succeeded',
  'failed',
  'timed_out',
  'stopped',
];
const TERMINAL_RUN_STATUS_SET = new Set<RunStatus>(TERMINAL_RUN_STATUSES);

export const DEFAULT_RUN_RETENTION_DAYS = 14;
export const MIN_RUN_RETENTION_DAYS = 1;
export const MAX_RUN_RETENTION_DAYS = 365;
export const DEFAULT_RUN_RETENTION_INTERVAL_MS = 3_600_000; // 1 hour

export interface PersistedMachineRun {
  readonly id: string;
  readonly runId: string;
  readonly machineId: string;
  readonly runner: string;
  readonly kind: string;
  readonly label: string;
  readonly projectId: string | null;
  readonly projectHint?: string;
  readonly ticketId: string | null;
  readonly ticketKey?: string;
  readonly prUrl?: string;
  readonly model?: string;
  readonly slotMode: RunSlotMode;
  readonly status: RunStatus;
  readonly startedAt?: string;
  readonly updatedAt: string;
  readonly endedAt?: string;
  readonly durationMs?: number;
  readonly exitCode?: number;
  readonly exitReason?: string;
  readonly parentRunId?: string;
}

export type UpsertMachineRunInput = Omit<PersistedMachineRun, 'id' | 'machineId'>;

export interface RunListFilter {
  readonly machineId?: string;
  readonly projectId?: string;
  readonly ticketId?: string;
  readonly status?: RunStatus;
  readonly statuses?: readonly RunStatus[];
  readonly runner?: string;
  readonly limit?: number;
}

export interface UpsertMachineRunsOptions {
  readonly nowIso?: string;
  readonly complete?: boolean;
}

export interface RunStore {
  upsertMachineRuns(
    machineId: string,
    runs: readonly UpsertMachineRunInput[],
    options?: UpsertMachineRunsOptions,
  ): Promise<void>;
  listRuns(filter?: RunListFilter): Promise<readonly PersistedMachineRun[]>;
  pruneTerminalRunsBefore(cutoffIso: string): Promise<number>;
}

export function buildMachineRunRecordId(machineId: string, runId: string): string {
  return `${encodeURIComponent(machineId)}:${encodeURIComponent(runId)}`;
}

export function extractRunIdFromRecordId(machineId: string, recordId: string): string {
  const encodedPrefix = `${encodeURIComponent(machineId)}:`;
  if (recordId.startsWith(encodedPrefix)) {
    const encodedRunId = recordId.slice(encodedPrefix.length);
    try {
      return decodeURIComponent(encodedRunId);
    } catch {
      return encodedRunId;
    }
  }
  const legacyPrefix = `${machineId}:`;
  return recordId.startsWith(legacyPrefix) ? recordId.slice(legacyPrefix.length) : recordId;
}

function normalizeLimit(limit: number | undefined): number | undefined {
  if (limit === undefined) return RUNS_LIST_DEFAULT_LIMIT;
  if (!Number.isFinite(limit) || limit <= 0) return RUNS_LIST_DEFAULT_LIMIT;
  return Math.min(RUNS_LIST_MAX_LIMIT, Math.trunc(limit));
}

export class InMemoryRunStore implements RunStore {
  private readonly runs = new Map<string, PersistedMachineRun>();

  async upsertMachineRuns(
    machineId: string,
    runs: readonly UpsertMachineRunInput[],
    options: UpsertMachineRunsOptions = {},
  ): Promise<void> {
    const nowIso = options.nowIso ?? new Date().toISOString();
    const complete = options.complete ?? true;
    const reportedIds = new Set<string>();

    for (const run of runs) {
      const id = buildMachineRunRecordId(machineId, run.runId);
      reportedIds.add(id);
      this.runs.set(id, {
        ...run,
        id,
        machineId,
      });
    }

    if (complete) {
      for (const [id, existing] of this.runs.entries()) {
        if (
          existing.machineId === machineId &&
          (existing.status === 'running' || existing.status === 'queued') &&
          !reportedIds.has(id)
        ) {
          this.runs.set(id, {
            ...existing,
            status: 'stopped',
            endedAt: existing.endedAt ?? nowIso,
            updatedAt: nowIso,
            exitReason: existing.exitReason ?? 'not_reported_in_snapshot',
          });
        }
      }
    }
  }

  async listRuns(filter: RunListFilter = {}): Promise<readonly PersistedMachineRun[]> {
    const filtered = [...this.runs.values()].filter((run) => {
      if (filter.machineId !== undefined && run.machineId !== filter.machineId) return false;
      if (filter.projectId !== undefined && run.projectId !== filter.projectId) return false;
      if (filter.ticketId !== undefined && run.ticketId !== filter.ticketId) return false;
      if (filter.status !== undefined && run.status !== filter.status) return false;
      if (filter.statuses !== undefined && !filter.statuses.includes(run.status)) return false;
      if (filter.runner !== undefined && run.runner !== filter.runner) return false;
      return true;
    });
    filtered.sort(
      (left, right) =>
        Date.parse(right.updatedAt) - Date.parse(left.updatedAt) || left.id.localeCompare(right.id),
    );
    const limit = normalizeLimit(filter.limit);
    return limit === undefined ? filtered : filtered.slice(0, limit);
  }

  async pruneTerminalRunsBefore(cutoffIso: string): Promise<number> {
    const cutoffMs = Date.parse(cutoffIso);
    if (!Number.isFinite(cutoffMs)) return 0;
    let deleted = 0;
    for (const [id, run] of this.runs.entries()) {
      if (!TERMINAL_RUN_STATUS_SET.has(run.status)) continue;
      const terminalTimestamp = Date.parse(run.endedAt ?? run.updatedAt);
      if (Number.isFinite(terminalTimestamp) && terminalTimestamp < cutoffMs) {
        this.runs.delete(id);
        deleted += 1;
      }
    }
    return deleted;
  }
}

interface MachineRunRow {
  id: string;
  machine_id: string;
  runner: string;
  kind: string;
  label: string;
  project_id: string | null;
  project_hint: string | null;
  ticket_id: string | null;
  ticket_key: string | null;
  pr_url: string | null;
  model: string | null;
  slot_mode: RunSlotMode;
  status: RunStatus;
  started_at: Date | string | null;
  updated_at: Date | string;
  ended_at: Date | string | null;
  duration_ms: number | null;
  exit_code: number | null;
  exit_reason: string | null;
  parent_run_id: string | null;
}

function mapMachineRunRow(row: MachineRunRow): PersistedMachineRun {
  return {
    id: row.id,
    runId: extractRunIdFromRecordId(row.machine_id, row.id),
    machineId: row.machine_id,
    runner: row.runner,
    kind: row.kind,
    label: row.label,
    projectId: row.project_id,
    ...(row.project_hint !== null ? { projectHint: row.project_hint } : {}),
    ticketId: row.ticket_id,
    ...(row.ticket_key !== null ? { ticketKey: row.ticket_key } : {}),
    ...(row.pr_url !== null ? { prUrl: row.pr_url } : {}),
    ...(row.model !== null ? { model: row.model } : {}),
    slotMode: row.slot_mode,
    status: row.status,
    ...(row.started_at !== null ? { startedAt: new Date(row.started_at).toISOString() } : {}),
    updatedAt: new Date(row.updated_at).toISOString(),
    ...(row.ended_at !== null ? { endedAt: new Date(row.ended_at).toISOString() } : {}),
    ...(row.duration_ms !== null ? { durationMs: row.duration_ms } : {}),
    ...(row.exit_code !== null ? { exitCode: row.exit_code } : {}),
    ...(row.exit_reason !== null ? { exitReason: row.exit_reason } : {}),
    ...(row.parent_run_id !== null ? { parentRunId: row.parent_run_id } : {}),
  };
}

export class PostgresRunStore implements RunStore {
  constructor(private readonly pool: Pool) {}

  async upsertMachineRuns(
    machineId: string,
    runs: readonly UpsertMachineRunInput[],
    options: UpsertMachineRunsOptions = {},
  ): Promise<void> {
    const nowIso = options.nowIso ?? new Date().toISOString();
    const complete = options.complete ?? true;
    await inTransaction(this.pool, async (client) => {
      const reportedIds: string[] = [];
      for (const run of runs) {
        const id = buildMachineRunRecordId(machineId, run.runId);
        reportedIds.push(id);
        await client.query(
          `INSERT INTO machine_runs (
             id, machine_id, runner, kind, label,
             project_id, project_hint, ticket_id, ticket_key,
             pr_url, model, slot_mode, status,
             started_at, updated_at, ended_at,
             duration_ms, exit_code, exit_reason, parent_run_id
           )
           VALUES (
             $1, $2, $3, $4, $5,
             $6, $7, $8, $9,
             $10, $11, $12, $13,
             $14::timestamptz, $15::timestamptz, $16::timestamptz,
             $17, $18, $19, $20
           )
           ON CONFLICT (id) DO UPDATE SET
             runner = EXCLUDED.runner,
             kind = EXCLUDED.kind,
             label = EXCLUDED.label,
             project_id = EXCLUDED.project_id,
             project_hint = EXCLUDED.project_hint,
             ticket_id = EXCLUDED.ticket_id,
             ticket_key = EXCLUDED.ticket_key,
             pr_url = EXCLUDED.pr_url,
             model = EXCLUDED.model,
             slot_mode = EXCLUDED.slot_mode,
             status = EXCLUDED.status,
             started_at = COALESCE(EXCLUDED.started_at, machine_runs.started_at),
             updated_at = EXCLUDED.updated_at,
             ended_at = EXCLUDED.ended_at,
             duration_ms = EXCLUDED.duration_ms,
             exit_code = EXCLUDED.exit_code,
             exit_reason = EXCLUDED.exit_reason,
             parent_run_id = EXCLUDED.parent_run_id
           WHERE machine_runs.machine_id = EXCLUDED.machine_id`,
          [
            id,
            machineId,
            run.runner,
            run.kind,
            run.label,
            run.projectId,
            run.projectHint ?? null,
            run.ticketId,
            run.ticketKey ?? null,
            run.prUrl ?? null,
            run.model ?? null,
            run.slotMode,
            run.status,
            run.startedAt ?? null,
            run.updatedAt,
            run.endedAt ?? null,
            run.durationMs ?? null,
            run.exitCode ?? null,
            run.exitReason ?? null,
            run.parentRunId ?? null,
          ],
        );
      }

      if (complete) {
        if (reportedIds.length === 0) {
          await client.query(
            `UPDATE machine_runs
               SET status = 'stopped',
                   ended_at = COALESCE(ended_at, $2::timestamptz),
                   updated_at = $2::timestamptz,
                   exit_reason = COALESCE(exit_reason, 'not_reported_in_snapshot')
             WHERE machine_id = $1
               AND status IN ('running', 'queued')`,
            [machineId, nowIso],
          );
        } else {
          await client.query(
            `UPDATE machine_runs
               SET status = 'stopped',
                   ended_at = COALESCE(ended_at, $2::timestamptz),
                   updated_at = $2::timestamptz,
                   exit_reason = COALESCE(exit_reason, 'not_reported_in_snapshot')
             WHERE machine_id = $1
               AND status IN ('running', 'queued')
               AND NOT (id = ANY($3::text[]))`,
            [machineId, nowIso, reportedIds],
          );
        }
      }
    });
  }

  async listRuns(filter: RunListFilter = {}): Promise<readonly PersistedMachineRun[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filter.machineId !== undefined) {
      params.push(filter.machineId);
      conditions.push(`machine_id = $${params.length}`);
    }
    if (filter.projectId !== undefined) {
      params.push(filter.projectId);
      conditions.push(`project_id = $${params.length}`);
    }
    if (filter.ticketId !== undefined) {
      params.push(filter.ticketId);
      conditions.push(`ticket_id = $${params.length}`);
    }
    if (filter.status !== undefined) {
      params.push(filter.status);
      conditions.push(`status = $${params.length}`);
    }
    if (filter.statuses !== undefined) {
      if (filter.statuses.length === 0) return [];
      params.push([...filter.statuses]);
      conditions.push(`status = ANY($${params.length}::text[])`);
    }
    if (filter.runner !== undefined) {
      params.push(filter.runner);
      conditions.push(`runner = $${params.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = normalizeLimit(filter.limit);
    let limitClause = '';
    if (limit !== undefined) {
      params.push(limit);
      limitClause = `LIMIT $${params.length}`;
    }

    const result = await this.pool.query<MachineRunRow>(
      `SELECT id, machine_id, runner, kind, label,
              project_id, project_hint, ticket_id, ticket_key,
              pr_url, model, slot_mode, status,
              started_at, updated_at, ended_at,
              duration_ms, exit_code, exit_reason, parent_run_id
       FROM machine_runs
       ${whereClause}
       ORDER BY updated_at DESC, id ASC
       ${limitClause}`,
      params,
    );
    return result.rows.map(mapMachineRunRow);
  }

  async pruneTerminalRunsBefore(cutoffIso: string): Promise<number> {
    const result = await this.pool.query(
      `DELETE FROM machine_runs
       WHERE status IN ('succeeded', 'failed', 'timed_out', 'stopped')
         AND COALESCE(ended_at, updated_at) < $1::timestamptz`,
      [cutoffIso],
    );
    return result.rowCount ?? 0;
  }
}

export interface RunRetentionManagerOptions {
  readonly store: RunStore;
  readonly retentionDays?: number;
  readonly intervalMs?: number;
  readonly now?: () => Date;
  readonly logger?: StructuredLogger;
}

export interface RunRetentionManager {
  start(): Promise<void>;
  stop(): void;
  runCleanup(): Promise<number>;
}

export function parseRunRetentionDays(value: string | undefined): number {
  if (value === undefined || value.trim() === '') {
    return DEFAULT_RUN_RETENTION_DAYS;
  }
  const trimmed = value.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(
      `SONORAN_RUNS_RETENTION_DAYS must be an integer between ${MIN_RUN_RETENTION_DAYS} and ${MAX_RUN_RETENTION_DAYS}`,
    );
  }
  const parsed = Number(trimmed);
  if (
    !Number.isFinite(parsed) ||
    !Number.isInteger(parsed) ||
    parsed < MIN_RUN_RETENTION_DAYS ||
    parsed > MAX_RUN_RETENTION_DAYS
  ) {
    throw new Error(
      `SONORAN_RUNS_RETENTION_DAYS must be an integer between ${MIN_RUN_RETENTION_DAYS} and ${MAX_RUN_RETENTION_DAYS}`,
    );
  }
  return parsed;
}

export function createRunRetentionManager(
  options: RunRetentionManagerOptions,
): RunRetentionManager {
  const retentionDays = options.retentionDays ?? DEFAULT_RUN_RETENTION_DAYS;
  const intervalMs = options.intervalMs ?? DEFAULT_RUN_RETENTION_INTERVAL_MS;
  const getNow = options.now ?? (() => new Date());
  let timer: ReturnType<typeof setInterval> | undefined;

  const runCleanup = async (): Promise<number> => {
    const cutoff = new Date(
      getNow().getTime() - retentionDays * 24 * 60 * 60 * 1_000,
    ).toISOString();
    try {
      const deletedCount = await options.store.pruneTerminalRunsBefore(cutoff);
      if (deletedCount > 0) {
        options.logger?.info('runs.retention_cleanup', {
          metadata: { deletedCount, retentionDays },
        });
      }
      return deletedCount;
    } catch (error) {
      options.logger?.error('runs.retention_cleanup_failed', {
        metadata: { error: error instanceof Error ? error.message : 'Unknown error' },
      });
      return 0;
    }
  };

  return {
    async start() {
      await runCleanup();
      if (intervalMs > 0) {
        timer = setInterval(() => {
          void runCleanup();
        }, intervalMs);
      }
    },
    stop() {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    },
    runCleanup,
  };
}
