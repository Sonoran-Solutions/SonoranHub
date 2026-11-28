import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';

import { AGENT_PROTOCOL_VERSION, type MachineHeavySlots } from '@sonoran-hub/contracts';

import { PostgresMachineStore, type PersistedMachine } from './machines.js';
import { PostgresProjectStore } from './projectStore.js';
import { PostgresRunStore } from './runStore.js';
import { PostgresTicketStore } from './ticketStore.js';

const { Pool } = pg;
const hasDatabase = Boolean(process.env.DATABASE_URL?.trim());
const pool = hasDatabase ? new Pool({ connectionString: process.env.DATABASE_URL }) : undefined;

const heavySlots: MachineHeavySlots = {
  totalSlots: 3,
  usedSlots: 1,
  exclusiveActive: false,
  exclusiveWaiting: false,
  capturedAt: '2026-11-28T16:00:00.000Z',
};

const machine: PersistedMachine = {
  identity: {
    id: 'postgres-runs-machine',
    name: 'Postgres Runs Machine',
    platform: 'linux',
    arch: 'x64',
  },
  protocolVersion: AGENT_PROTOCOL_VERSION,
  agentVersion: '0.3.0',
  capabilities: ['machine.read.telemetry', 'runs.read'],
  policyRevision: `sha256:${'a'.repeat(64)}`,
  actionCatalog: { repositories: [], services: [] },
  lastSeenAt: '2026-11-28T16:00:00.000Z',
  telemetry: null,
  heavySlots,
};

describe.skipIf(!hasDatabase)('PostgresRunStore and heavy_slots persistence', () => {
  let machineStore: PostgresMachineStore;
  let projectStore: PostgresProjectStore;
  let ticketStore: PostgresTicketStore;
  let runStore: PostgresRunStore;

  beforeAll(async () => {
    await pool?.query('TRUNCATE TABLE machine_runs, tickets, projects, machines CASCADE');
    machineStore = new PostgresMachineStore(pool!);
    projectStore = new PostgresProjectStore(pool!);
    ticketStore = new PostgresTicketStore(pool!);
    runStore = new PostgresRunStore(pool!);
    await machineStore.upsert(machine);
  });

  it('persists heavy_slots on machines and upserts, filters, reconciles, and prunes machine_runs', async () => {
    const storedMachine = await machineStore.get(machine.identity.id);
    expect(storedMachine?.heavySlots).toEqual(heavySlots);

    await projectStore.createProject({
      id: 'runs-proj',
      name: 'Runs Project',
      description: null,
      attentionLabels: [],
      repositories: [],
      status: 'active',
      keyPrefix: 'RUN',
      sortOrder: 0,
    });
    const ticket = await ticketStore.createTicket('runs-proj', {
      title: 'Track runs',
      description: '',
      status: 'in_progress',
      blocked: false,
      blockedReason: null,
      priority: 'medium',
      labels: [],
      sortOrder: 0,
      parentTicketId: null,
    });
    expect(ticket).not.toBeNull();
    const foundByKey = await ticketStore.findTicketByKey(ticket!.ticketKey);
    expect(foundByKey).toEqual({
      id: ticket!.id,
      projectId: 'runs-proj',
      ticketKey: ticket!.ticketKey,
    });

    await runStore.upsertMachineRuns(
      machine.identity.id,
      [
        {
          runId: 'pg-run-active',
          runner: 'codex',
          kind: 'agent_run',
          label: 'Active PG run',
          projectId: 'runs-proj',
          projectHint: 'runs-proj',
          ticketId: ticket!.id,
          ticketKey: ticket!.ticketKey,
          slotMode: 'shared',
          status: 'running',
          startedAt: '2026-11-28T15:50:00.000Z',
          updatedAt: '2026-11-28T16:00:00.000Z',
        },
        {
          runId: 'pg-run-old',
          runner: 'claude',
          kind: 'agent_run',
          label: 'Old terminal run',
          projectId: 'runs-proj',
          ticketId: null,
          slotMode: 'none',
          status: 'succeeded',
          startedAt: '2026-11-01T10:00:00.000Z',
          updatedAt: '2026-11-01T10:05:00.000Z',
          endedAt: '2026-11-01T10:05:00.000Z',
          durationMs: 300_000,
          exitCode: 0,
        },
      ],
      { nowIso: '2026-11-28T16:00:00.000Z' },
    );

    const byTicket = await runStore.listRuns({ ticketId: ticket!.id });
    expect(byTicket).toHaveLength(1);
    expect(byTicket[0]).toMatchObject({
      runId: 'pg-run-active',
      projectId: 'runs-proj',
      ticketId: ticket!.id,
      status: 'running',
    });

    // Reconcile vanished active run when next snapshot omits it
    await runStore.upsertMachineRuns(machine.identity.id, [], {
      nowIso: '2026-11-28T16:05:00.000Z',
    });
    const reconciled = await runStore.listRuns({ machineId: machine.identity.id });
    const activeAfter = reconciled.find((r) => r.runId === 'pg-run-active');
    expect(activeAfter).toMatchObject({
      status: 'stopped',
      exitReason: 'not_reported_in_snapshot',
    });

    // Prune terminal runs older than cutoff
    const pruned = await runStore.pruneTerminalRunsBefore('2026-11-15T00:00:00.000Z');
    expect(pruned).toBe(1);
    const remaining = await runStore.listRuns({ machineId: machine.identity.id });
    expect(remaining.map((r) => r.runId)).toEqual(['pg-run-active']);
  });
});

afterAll(async () => {
  await pool?.end();
});
