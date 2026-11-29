import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import {
  agentRunSnapshotItemSchema,
  machineHeavySlotsSchema,
  type AgentRunSnapshotItem,
  type MachineHeavySlots,
  type RunStatus,
} from '@sonoran-hub/contracts';

import {
  defaultIsPidAlive,
  extractProjectHint,
  extractSafePrUrl,
  extractTicketKey,
  isNodeErrorWithCode,
  normalizeSlotMode,
  normalizeTimestamp,
  readBoundedUtf8File,
  sanitizeBoundedText,
  sanitizeExitReason,
  sanitizeMetadataLabel,
  sanitizeRunId,
  type IsPidAliveFn,
} from './runsCollector.js';

export const DEFAULT_HEAVY_SLOTS_COUNT = 3;
const MAX_RECENT_RUN_DIRS = 10;
const RUN_DIR_LOOKBACK_MS = 24 * 60 * 60 * 1_000;
const MAX_ACTIVE_FILE_BYTES = 8 * 1024;
const MAX_RESULT_FILE_BYTES = 64 * 1024;
const SKIP_TASK_DIRS = new Set(['active', 'wt', 'worktrees', '.git']);
const ATTEMPT_DIR_PATTERN = /^attempt-(\d+)$/;

// Active lock line in Linux /proc/locks (blocked waiters contain `->` after `<num>:` and do NOT match).
const ACTIVE_PROC_LOCK_PATTERN =
  /^\d+:\s+(FLOCK|POSIX|OFDLCK|LEASE)\s+\S+\s+(READ|WRITE)\s+\d+\s+([0-9a-fA-F]+):([0-9a-fA-F]+):(\d+)\s+/;

export interface FileDevIno {
  readonly dev: number | bigint;
  readonly ino: number | bigint;
}

export type StatDevInoFn = (filePath: string) => Promise<FileDevIno | null>;
export type ReadProcLocksFn = () => Promise<string | null>;

export interface ProbeHeavySlotsOptions {
  readonly heavyLockPath?: string;
  readonly heavySlotsCount?: number;
  readonly readProcLocks?: ReadProcLocksFn;
  readonly statFile?: StatDevInoFn;
  readonly now?: () => Date;
}

export interface CollectOrchestratorJobsOptions {
  readonly orchestratorRunsDir?: string;
  readonly isPidAlive?: IsPidAliveFn;
  readonly now?: () => Date;
}

export interface CollectOrchestratorJobsResult {
  readonly runs: AgentRunSnapshotItem[];
  readonly complete: boolean;
}

export function linuxDevMajorMinor(dev: number | bigint): { major: number; minor: number } {
  const value = typeof dev === 'bigint' ? dev : BigInt(dev);
  const major = Number(((value >> 8n) & 0xfffn) | ((value >> 32n) & ~0xfffn));
  const minor = Number((value & 0xffn) | ((value >> 12n) & ~0xffn));
  return { major, minor };
}

function inodeKey(major: number, minor: number, ino: bigint): string {
  return `${major}:${minor}:${ino.toString()}`;
}

function statToInodeKey(info: FileDevIno): string {
  const { major, minor } = linuxDevMajorMinor(info.dev);
  const ino = typeof info.ino === 'bigint' ? info.ino : BigInt(info.ino);
  return inodeKey(major, minor, ino);
}

export interface ParsedActiveFlock {
  readonly key: string;
  readonly mode: 'READ' | 'WRITE';
}

export function parseActiveFlockLocks(
  procLocksContent: string,
): Map<string, Set<'READ' | 'WRITE'>> {
  const locks = new Map<string, Set<'READ' | 'WRITE'>>();
  for (const line of procLocksContent.split(/\r?\n/)) {
    const match = ACTIVE_PROC_LOCK_PATTERN.exec(line.trim());
    if (!match) continue;
    const [, lockClass, mode, majorHex, minorHex, inoDec] = match;
    if (lockClass !== 'FLOCK' || !mode || !majorHex || !minorHex || !inoDec) continue;
    const major = Number.parseInt(majorHex, 16);
    const minor = Number.parseInt(minorHex, 16);
    if (!Number.isFinite(major) || !Number.isFinite(minor)) continue;
    let ino: bigint;
    try {
      ino = BigInt(inoDec);
    } catch {
      continue;
    }
    const key = inodeKey(major, minor, ino);
    let modes = locks.get(key);
    if (!modes) {
      modes = new Set();
      locks.set(key, modes);
    }
    modes.add(mode as 'READ' | 'WRITE');
  }
  return locks;
}

