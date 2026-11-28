import { open, readdir, stat } from 'node:fs/promises';
import { join, posix } from 'node:path';

import {
  agentRunSnapshotItemSchema,
  type AgentRunSnapshotItem,
  type RunSlotMode,
  type RunStatus,
} from '@sonoran-hub/contracts';

export const MAX_LIFECYCLE_FILE_BYTES = 256 * 1024;
const MAX_SCANNED_LIFECYCLE_FILES = 200;
const PROVIDER_SEGMENT_PATTERN = /\.\d+\.jsonl$/;
const TICKET_KEY_PATTERN = /\b([A-Z]{2,10}-\d+)\b/;

export type IsPidAliveFn = (pid: number) => boolean;

export interface CollectRunlogRunsOptions {
  readonly runlogDir?: string;
  readonly isPidAlive?: IsPidAliveFn;
  readonly now?: () => Date;
  readonly maxFiles?: number;
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code =
      error !== null && typeof error === 'object' && 'code' in error
        ? (error as { code?: unknown }).code
        : undefined;
    if (code === 'EPERM') return true;
    if (code === 'ESRCH') return false;
    return false;
  }
}

export function sanitizeBoundedText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  let cleaned = '';
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    cleaned += code < 0x20 || code === 0x7f ? ' ' : ch;
  }
  const normalized = cleaned.replace(/\s+/g, ' ').trim();
  if (!normalized) return undefined;
  return normalized.slice(0, maxLength).trim() || undefined;
}

export function sanitizeRunId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const replaced = trimmed.replace(/[^A-Za-z0-9._:@-]+/g, '_').replace(/^[^A-Za-z0-9]+/, '');
  const bounded = replaced.slice(0, 160);
  if (!bounded || !/^[A-Za-z0-9][A-Za-z0-9._:@-]*$/.test(bounded)) return undefined;
  return bounded;
}

export function extractProjectHint(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const normalized = trimmed.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) return undefined;
  const base = posix.basename(normalized).trim();
  if (!base || base === '.' || base === '..') return undefined;
  const cleaned = sanitizeBoundedText(base, 128);
  if (
    !cleaned ||
    cleaned.includes('/') ||
    cleaned.includes('\\') ||
    cleaned === '.' ||
    cleaned === '..'
  ) {
    return undefined;
  }
  return cleaned;
}

export function extractTicketKey(...values: readonly unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const match = TICKET_KEY_PATTERN.exec(value);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

export function normalizeTimestamp(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const parsed = Date.parse(trimmed);
    if (!Number.isFinite(parsed)) return undefined;
    return new Date(parsed).toISOString();
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // Support Unix seconds (< 1e12) or Unix milliseconds (>= 1e12).
    const ms = value < 1e12 ? value * 1_000 : value;
    const date = new Date(ms);
    if (!Number.isFinite(date.getTime())) return undefined;
    return date.toISOString();
  }
  return undefined;
}

export function normalizeSlotMode(value: unknown): RunSlotMode {
  if (value === 'exclusive') return 'exclusive';
  if (value === 'shared' || value === 'normal' || value === true) return 'shared';
  return 'none';
}

export function extractSafePrUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 512) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return trimmed;
  } catch {
    return undefined;
  }
}

export async function readBoundedUtf8File(filePath: string, maxBytes: number): Promise<string> {
  const handle = await open(filePath, 'r');
  try {
    const info = await handle.stat();
    const size = info.size;
    if (size <= 0) return '';
    if (size <= maxBytes) {
      const buffer = Buffer.alloc(size);
      const { bytesRead } = await handle.read(buffer, 0, size, 0);
      return buffer.subarray(0, bytesRead).toString('utf8');
    }
    const half = Math.floor(maxBytes / 2);
    const headBuffer = Buffer.alloc(half);
    const tailBuffer = Buffer.alloc(maxBytes - half);
    const head = await handle.read(headBuffer, 0, headBuffer.length, 0);
    const tail = await handle.read(tailBuffer, 0, tailBuffer.length, size - tailBuffer.length);
    return `${headBuffer.subarray(0, head.bytesRead).toString('utf8')}\n${tailBuffer.subarray(0, tail.bytesRead).toString('utf8')}`;
  } finally {
    await handle.close();
  }
}

interface ParsedLifecycleEvents {
  start?: Record<string, unknown>;
  exit?: Record<string, unknown>;
}

function parseLifecycleJsonl(content: string): ParsedLifecycleEvents {
  const events: ParsedLifecycleEvents = {};
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const record = parsed as Record<string, unknown>;
    const eventType =
      typeof record.type === 'string'
        ? record.type
        : typeof record.event === 'string'
          ? record.event
          : undefined;
    if (eventType === 'orchestrator.start') {
      events.start = record;
    } else if (eventType === 'orchestrator.exit') {
      events.exit = record;
    }
  }
  return events;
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

