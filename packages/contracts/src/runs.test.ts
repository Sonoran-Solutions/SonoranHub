import { describe, expect, it } from 'vitest';

import {
  AGENT_PROTOCOL_VERSION,
  AGENT_RUNS_SNAPSHOT_MAX_ITEMS,
  agentClientMessageSchema,
  agentRunSnapshotItemSchema,
  agentRunsSnapshotSchema,
  machineHeavySlotsSchema,
  machineRunRecordSchema,
  machineSummarySchema,
  runsQuerySchema,
  runsResponseSchema,
  runSlotModeSchema,
  runStatusSchema,
} from './index.js';

const validRunItem = {
  runId: 'run-20261128T223238Z:worker-1',
  runner: 'codex',
  kind: 'agent_run',
  label: 'Implement SON-42 runs feed',
  projectHint: 'SonoranHub',
  ticketKey: 'SON-42',
  prUrl: 'https://github.com/acme/SonoranHub/pull/12',
  model: 'gpt-5-codex',
  slotMode: 'shared' as const,
  status: 'running' as const,
  startedAt: '2026-11-28T16:00:00.000Z',
  updatedAt: '2026-11-28T16:05:00.000Z',
  parentRunId: 'run-20261128T223238Z',
};

const validHeavySlots = {
  totalSlots: 3,
  usedSlots: 2,
  exclusiveActive: false,
  exclusiveWaiting: true,
  capturedAt: '2026-11-28T16:05:00.000Z',
};