async function defaultReadProcLocks(): Promise<string | null> {
  try {
    return await readFile('/proc/locks', 'utf8');
  } catch {
    return null;
  }
}

async function defaultStatDevIno(filePath: string): Promise<FileDevIno | null> {
  try {
    const info = await stat(filePath, { bigint: true });
    return { dev: info.dev, ino: info.ino };
  } catch {
    return null;
  }
}

/**
 * Read-only heavy-slot probe. NEVER opens or acquires flock locks; stats lock
 * files and matches their (dev, ino) pairs against Linux /proc/locks.
 */
export async function probeHeavySlots(
  options: ProbeHeavySlotsOptions,
): Promise<MachineHeavySlots | undefined> {
  if (!options.heavyLockPath) return undefined;
  const readProcLocks = options.readProcLocks ?? defaultReadProcLocks;
  const statFile = options.statFile ?? defaultStatDevIno;
  const now = options.now ?? (() => new Date());
  const totalSlots = Math.min(
    64,
    Math.max(0, Math.trunc(options.heavySlotsCount ?? DEFAULT_HEAVY_SLOTS_COUNT)),
  );

  const procLocks = await readProcLocks();
  if (procLocks === null) return undefined;
  const activeFlocks = parseActiveFlockLocks(procLocks);

  const mainStat = await statFile(options.heavyLockPath);
  const gateStat = await statFile(`${options.heavyLockPath}.gate`);

  const exclusiveActive =
    mainStat !== null && Boolean(activeFlocks.get(statToInodeKey(mainStat))?.has('WRITE'));
  const gateWriteActive =
    gateStat !== null && Boolean(activeFlocks.get(statToInodeKey(gateStat))?.has('WRITE'));
  const exclusiveWaiting = gateWriteActive && !exclusiveActive;

  let usedSlots = 0;
  for (let index = 0; index < totalSlots; index += 1) {
    const slotStat = await statFile(`${options.heavyLockPath}.slot${index}`);
    if (slotStat === null) continue;
    const modes = activeFlocks.get(statToInodeKey(slotStat));
    if (modes && modes.size > 0) {
      usedSlots += 1;
    }
  }

  return machineHeavySlotsSchema.parse({
    totalSlots,
    usedSlots: Math.min(totalSlots, usedSlots),
    exclusiveActive,
    exclusiveWaiting,
    capturedAt: now().toISOString(),
  });
}

function parseJsonObject(content: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(content);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Not JSON.
  }
  return undefined;
}

function parseActivePidFile(content: string): {
  pid?: number;
  metadata?: Record<string, unknown>;
} {
  const trimmed = content.trim();
  if (!trimmed) return {};
  if (/^\d+$/.test(trimmed)) {
    const pid = Number(trimmed);
    return Number.isInteger(pid) && pid > 0 ? { pid } : {};
  }
  const json = parseJsonObject(trimmed);
  if (json) {
    const rawPid = json.pid;
    const pid =
      typeof rawPid === 'number' && Number.isInteger(rawPid) && rawPid > 0
        ? rawPid
        : typeof rawPid === 'string' && /^\d+$/.test(rawPid.trim())
          ? Number(rawPid.trim())
          : undefined;
    return { pid, metadata: json };
  }
  const meta: Record<string, unknown> = {};
  for (const line of trimmed.split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq > 0) {
      const key = line.slice(0, eq).trim();
      const val = line.slice(eq + 1).trim();
      if (key && val) meta[key] = val;
    }
  }
  const pidMatch = /(?:^|\s)pid=(\d+)(?:\s|$)/i.exec(trimmed) ?? /^(\d+)\b/.exec(trimmed);
  const pid = pidMatch?.[1] ? Number(pidMatch[1]) : undefined;
  return {
    pid: pid !== undefined && Number.isInteger(pid) && pid > 0 ? pid : undefined,
    metadata: Object.keys(meta).length > 0 ? meta : undefined,
  };
}

