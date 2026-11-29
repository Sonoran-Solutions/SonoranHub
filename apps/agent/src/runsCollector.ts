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
const TICKET_KEY_PATTERN = /\b([A-Z][A-Z0-9]{1,9}-\d+)\b/;
const MAX_RAW_METADATA_INPUT_CHARS = 4096;
const RAW_STREAM_SNIPPET_PREFIX = /^(?:stdout|stderr|traceback\s*\(most recent call last\))\s*:?/i;
const URL_USERINFO_PATTERN = /(https?:\/\/)[^\s/@]+@/gi;
const BEARER_OR_BASIC_PATTERN = /\b(Bearer|Basic)\s+[^\s,;'"]+/gi;
const SENSITIVE_ASSIGNMENT_PATTERN =
  /\b([A-Za-z0-9_.-]*(?:authorization|cookie|token|api[-_]?key|apikey|password|passwd|secret|credential|private[-_]?key))\s*([:=])\s*(?:"[^"]*"|'[^']*'|[^\s,&;'"]+)/gi;
const TOKEN_PREFIX_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9_]{8,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{8,}\b/g,
  /\bAIza[A-Za-z0-9_-]{10,}\b/g,
  /\blin_api_[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g,
];
const UNIX_HOST_PATH_PATTERN =
  /(?<![A-Za-z0-9_:])\/(?:home|Users|media|mnt|tmp|var|etc|opt|root|private|run|srv|proc)(?:\/[^\s,;:()[\]{}'"`<>]+|\/?(?=$|[\s,;:()[\]{}'"`<>]))/g;
const WINDOWS_HOST_PATH_PATTERN = /\b[A-Za-z]:[\\/][^\s,;:()[\]{}'"`<>]*/g;
const TILDE_HOST_PATH_PATTERN = /(?<![A-Za-z0-9_])~\/[^\s,;:()[\]{}'"`<>]*/g;

export type IsPidAliveFn = (pid: number) => boolean;

export interface CollectRunlogRunsOptions {
  readonly runlogDir?: string;
  readonly isPidAlive?: IsPidAliveFn;
  readonly now?: () => Date;
  readonly maxFiles?: number;
}

export interface CollectRunlogRunsResult {
  readonly runs: AgentRunSnapshotItem[];
  readonly complete: boolean;
}

export function isNodeErrorWithCode(error: unknown, code: string): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    (error as { code?: unknown }).code === code
  );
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

export function redactSensitiveText(value: string): string {
  let redacted = value
    .replace(URL_USERINFO_PATTERN, '$1[REDACTED]@')
    .replace(BEARER_OR_BASIC_PATTERN, '$1 [REDACTED]')
    .replace(SENSITIVE_ASSIGNMENT_PATTERN, '$1$2[REDACTED]');
  for (const pattern of TOKEN_PREFIX_PATTERNS) {
    redacted = redacted.replace(pattern, '[REDACTED]');
  }
  return redacted
    .replace(UNIX_HOST_PATH_PATTERN, '[path]')
    .replace(WINDOWS_HOST_PATH_PATTERN, '[path]')
    .replace(TILDE_HOST_PATH_PATTERN, '[path]');
}

export function sanitizeBoundedText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const boundedInput = value.slice(0, MAX_RAW_METADATA_INPUT_CHARS).trim();
  if (!boundedInput) return undefined;
  const firstLine = boundedInput.split(/\r?\n/, 1)[0] ?? '';
  let cleaned = '';
  for (const ch of firstLine) {
    const code = ch.charCodeAt(0);
    cleaned += code < 0x20 || code === 0x7f ? ' ' : ch;
  }
  const redacted = redactSensitiveText(cleaned);
  const normalized = redacted.replace(/\s+/g, ' ').trim();
  if (!normalized) return undefined;
  return normalized.slice(0, maxLength).trim() || undefined;
}

export function sanitizeMetadataLabel(value: unknown, maxLength = 200): string | undefined {
  if (typeof value !== 'string') return undefined;
  const firstLine = value.slice(0, MAX_RAW_METADATA_INPUT_CHARS).trim().split(/\r?\n/, 1)[0] ?? '';
  if (!firstLine || RAW_STREAM_SNIPPET_PREFIX.test(firstLine)) return undefined;
  return sanitizeBoundedText(firstLine, maxLength);
}

export function sanitizeExitReason(value: unknown, maxLength = 200): string | undefined {
  if (typeof value !== 'string') return undefined;
  const firstLine = value.slice(0, MAX_RAW_METADATA_INPUT_CHARS).trim().split(/\r?\n/, 1)[0] ?? '';
  if (!firstLine || RAW_STREAM_SNIPPET_PREFIX.test(firstLine)) return undefined;
  return sanitizeBoundedText(firstLine, maxLength);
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
    const redacted = redactSensitiveText(value.slice(0, MAX_RAW_METADATA_INPUT_CHARS));
    const match = TICKET_KEY_PATTERN.exec(redacted);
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

function containsControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function extractSafePrUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048) return undefined;
  if (containsControlChar(trimmed)) return undefined;
  const rawPath = trimmed.replace(/^https?:\/\/[^/?#]*/i, '').split(/[?#]/, 1)[0] ?? '';
  if (/(?:^|\/)(?:\.\.|%2e%2e)(?:\/|$)/i.test(rawPath)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (!parsed.hostname) return undefined;
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    const pathname = parsed.pathname.replace(/\/+$/, '');
    if (
      !pathname ||
      pathname === '/' ||
      pathname.includes('..') ||
      pathname.toLowerCase().includes('%00')
    ) {
      return undefined;
    }
    const cleaned = `${parsed.origin}${pathname}`;
    if (cleaned.length > 512) return undefined;
    if (redactSensitiveText(cleaned) !== cleaned) return undefined;
    return cleaned;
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

export async function collectRunlogRunsResult(
  options: CollectRunlogRunsOptions,
): Promise<CollectRunlogRunsResult> {
  if (!options.runlogDir) return { runs: [], complete: true };
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const nowIso = (options.now ?? (() => new Date()))().toISOString();
  const maxFiles = options.maxFiles ?? MAX_SCANNED_LIFECYCLE_FILES;

  let entries;
  try {
    entries = await readdir(options.runlogDir, { withFileTypes: true });
  } catch (error) {
    return {
      runs: [],
      complete: isNodeErrorWithCode(error, 'ENOENT'),
    };
  }

  let complete = true;
  const candidatePaths: { path: string; name: string; mtimeMs: number }[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!entry.name.endsWith('.jsonl')) continue;
    if (PROVIDER_SEGMENT_PATTERN.test(entry.name)) continue;
    const filePath = join(options.runlogDir, entry.name);
    try {
      const info = await stat(filePath);
      candidatePaths.push({ path: filePath, name: entry.name, mtimeMs: info.mtimeMs });
    } catch (error) {
      if (!isNodeErrorWithCode(error, 'ENOENT')) {
        complete = false;
      }
      continue;
    }
  }

  candidatePaths.sort((left, right) => right.mtimeMs - left.mtimeMs);
  if (candidatePaths.length > maxFiles) {
    complete = false;
  }
  const items: AgentRunSnapshotItem[] = [];

  for (const candidate of candidatePaths.slice(0, maxFiles)) {
    let content: string;
    try {
      content = await readBoundedUtf8File(candidate.path, MAX_LIFECYCLE_FILE_BYTES);
    } catch (error) {
      if (!isNodeErrorWithCode(error, 'ENOENT')) {
        complete = false;
      }
      continue;
    }
    const { start, exit } = parseLifecycleJsonl(content);
    if (!start) continue;

    const fallbackId = candidate.name.slice(0, -'.jsonl'.length);
    const runId = sanitizeRunId(start.run_id ?? fallbackId);
    if (!runId) continue;

    const runner = sanitizeBoundedText(start.executor ?? start.runner, 64) ?? 'unknown';
    const kind = sanitizeBoundedText(start.kind, 64) ?? 'agent_run';
    const sanitizedStartLabel = sanitizeMetadataLabel(start.label, 200);
    const sanitizedSessionTitle = sanitizeMetadataLabel(start.session_title, 200);
    const label = sanitizedStartLabel ?? sanitizedSessionTitle ?? runId;
    const projectHint = extractProjectHint(start.project ?? start.workdir);
    const ticketKey =
      extractTicketKey(start.ticket_key, sanitizedStartLabel, sanitizedSessionTitle) ?? undefined;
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
        exitReason = sanitizeExitReason(exit.exit_reason ?? exit.reason, 200) ?? 'timed_out';
      } else if (exitCode === 0) {
        status = 'succeeded';
        exitReason = sanitizeExitReason(exit.exit_reason ?? exit.reason, 200);
      } else {
        status = 'failed';
        exitReason =
          sanitizeExitReason(exit.exit_reason ?? exit.reason, 200) ??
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

  return { runs: items, complete };
}

export async function collectRunlogRuns(
  options: CollectRunlogRunsOptions,
): Promise<AgentRunSnapshotItem[]> {
  const result = await collectRunlogRunsResult(options);
  return result.runs;
}