describe('Runs and heavy-slot contracts', () => {
  it('validates run status and slot mode enums', () => {
    expect(runStatusSchema.options).toEqual([
      'queued',
      'running',
      'succeeded',
      'failed',
      'timed_out',
      'stopped',
      'stale',
    ]);
    expect(runSlotModeSchema.options).toEqual(['none', 'shared', 'exclusive']);
  });

  it('validates heavy slot bounds and rejects usedSlots > totalSlots', () => {
    expect(machineHeavySlotsSchema.parse(validHeavySlots)).toEqual(validHeavySlots);
    expect(
      machineHeavySlotsSchema.safeParse({
        ...validHeavySlots,
        usedSlots: 4,
      }).success,
    ).toBe(false);
    expect(
      machineHeavySlotsSchema.safeParse({
        ...validHeavySlots,
        totalSlots: 65,
      }).success,
    ).toBe(false);
    expect(
      machineHeavySlotsSchema.safeParse({
        ...validHeavySlots,
        unexpected: true,
      }).success,
    ).toBe(false);
  });

  it('enforces strict metadata-only snapshot items with no prompts, logs, or host paths', () => {
    expect(agentRunSnapshotItemSchema.parse(validRunItem)).toEqual(validRunItem);
    expect(
      agentRunSnapshotItemSchema.safeParse({ ...validRunItem, prompt: 'secret prompt' }).success,
    ).toBe(false);
    expect(
      agentRunSnapshotItemSchema.safeParse({ ...validRunItem, stdout: 'log output' }).success,
    ).toBe(false);
    expect(
      agentRunSnapshotItemSchema.safeParse({ ...validRunItem, stderr: 'err output' }).success,
    ).toBe(false);
    expect(
      agentRunSnapshotItemSchema.safeParse({ ...validRunItem, workdir: '/home/user/repo' }).success,
    ).toBe(false);
    expect(
      agentRunSnapshotItemSchema.safeParse({
        ...validRunItem,
        projectHint: '/home/user/SonoranHub',
      }).success,
    ).toBe(false);
    expect(
      agentRunSnapshotItemSchema.safeParse({
        ...validRunItem,
        projectHint: 'C:\\Users\\dq\\SonoranHub',
      }).success,
    ).toBe(false);
    expect(
      agentRunSnapshotItemSchema.safeParse({
        ...validRunItem,
        prUrl: 'file:///etc/passwd',
      }).success,
    ).toBe(false);
  });

  it('accepts agent.runs.snapshot on protocol v3 and enforces max 100 items', () => {
    expect(AGENT_PROTOCOL_VERSION).toBe(3);
    const snapshot = {
      type: 'agent.runs.snapshot' as const,
      protocolVersion: AGENT_PROTOCOL_VERSION,
      sentAt: '2026-11-28T16:05:00.000Z',
      runs: [validRunItem],
      heavySlots: validHeavySlots,
    };
    expect(agentClientMessageSchema.parse(snapshot)).toEqual({ ...snapshot, complete: true });
    expect(agentRunsSnapshotSchema.parse(snapshot)).toEqual({ ...snapshot, complete: true });
    expect(agentRunsSnapshotSchema.parse({ ...snapshot, complete: false })).toEqual({
      ...snapshot,
      complete: false,
    });

    expect(
      agentClientMessageSchema.safeParse({
        ...snapshot,
        protocolVersion: 2,
      }).success,
    ).toBe(false);

    const tooManyRuns = Array.from({ length: AGENT_RUNS_SNAPSHOT_MAX_ITEMS + 1 }, (_, index) => ({
      ...validRunItem,
      runId: `run-${index}`,
    }));
    expect(
      agentRunsSnapshotSchema.safeParse({
        ...snapshot,
        runs: tooManyRuns,
      }).success,
    ).toBe(false);
  });

  it('rejects NUL bytes and unsafe PR URLs cleanly', () => {
    expect(
      agentRunSnapshotItemSchema.safeParse({ ...validRunItem, label: 'bad\u0000label' }).success,
    ).toBe(false);
    expect(
      agentRunSnapshotItemSchema.safeParse({ ...validRunItem, runner: 'cod\u0000ex' }).success,
    ).toBe(false);
    expect(
      agentRunSnapshotItemSchema.safeParse({ ...validRunItem, kind: 'agent\u0000run' }).success,
    ).toBe(false);
    expect(
      agentRunSnapshotItemSchema.safeParse({ ...validRunItem, projectHint: 'Repo\u0000Name' })
        .success,
    ).toBe(false);
    expect(
      agentRunSnapshotItemSchema.safeParse({ ...validRunItem, model: 'gpt-5\u0000' }).success,
    ).toBe(false);
    expect(
      agentRunSnapshotItemSchema.safeParse({ ...validRunItem, exitReason: 'oops\u0000reason' })
        .success,
    ).toBe(false);
    expect(
      agentRunSnapshotItemSchema.safeParse({
        ...validRunItem,
        prUrl: 'https://github.com/acme/repo/pull/1\u0000',
      }).success,
    ).toBe(false);
    expect(
      agentRunSnapshotItemSchema.safeParse({
        ...validRunItem,
        prUrl: 'https://user:secret@github.com/acme/repo/pull/1',
      }).success,
    ).toBe(false);
    expect(
      agentRunSnapshotItemSchema.safeParse({
        ...validRunItem,
        prUrl: 'https://github.com/acme/repo/pull/1?token=secret',
      }).success,
    ).toBe(false);
    expect(
      agentRunSnapshotItemSchema.safeParse({
        ...validRunItem,
        prUrl: 'https://github.com/acme/repo/pull/1#diff-1',
      }).success,
    ).toBe(false);
    expect(
      agentRunSnapshotItemSchema.safeParse({
        ...validRunItem,
        prUrl: 'https://github.com/acme/repo/pull/1%00',
      }).success,
    ).toBe(false);
    expect(runsQuerySchema.safeParse({ runner: 'cod\u0000ex' }).success).toBe(false);
    expect(
      machineRunRecordSchema.safeParse({
        id: 'main-pc:run\u00001',
        ...validRunItem,
        machineId: 'main-pc',
        machineName: 'Main PC',
        machineStatus: 'ONLINE',
      }).success,
    ).toBe(false);
    expect(
      machineRunRecordSchema.safeParse({
        id: 'main-pc:run-1',
        ...validRunItem,
        machineId: 'main-pc',
        machineName: 'Main\u0000PC',
        machineStatus: 'ONLINE',
      }).success,
    ).toBe(false);
  });

  it('supports optional heavySlots on machineSummarySchema and validates runsResponseSchema', () => {
    const summary = {
      identity: {
        id: 'main-pc',
        name: 'Main PC',
        platform: 'linux' as const,
        arch: 'x64' as const,
      },
      protocolVersion: AGENT_PROTOCOL_VERSION,
      agentVersion: '0.3.0',
      capabilities: ['machine.read.telemetry', 'runs.read'],
      policyRevision: `sha256:${'a'.repeat(64)}`,
      actionCatalog: { repositories: [], services: [] },
      status: 'ONLINE' as const,
      lastSeenAt: '2026-11-28T16:05:00.000Z',
      telemetry: null,
      heavySlots: validHeavySlots,
    };
    expect(machineSummarySchema.parse(summary)).toEqual(summary);

    const runRecord = {
      id: `main-pc:${validRunItem.runId}`,
      ...validRunItem,
      machineId: 'main-pc',
      machineName: 'Main PC',
      machineStatus: 'OFFLINE' as const,
      projectId: 'sonoran-hub',
      ticketId: '11111111-1111-4111-8111-111111111111',
      status: 'stale' as const,
      staleReason: 'machine_offline' as const,
    };
    expect(machineRunRecordSchema.parse(runRecord)).toEqual(runRecord);

    const response = {
      generatedAt: '2026-11-28T16:05:01.000Z',
      runs: [runRecord],
      machines: [
        {
          id: 'main-pc',
          name: 'Main PC',
          status: 'OFFLINE' as const,
          lastSeenAt: '2026-11-28T16:05:00.000Z',
          heavySlots: validHeavySlots,
        },
      ],
    };
    expect(runsResponseSchema.parse(response)).toEqual(response);
  });

  it('validates runsQuerySchema query bounds', () => {
    expect(runsQuerySchema.parse({ status: 'stale', runner: 'codex', limit: '25' })).toEqual({
      status: 'stale',
      runner: 'codex',
      limit: 25,
    });
    expect(runsQuerySchema.safeParse({ limit: '0' }).success).toBe(false);
    expect(runsQuerySchema.safeParse({ limit: '501' }).success).toBe(false);
    expect(runsQuerySchema.safeParse({ status: 'invalid' }).success).toBe(false);
  });
});