function parseInteger(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isInteger(parsed) && Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function mapExplicitStatus(
  record: Record<string, unknown>,
  isPidAlive: IsPidAliveFn,
): { status: RunStatus; impliedExitReason?: string } | undefined {
  const rawStatusValue = record.execution_status ?? record.executionStatus ?? record.status;
  const raw = typeof rawStatusValue === 'string' ? rawStatusValue.trim().toLowerCase() : undefined;
  if (raw) {
    if (raw === 'queued') return { status: 'queued' };
    if (raw === 'running' || raw === 'in_progress') {
      const pid = parseInteger(record.pid);
      if (pid !== undefined && pid > 0 && !isPidAlive(pid)) {
        return { status: 'stopped', impliedExitReason: 'process_exited_without_footer' };
      }
      return { status: 'running' };
    }
    if (
      raw === 'succeeded' ||
      raw === 'success' ||
      raw === 'passed' ||
      raw === 'ok' ||
      raw === 'completed'
    ) {
      return { status: 'succeeded' };
    }
    if (raw === 'timed_out' || raw === 'timeout') {
      return { status: 'timed_out', impliedExitReason: 'timed_out' };
    }
    if (
      raw === 'stopped' ||
      raw === 'cancelled' ||
      raw === 'canceled' ||
      raw === 'killed' ||
      raw === 'aborted' ||
      raw === 'interrupted'
    ) {
      return { status: 'stopped' };
    }
    if (raw === 'no_cases') {
      return { status: 'failed', impliedExitReason: 'no_cases' };
    }
    if (
      raw === 'failed' ||
      raw === 'fail' ||
      raw === 'error' ||
      raw === 'crashed' ||
      raw === 'invalid_selection' ||
      raw === 'output_flood' ||
      raw === 'low_disk'
    ) {
      return {
        status: 'failed',
        ...(raw === 'invalid_selection' || raw === 'output_flood' || raw === 'low_disk'
          ? { impliedExitReason: raw }
          : {}),
      };
    }
    if (raw === 'stale') {
      return { status: 'stale' };
    }
  }
  if (record.timed_out === true) return { status: 'timed_out', impliedExitReason: 'timed_out' };
  const rc = parseInteger(record.rc ?? record.exit_code ?? record.exitCode);
  if (rc !== undefined) {
    return { status: rc === 0 ? 'succeeded' : 'failed' };
  }
  return undefined;
}

function extractDurationMs(record: Record<string, unknown>): number | undefined {
  if (
    typeof record.duration_ms === 'number' &&
    Number.isFinite(record.duration_ms) &&
    record.duration_ms >= 0
  ) {
    return Math.min(2_147_483_647, Math.round(record.duration_ms));
  }
  if (
    typeof record.durationMs === 'number' &&
    Number.isFinite(record.durationMs) &&
    record.durationMs >= 0
  ) {
    return Math.min(2_147_483_647, Math.round(record.durationMs));
  }
  if (
    typeof record.duration_s === 'number' &&
    Number.isFinite(record.duration_s) &&
    record.duration_s >= 0
  ) {
    return Math.min(2_147_483_647, Math.round(record.duration_s * 1_000));
  }
  return undefined;
}

async function readOptionalJsonFile(filePath: string): Promise<{
  data?: Record<string, unknown>;
  mtimeMs?: number;
  readError?: boolean;
}> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return {};
    const content = await readBoundedUtf8File(filePath, MAX_RESULT_FILE_BYTES);
    const data = parseJsonObject(content);
    return data ? { data, mtimeMs: info.mtimeMs } : {};
  } catch (error) {
    return isNodeErrorWithCode(error, 'ENOENT') ? {} : { readError: true };
  }
}

/**
 * Read-only scan of supervised dispatch.sh / supervise.py runs under orchestratorRunsDir.
 * Inspects up to the newest 10 run directories modified within 24 hours.
 */