function parseNonNegativeInt32(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    const rounded = Math.round(value);
    if (rounded >= 0 && rounded <= 2_147_483_647) return rounded;
  }
  return undefined;
}

export async function collectRunlogRuns(
  options: CollectRunlogRunsOptions,
): Promise<AgentRunSnapshotItem[]> {
  if (!options.runlogDir) return [];
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const nowIso = (options.now ?? (() => new Date()))().toISOString();
  const maxFiles = options.maxFiles ?? MAX_SCANNED_LIFECYCLE_FILES;

  let entries;
  try {
    entries = await readdir(options.runlogDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const candidatePaths: { path: string; name: string; mtimeMs: number }[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!entry.name.endsWith('.jsonl')) continue;
    if (PROVIDER_SEGMENT_PATTERN.test(entry.name)) continue;
    const filePath = join(options.runlogDir, entry.name);
    try {
      const info = await stat(filePath);
      candidatePaths.push({ path: filePath, name: entry.name, mtimeMs: info.mtimeMs });
    } catch {
      continue;
    }
  }

  candidatePaths.sort((left, right) => right.mtimeMs - left.mtimeMs);
  const items: AgentRunSnapshotItem[] = [];

  for (const candidate of candidatePaths.slice(0, maxFiles)) {
    let content: string;
    try {
      content = await readBoundedUtf8File(candidate.path, MAX_LIFECYCLE_FILE_BYTES);
    } catch {
      continue;
    }
    const { start, exit } = parseLifecycleJsonl(content);
    if (!start) continue;

    const fallbackId = candidate.name.slice(0, -'.jsonl'.length);
    const runId = sanitizeRunId(start.run_id ?? fallbackId);
    if (!runId) continue;

    const runner = sanitizeBoundedText(start.executor ?? start.runner, 64) ?? 'unknown';
    const kind = sanitizeBoundedText(start.kind, 64) ?? 'agent_run';
    const label =
      sanitizeBoundedText(start.label, 200) ??
      sanitizeBoundedText(start.session_title, 200) ??
      runId;
    const projectHint = extractProjectHint(start.project ?? start.workdir);
    const ticketKey =
      extractTicketKey(start.ticket_key, start.label, start.session_title) ?? undefined;
    const prUrl = extractSafePrUrl(exit?.pr_url ?? start.pr_url);
    const model = sanitizeBoundedText(start.model, 128);
    const slotMode = normalizeSlotMode(start.slot_mode ?? start.slotMode);
    const parentRunId = sanitizeRunId(start.parent ?? start.parent_run_id);
    const startedAt = normalizeTimestamp(start.ts ?? start.started_at);
    const fileMtimeIso = Number.isFinite(candidate.mtimeMs)
      ? new Date(candidate.mtimeMs).toISOString()
      : undefined;

    let status: RunStatus;
    let endedAt: string | undefined;
    let durationMs: number | undefined;
    let exitCode: number | undefined;
    let exitReason: string | undefined;

    if (exit) {
      endedAt = normalizeTimestamp(exit.ts ?? exit.ended_at) ?? fileMtimeIso ?? nowIso;
      exitCode = parseInteger(exit.exit_code);
      const timedOut = exit.timed_out === true;
      durationMs = parseNonNegativeInt32(exit.duration_ms);
      if (durationMs === undefined && startedAt && endedAt) {
        const diff = Date.parse(endedAt) - Date.parse(startedAt);
        if (Number.isFinite(diff) && diff >= 0) {
          durationMs = Math.min(2_147_483_647, Math.round(diff));
        }
      }
      if (timedOut) {
        status = 'timed_out';
        exitReason = sanitizeBoundedText(exit.exit_reason ?? exit.reason, 200) ?? 'timed_out';
      } else if (exitCode === 0) {
        status = 'succeeded';
        exitReason = sanitizeBoundedText(exit.exit_reason ?? exit.reason, 200);
      } else {
        status = 'failed';
        exitReason =
          sanitizeBoundedText(exit.exit_reason ?? exit.reason, 200) ??
          (exitCode !== undefined ? `exit_code_${exitCode}` : 'failed');
      }
    } else {
      const pid = parseInteger(start.pid);
      if (pid !== undefined && pid > 0 && isPidAlive(pid)) {
        status = 'running';
      } else {
        status = 'stopped';
        exitReason = 'process_exited_without_footer';
        endedAt = fileMtimeIso;
      }
    }

    const updatedAt = endedAt ?? fileMtimeIso ?? startedAt ?? nowIso;

    const candidateItem: AgentRunSnapshotItem = {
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
      ...(parentRunId ? { parentRunId } : {}),
    };

    const parsedItem = agentRunSnapshotItemSchema.safeParse(candidateItem);
    if (parsedItem.success) {
      items.push(parsedItem.data);
    }
  }

  return items;
}