export async function collectOrchestratorJobsResult(
  options: CollectOrchestratorJobsOptions,
): Promise<CollectOrchestratorJobsResult> {
  if (!options.orchestratorRunsDir) return { runs: [], complete: true };
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const nowDate = (options.now ?? (() => new Date()))();
  const nowMs = nowDate.getTime();
  const nowIso = nowDate.toISOString();
  const cutoffMs = nowMs - RUN_DIR_LOOKBACK_MS;

  let rootEntries;
  try {
    rootEntries = await readdir(options.orchestratorRunsDir, { withFileTypes: true });
  } catch (error) {
    return {
      runs: [],
      complete: isNodeErrorWithCode(error, 'ENOENT'),
    };
  }

  let complete = true;
  const runDirs: { name: string; path: string; mtimeMs: number }[] = [];
  for (const entry of rootEntries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const dirPath = join(options.orchestratorRunsDir, entry.name);
    try {
      const info = await stat(dirPath);
      if (info.mtimeMs >= cutoffMs) {
        runDirs.push({ name: entry.name, path: dirPath, mtimeMs: info.mtimeMs });
      }
    } catch (error) {
      if (!isNodeErrorWithCode(error, 'ENOENT')) {
        complete = false;
      }
      continue;
    }
  }

  runDirs.sort((left, right) => right.mtimeMs - left.mtimeMs);
  if (runDirs.length > MAX_RECENT_RUN_DIRS) {
    complete = false;
  }
  const items: AgentRunSnapshotItem[] = [];

  for (const runDir of runDirs.slice(0, MAX_RECENT_RUN_DIRS)) {
    const parentRunId = sanitizeRunId(runDir.name);

    // 1. Scan active/* PID files
    const activeDir = join(runDir.path, 'active');
    try {
      const activeEntries = await readdir(activeDir, { withFileTypes: true });
      for (const entry of activeEntries) {
        if (!entry.isFile() || entry.name.startsWith('.')) continue;
        const filePath = join(activeDir, entry.name);
        try {
          const info = await stat(filePath);
          const content = await readBoundedUtf8File(filePath, MAX_ACTIVE_FILE_BYTES);
          const { pid, metadata } = parseActivePidFile(content);
          if (pid === undefined || !isPidAlive(pid)) continue;

          const baseName = entry.name.replace(/\.(pid|json)$/i, '');
          const runId = sanitizeRunId(metadata?.run_id ?? `${runDir.name}:${baseName}`);
          if (!runId) continue;

          const label =
            sanitizeMetadataLabel(metadata?.label, 200) ??
            sanitizeMetadataLabel(baseName, 200) ??
            runId;
          const runner =
            sanitizeBoundedText(metadata?.executor ?? metadata?.runner, 64) ?? 'orchestrator';
          const projectHint = extractProjectHint(metadata?.project ?? metadata?.workdir);
          const ticketKey = extractTicketKey(metadata?.ticket_key, metadata?.ticketKey, label);
          const prUrl = extractSafePrUrl(metadata?.pr_url ?? metadata?.prUrl);
          const model = sanitizeBoundedText(metadata?.model, 128);
          const slotMode = normalizeSlotMode(
            metadata?.slot_mode ?? metadata?.slotMode ?? metadata?.heavy_slot,
          );
          const mtimeIso = new Date(info.mtimeMs).toISOString();
          const startedAt =
            normalizeTimestamp(metadata?.started_at ?? metadata?.startedAt) ?? mtimeIso;
          const updatedAt = mtimeIso || nowIso;

          const parsed = agentRunSnapshotItemSchema.safeParse({
            runId,
            runner,
            kind: 'orchestrator_job',
            label,
            ...(projectHint ? { projectHint } : {}),
            ...(ticketKey ? { ticketKey } : {}),
            ...(prUrl ? { prUrl } : {}),
            ...(model ? { model } : {}),
            slotMode,
            status: 'running',
            startedAt,
            updatedAt,
            ...(parentRunId && parentRunId !== runId ? { parentRunId } : {}),
          });
          if (parsed.success) items.push(parsed.data);
        } catch (error) {
          if (!isNodeErrorWithCode(error, 'ENOENT')) {
            complete = false;
          }
          continue;
        }
      }
    } catch (error) {
      if (!isNodeErrorWithCode(error, 'ENOENT')) {
        complete = false;
      }
    }

    // 2. Scan <task>/attempt-<n>/result.json and sup.json
    let taskEntries;
    try {
      taskEntries = await readdir(runDir.path, { withFileTypes: true });
    } catch (error) {
      if (!isNodeErrorWithCode(error, 'ENOENT')) {
        complete = false;
      }
      continue;
    }

    for (const taskEntry of taskEntries) {
      if (
        !taskEntry.isDirectory() ||
        taskEntry.name.startsWith('.') ||
        SKIP_TASK_DIRS.has(taskEntry.name)
      ) {
        continue;
      }
      const taskPath = join(runDir.path, taskEntry.name);
      let attemptEntries;
      try {
        attemptEntries = await readdir(taskPath, { withFileTypes: true });
      } catch (error) {
        if (!isNodeErrorWithCode(error, 'ENOENT')) {
          complete = false;
        }
        continue;
      }

      const attempts = attemptEntries
        .filter((entry) => entry.isDirectory() && ATTEMPT_DIR_PATTERN.test(entry.name))
        .map((entry) => ({
          name: entry.name,
          num: Number(ATTEMPT_DIR_PATTERN.exec(entry.name)![1]),
          path: join(taskPath, entry.name),
        }))
        .sort((left, right) => right.num - left.num);

      if (attempts.length > 5) {
        complete = false;
      }

      for (const attempt of attempts.slice(0, 5)) {
        const resultFile = await readOptionalJsonFile(join(attempt.path, 'result.json'));
        const supFile = await readOptionalJsonFile(join(attempt.path, 'sup.json'));
        if (resultFile.readError || supFile.readError) {
          complete = false;
        }
        if (!resultFile.data && !supFile.data) continue;

        const merged: Record<string, unknown> = {
          ...(supFile.data ?? {}),
          ...(resultFile.data ?? {}),
        };
        const statusSource =
          resultFile.data &&
          (resultFile.data.execution_status !== undefined ||
            resultFile.data.executionStatus !== undefined ||
            resultFile.data.status !== undefined ||
            resultFile.data.timed_out !== undefined ||
            resultFile.data.rc !== undefined ||
            resultFile.data.exit_code !== undefined ||
            resultFile.data.exitCode !== undefined)
            ? { ...merged, status: resultFile.data.status }
            : merged;
        const mapped = mapExplicitStatus(statusSource, isPidAlive);
        if (!mapped) continue;
        const { status } = mapped;

        const runId = sanitizeRunId(
          merged.run_id ?? merged.runId ?? `${runDir.name}:${taskEntry.name}:${attempt.name}`,
        );
        if (!runId) continue;

        const runner = sanitizeBoundedText(merged.executor ?? merged.runner, 64) ?? 'orchestrator';
        const kind = sanitizeBoundedText(merged.kind, 64) ?? 'orchestrator_job';
        const label =
          sanitizeMetadataLabel(merged.label, 200) ??
          sanitizeMetadataLabel(taskEntry.name, 200) ??
          runId;
        const projectHint = extractProjectHint(merged.project ?? merged.repo ?? merged.workdir);
        const ticketKey = extractTicketKey(merged.ticket_key, merged.ticketKey, label);
        const prUrl = extractSafePrUrl(merged.pr_url ?? merged.prUrl);
        const model = sanitizeBoundedText(merged.model, 128);
        const slotMode = normalizeSlotMode(
          merged.slot_mode ?? merged.slotMode ?? merged.heavy_slot,
        );
        const exitCode = parseInteger(merged.rc ?? merged.exit_code ?? merged.exitCode);
        const rawReason = sanitizeExitReason(
          merged.failure_class ?? merged.stop_reason ?? merged.exit_reason ?? merged.exitReason,
          200,
        );
        const exitReason =
          rawReason ??
          mapped.impliedExitReason ??
          (status === 'failed' && exitCode !== undefined ? `exit_code_${exitCode}` : undefined);
        const durationMs = extractDurationMs(merged);

        const latestMtimeMs = Math.max(resultFile.mtimeMs ?? 0, supFile.mtimeMs ?? 0);
        const fileMtimeIso = latestMtimeMs > 0 ? new Date(latestMtimeMs).toISOString() : undefined;
        const startedAt = normalizeTimestamp(merged.started_at ?? merged.startedAt);
        const isTerminal =
          status === 'succeeded' ||
          status === 'failed' ||
          status === 'timed_out' ||
          status === 'stopped';
        const endedAt =
          normalizeTimestamp(merged.ended_at ?? merged.endedAt ?? merged.finished_at) ??
          (isTerminal ? fileMtimeIso : undefined);
        const updatedAt =
          normalizeTimestamp(merged.updated_at ?? merged.updatedAt) ??
          endedAt ??
          fileMtimeIso ??
          startedAt ??
          nowIso;
        const resolvedParent = sanitizeRunId(merged.parent_run_id ?? merged.parent) ?? parentRunId;

        const parsed = agentRunSnapshotItemSchema.safeParse({
          runId,
          runner,
          kind,
          label,
          ...(projectHint ? { projectHint } : {}),
          ...(ticketKey ? { ticketKey } : {}),
          ...(prUrl ? { prUrl } : {}),
          ...(model ? { model } : {}),
          slotMode,
          status,
          ...(startedAt ? { startedAt } : {}),
          updatedAt,
          ...(endedAt ? { endedAt } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(exitReason ? { exitReason } : {}),
          ...(resolvedParent && resolvedParent !== runId ? { parentRunId: resolvedParent } : {}),
        });
        if (parsed.success) items.push(parsed.data);
      }
    }
  }

  return { runs: items, complete };
}

export async function collectOrchestratorJobs(
  options: CollectOrchestratorJobsOptions,
): Promise<AgentRunSnapshotItem[]> {
  const result = await collectOrchestratorJobsResult(options);
  return result.runs;
}
