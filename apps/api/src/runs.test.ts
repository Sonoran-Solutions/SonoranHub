import { EventEmitter } from 'node:events';

import {
  AGENT_PROTOCOL_VERSION,
  type AgentHello,
  type AgentRunSnapshotItem,
  type MachineHeavySlots,
  type MachineTelemetry,
} from '@sonoran-hub/contracts';
import WebSocket from 'ws';
import { describe, expect, it } from 'vitest';

import { buildApp } from './app.js';
import {
  InMemoryMachineStore,
  MachineHub,
  type MachineAuditEvent,
  type PersistedMachine,
} from './machines.js';
import { InMemoryProjectStore } from './projectStore.js';
import {
  buildMachineRunRecordId,
  createRunRetentionManager,
  extractRunIdFromRecordId,
  InMemoryRunStore,
  parseRunRetentionDays,
} from './runStore.js';
import { createAuthenticatedTestContext } from './testAuth.js';

class FakeSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  readonly sent: string[] = [];
  readonly closeCalls: Array<{ code?: number; reason?: string }> = [];

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    this.readyState = WebSocket.CLOSING;
  }

  terminate(): void {
    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }

  emitClose(): void {
    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }

  message(value: unknown): void {
    this.emit(
      'message',
      Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)),
      false,
    );
  }
}

const telemetry: MachineTelemetry = {
  capturedAt: '2026-11-28T16:00:00.000Z',
  uptimeSeconds: 120,
  cpuPercent: 25,
  memoryUsedBytes: 100,
  memoryTotalBytes: 200,
  disks: [],
};

const heavySlots: MachineHeavySlots = {
  totalSlots: 3,
  usedSlots: 2,
  exclusiveActive: false,
  exclusiveWaiting: true,
  capturedAt: '2026-11-28T16:00:00.000Z',
};

function makeHello(
  machineId = 'machine-runs',
  capabilities: string[] = ['machine.read.telemetry', 'runs.read'],
): AgentHello {
  return {
    type: 'agent.hello',
    protocolVersion: AGENT_PROTOCOL_VERSION,
    agentVersion: '0.3.0',
    machine: { id: machineId, name: 'Workstation X', platform: 'linux', arch: 'x64' },
    capabilities,
    policyRevision: `sha256:${'a'.repeat(64)}`,
    actionCatalog: { repositories: [], services: [] },
  };
}

async function flushMessages(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function connectAndHeartbeat(
  hub: MachineHub,
  socket: FakeSocket,
  machineId = 'machine-runs',
  capabilities: string[] = ['machine.read.telemetry', 'runs.read'],
): Promise<void> {
  hub.handleSocket(socket as unknown as WebSocket);
  socket.message(makeHello(machineId, capabilities));
  await flushMessages();
  socket.message({
    type: 'agent.heartbeat',
    protocolVersion: AGENT_PROTOCOL_VERSION,
    sequence: 1,
    sentAt: telemetry.capturedAt,
    telemetry,
  });
  await flushMessages();
}

describe('Runs feed & heavy-slot API', () => {
  it('enforces 401 authentication on all runs endpoints', async () => {
    const auth = await createAuthenticatedTestContext();
    const app = buildApp(undefined, { authService: auth.authService });
    try {
      const r1 = await app.inject({ method: 'GET', url: '/api/runs' });
      expect(r1.statusCode).toBe(401);

      const r2 = await app.inject({ method: 'GET', url: '/api/projects/sonoran-hub/runs' });
      expect(r2.statusCode).toBe(401);

      const r3 = await app.inject({
        method: 'GET',
        url: '/api/tickets/11111111-1111-4111-8111-111111111111/runs',
      });
      expect(r3.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it('rejects agent.runs.snapshot when runs.read capability was not advertised', async () => {
    const hub = new MachineHub();
    const socket = new FakeSocket();
    await connectAndHeartbeat(hub, socket, 'machine-no-runs', ['machine.read.telemetry']);

    socket.message({
      type: 'agent.runs.snapshot',
      protocolVersion: AGENT_PROTOCOL_VERSION,
      sentAt: '2026-11-28T16:00:05.000Z',
      runs: [],
    });
    await flushMessages();

    const errors = socket.sent
      .map((raw) => JSON.parse(raw))
      .filter((msg) => msg.type === 'agent.protocol.error');
    expect(errors).toHaveLength(1);
    expect(errors[0].code).toBe('capability_not_granted');
    expect(socket.closeCalls[0]?.code).toBe(1008);
    await hub.close();
  });

  it('ingests snapshots, resolves project & ticket links, reports heavySlots, and NEVER auto-marks tickets done', async () => {
    const auth = await createAuthenticatedTestContext();
    const projectStore = new InMemoryProjectStore();
    const ticketStore = projectStore.ticketStore;

    await projectStore.createProject({
      id: 'sonoran-hub',
      name: 'Sonoran Hub',
      description: 'Hub',
      attentionLabels: [],
      repositories: [{ owner: 'acme', name: 'SonoranHub', primary: true }],
      status: 'active',
      keyPrefix: 'SON',
      sortOrder: 0,
    });
    const ticket = await ticketStore.createTicket('sonoran-hub', {
      title: 'Implement runs feed',
      description: '',
      status: 'in_progress',
      blocked: false,
      blockedReason: null,
      priority: 'high',
      labels: [],
      sortOrder: 0,
      parentTicketId: null,
    });
    expect(ticket).not.toBeNull();
    expect(ticket!.ticketKey).toBe('SON-1');

    const nowMs = Date.parse('2026-11-28T16:00:00.000Z');
    const hub = new MachineHub({
      store: new InMemoryMachineStore(),
      runStore: new InMemoryRunStore(),
      projectStore,
      ticketStore,
      now: () => nowMs,
    });
    const app = buildApp(undefined, {
      authService: auth.authService,
      machineHub: hub,
      projectStore,
      ticketStore,
    });

    try {
      const socket = new FakeSocket();
      await connectAndHeartbeat(hub, socket, 'machine-x');

      const succeededRun: AgentRunSnapshotItem = {
        runId: 'run-done-1',
        runner: 'codex',
        kind: 'agent_run',
        label: 'Complete SON-1',
        projectHint: 'SonoranHub',
        ticketKey: 'SON-1',
        model: 'gpt-5-codex',
        slotMode: 'shared',
        status: 'succeeded',
        startedAt: '2026-11-28T15:50:00.000Z',
        updatedAt: '2026-11-28T15:59:00.000Z',
        endedAt: '2026-11-28T15:59:00.000Z',
        durationMs: 540_000,
        exitCode: 0,
      };
      const runningRun: AgentRunSnapshotItem = {
        runId: 'run-live-1',
        runner: 'claude',
        kind: 'orchestrator_job',
        label: 'Verify SON-1',
        projectHint: 'SonoranHub',
        ticketKey: 'SON-1',
        slotMode: 'exclusive',
        status: 'running',
        startedAt: '2026-11-28T15:59:30.000Z',
        updatedAt: '2026-11-28T16:00:00.000Z',
      };

      socket.message({
        type: 'agent.runs.snapshot',
        protocolVersion: AGENT_PROTOCOL_VERSION,
        sentAt: '2026-11-28T16:00:00.000Z',
        runs: [succeededRun, runningRun],
        heavySlots,
      });
      await flushMessages();

      // INVARIANT: Ticket status MUST remain in_progress (never auto-done!)
      const reloadedTicket = await ticketStore.getTicket(ticket!.id);
      expect(reloadedTicket?.status).toBe('in_progress');
      expect(reloadedTicket?.completedAt).toBeNull();

      // GET /api/runs returns resolved links and heavySlots
      const runsRes = await app.inject({
        method: 'GET',
        url: '/api/runs',
        headers: { cookie: auth.cookie },
      });
      expect(runsRes.statusCode).toBe(200);
      const runsBody = runsRes.json();
      expect(runsBody.runs).toHaveLength(2);
      expect(runsBody.runs[0]).toMatchObject({
        runId: 'run-live-1',
        machineId: 'machine-x',
        machineName: 'Workstation X',
        machineStatus: 'ONLINE',
        projectId: 'sonoran-hub',
        ticketId: ticket!.id,
        status: 'running',
        staleReason: null,
      });
      expect(runsBody.machines).toEqual([
        {
          id: 'machine-x',
          name: 'Workstation X',
          status: 'ONLINE',
          lastSeenAt: '2026-11-28T16:00:00.000Z',
          heavySlots,
        },
      ]);

      // GET /api/machines also exposes heavySlots
      const machinesRes = await app.inject({
        method: 'GET',
        url: '/api/machines',
        headers: { cookie: auth.cookie },
      });
      expect(machinesRes.statusCode).toBe(200);
      expect(machinesRes.json().machines[0].heavySlots).toEqual(heavySlots);

      // GET /api/projects/:projectId/runs and /api/tickets/:ticketId/runs
      const projectRunsRes = await app.inject({
        method: 'GET',
        url: '/api/projects/sonoran-hub/runs?runner=codex',
        headers: { cookie: auth.cookie },
      });
      expect(projectRunsRes.statusCode).toBe(200);
      expect(projectRunsRes.json().runs).toHaveLength(1);
      expect(projectRunsRes.json().runs[0].runId).toBe('run-done-1');

      const ticketRunsRes = await app.inject({
        method: 'GET',
        url: `/api/tickets/${ticket!.id}/runs`,
        headers: { cookie: auth.cookie },
      });
      expect(ticketRunsRes.statusCode).toBe(200);
      expect(ticketRunsRes.json().runs).toHaveLength(2);

      // 404 on unknown project / ticket, 400 on invalid query
      const missingProject = await app.inject({
        method: 'GET',
        url: '/api/projects/does-not-exist/runs',
        headers: { cookie: auth.cookie },
      });
      expect(missingProject.statusCode).toBe(404);

      const missingTicket = await app.inject({
        method: 'GET',
        url: '/api/tickets/22222222-2222-4222-8222-222222222222/runs',
        headers: { cookie: auth.cookie },
      });
      expect(missingTicket.statusCode).toBe(404);

      const invalidQuery = await app.inject({
        method: 'GET',
        url: '/api/runs?status=not_a_status',
        headers: { cookie: auth.cookie },
      });
      expect(invalidQuery.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('projects active runs as STALE (never failed) when machine goes stale or offline, and reconciles on reconnect', async () => {
    const auth = await createAuthenticatedTestContext();
    let nowMs = Date.parse('2026-11-28T16:00:00.000Z');
    const hub = new MachineHub({
      heartbeatIntervalMs: 1_000,
      staleAfterMs: 2_000,
      now: () => nowMs,
    });
    const app = buildApp(undefined, {
      authService: auth.authService,
      machineHub: hub,
    });

    try {
      const socket = new FakeSocket();
      await connectAndHeartbeat(hub, socket, 'machine-sleep');

      socket.message({
        type: 'agent.runs.snapshot',
        protocolVersion: AGENT_PROTOCOL_VERSION,
        sentAt: new Date(nowMs).toISOString(),
        runs: [
          {
            runId: 'run-active',
            runner: 'codex',
            kind: 'agent_run',
            label: 'Active job',
            slotMode: 'shared',
            status: 'running',
            updatedAt: new Date(nowMs).toISOString(),
          },
          {
            runId: 'run-queued',
            runner: 'codex',
            kind: 'orchestrator_job',
            label: 'Queued job',
            slotMode: 'exclusive',
            status: 'queued',
            updatedAt: new Date(nowMs - 1_000).toISOString(),
          },
          {
            runId: 'run-finished',
            runner: 'codex',
            kind: 'agent_run',
            label: 'Finished job',
            slotMode: 'none',
            status: 'succeeded',
            updatedAt: new Date(nowMs - 2_000).toISOString(),
            endedAt: new Date(nowMs - 2_000).toISOString(),
            exitCode: 0,
          },
        ],
      });
      await flushMessages();

      // Advance time past staleAfterMs -> machine becomes STALE (e.g. sleep/network pause)
      nowMs += 3_000;
      const staleRes = await app.inject({
        method: 'GET',
        url: '/api/runs',
        headers: { cookie: auth.cookie },
      });
      const staleById = new Map(
        staleRes
          .json()
          .runs.map((r: { runId: string; status: string; staleReason: string | null }) => [
            r.runId,
            r,
          ]),
      );
      expect(staleById.get('run-active')).toMatchObject({
        status: 'stale',
        staleReason: 'machine_stale',
      });
      expect(staleById.get('run-queued')).toMatchObject({
        status: 'stale',
        staleReason: 'machine_stale',
      });
      // Terminal runs remain unchanged!
      expect(staleById.get('run-finished')).toMatchObject({
        status: 'succeeded',
        staleReason: null,
      });

      // Disconnect socket -> machine becomes OFFLINE
      socket.emitClose();
      const offlineRes = await app.inject({
        method: 'GET',
        url: '/api/runs?status=stale',
        headers: { cookie: auth.cookie },
      });
      expect(offlineRes.json().runs).toHaveLength(2);
      for (const run of offlineRes.json().runs) {
        expect(run.status).toBe('stale');
        expect(run.staleReason).toBe('machine_offline');
      }

      // ?status=running must NOT include runs projected as stale!
      const runningWhileOffline = await app.inject({
        method: 'GET',
        url: '/api/runs?status=running',
        headers: { cookie: auth.cookie },
      });
      expect(runningWhileOffline.json().runs).toHaveLength(0);

      // Reconnect: report exit for run-active, stop reporting run-queued
      nowMs += 5_000;
      const reconnected = new FakeSocket();
      await connectAndHeartbeat(hub, reconnected, 'machine-sleep');
      reconnected.message({
        type: 'agent.runs.snapshot',
        protocolVersion: AGENT_PROTOCOL_VERSION,
        sentAt: new Date(nowMs).toISOString(),
        runs: [
          {
            runId: 'run-active',
            runner: 'codex',
            kind: 'agent_run',
            label: 'Active job',
            slotMode: 'shared',
            status: 'succeeded',
            updatedAt: new Date(nowMs).toISOString(),
            endedAt: new Date(nowMs).toISOString(),
            exitCode: 0,
          },
        ],
      });
      await flushMessages();

      const afterReconnect = await app.inject({
        method: 'GET',
        url: '/api/runs',
        headers: { cookie: auth.cookie },
      });
      const afterById = new Map(
        afterReconnect.json().runs.map((r: { runId: string }) => [r.runId, r]),
      );
      expect(afterById.get('run-active')).toMatchObject({
        status: 'succeeded',
        staleReason: null,
      });
      expect(afterById.get('run-queued')).toMatchObject({
        status: 'stopped',
        exitReason: 'not_reported_in_snapshot',
        staleReason: null,
      });
    } finally {
      await app.close();
    }
  });

  it('prunes terminal runs older than retention window while preserving active and recent runs', async () => {
    const store = new InMemoryRunStore();
    await store.upsertMachineRuns('machine-1', [
      {
        runId: 'old-terminal',
        runner: 'codex',
        kind: 'agent_run',
        label: 'Old succeeded',
        projectId: null,
        ticketId: null,
        slotMode: 'none',
        status: 'succeeded',
        updatedAt: '2026-11-01T00:00:00.000Z',
        endedAt: '2026-11-01T00:00:00.000Z',
      },
      {
        runId: 'old-running',
        runner: 'codex',
        kind: 'agent_run',
        label: 'Old still running',
        projectId: null,
        ticketId: null,
        slotMode: 'shared',
        status: 'running',
        updatedAt: '2026-11-01T00:00:00.000Z',
      },
      {
        runId: 'recent-terminal',
        runner: 'claude',
        kind: 'agent_run',
        label: 'Recent failed',
        projectId: null,
        ticketId: null,
        slotMode: 'none',
        status: 'failed',
        updatedAt: '2026-11-27T00:00:00.000Z',
        endedAt: '2026-11-27T00:00:00.000Z',
      },
    ]);

    expect(parseRunRetentionDays(undefined)).toBe(14);
    expect(parseRunRetentionDays('30')).toBe(30);
    expect(() => parseRunRetentionDays('0')).toThrow();

    const retention = createRunRetentionManager({
      store,
      retentionDays: 14,
      intervalMs: 0,
      now: () => new Date('2026-11-28T16:00:00.000Z'),
    });
    const pruned = await retention.runCleanup();
    expect(pruned).toBe(1);

    const remaining = await store.listRuns();
    expect(remaining.map((r) => r.runId).sort()).toEqual(['old-running', 'recent-terminal']);
  });

  it('prevents disconnected sockets from writing stale runs snapshots or heartbeats after async lookups resolve', async () => {
    const baseMachineStore = new InMemoryMachineStore();
    const projectStore = new InMemoryProjectStore();
    const runStore = new InMemoryRunStore();
    const events: MachineAuditEvent[] = [];

    let releaseProjectLookup!: () => void;
    let projectLookupStarted!: () => void;
    const projectLookupStartedPromise = new Promise<void>((resolve) => {
      projectLookupStarted = resolve;
    });
    const projectLookupGate = new Promise<void>((resolve) => {
      releaseProjectLookup = resolve;
    });

    const delayedProjectStore: typeof projectStore = Object.assign(
      Object.create(Object.getPrototypeOf(projectStore)),
      projectStore,
      {
        async listProjects(options?: { readonly configuredOnly?: boolean }) {
          projectLookupStarted();
          await projectLookupGate;
          return projectStore.listProjects(options);
        },
      },
    );

    let blockNextMachineGet = false;
    let releaseMachineGet!: () => void;
    let machineGetStarted!: () => void;
    const machineGetStartedPromise = new Promise<void>((resolve) => {
      machineGetStarted = resolve;
    });
    const machineGetGate = new Promise<void>((resolve) => {
      releaseMachineGet = resolve;
    });

    const gatedMachineStore = {
      async upsert(machine: PersistedMachine): Promise<void> {
        await baseMachineStore.upsert(machine);
      },
      async get(machineId: string): Promise<PersistedMachine | undefined> {
        if (blockNextMachineGet) {
          blockNextMachineGet = false;
          machineGetStarted();
          await machineGetGate;
        }
        return baseMachineStore.get(machineId);
      },
      async list(): Promise<readonly PersistedMachine[]> {
        return baseMachineStore.list();
      },
    };

    let nowMs = Date.parse('2026-11-28T16:00:00.000Z');
    const hub = new MachineHub({
      store: gatedMachineStore,
      runStore,
      projectStore: delayedProjectStore,
      eventSink: { emit: (event) => events.push(event) },
      now: () => nowMs,
    });

    // 1. Disconnected socket during async project lookup in handleRunsSnapshot
    const socket1 = new FakeSocket();
    await connectAndHeartbeat(hub, socket1, 'machine-race');

    socket1.message({
      type: 'agent.runs.snapshot',
      protocolVersion: AGENT_PROTOCOL_VERSION,
      sentAt: '2026-11-28T16:00:01.000Z',
      runs: [
        {
          runId: 'stale-snapshot-run',
          runner: 'codex',
          kind: 'agent_run',
          label: 'Should not persist after disconnect',
          projectHint: 'SonoranHub',
          slotMode: 'shared',
          status: 'running',
          updatedAt: '2026-11-28T16:00:01.000Z',
        },
      ],
    });
    await projectLookupStartedPromise;

    // Socket 1 disconnects while project lookup is in flight
    socket1.emitClose();
    releaseProjectLookup();
    await flushMessages();

    expect(await runStore.listRuns({ machineId: 'machine-race' })).toHaveLength(0);
    expect(events.filter((e) => e.type === 'agent.runs_snapshot_received')).toHaveLength(0);

    // 2. Disconnected socket during async machine store lookup in updateHeartbeat
    const socket2 = new FakeSocket();
    await connectAndHeartbeat(hub, socket2, 'machine-race');
    const beforeStaleHeartbeat = await baseMachineStore.get('machine-race');
    expect(beforeStaleHeartbeat?.telemetry?.uptimeSeconds).toBe(120);

    nowMs += 10_000;
    blockNextMachineGet = true;
    socket2.message({
      type: 'agent.heartbeat',
      protocolVersion: AGENT_PROTOCOL_VERSION,
      sequence: 2,
      sentAt: new Date(nowMs).toISOString(),
      telemetry: {
        ...telemetry,
        capturedAt: new Date(nowMs).toISOString(),
        uptimeSeconds: 9999,
      },
    });
    await machineGetStartedPromise;

    // Socket 2 disconnects before machineStore.get resolves
    socket2.emitClose();
    releaseMachineGet();
    await flushMessages();

    const afterDisconnect = await baseMachineStore.get('machine-race');
    expect(afterDisconnect?.telemetry?.uptimeSeconds).toBe(120);
    expect(hub.getMachineStatus('machine-race')).toBe('OFFLINE');
    await hub.close();
  });

  it('reconciles omitted active runs only when snapshot complete === true', async () => {
    let nowMs = Date.parse('2026-11-28T16:00:00.000Z');
    const runStore = new InMemoryRunStore();
    const hub = new MachineHub({
      runStore,
      now: () => nowMs,
    });
    const socket = new FakeSocket();
    await connectAndHeartbeat(hub, socket, 'machine-partial');

    // Initial complete snapshot reports run-a and run-b
    socket.message({
      type: 'agent.runs.snapshot',
      protocolVersion: AGENT_PROTOCOL_VERSION,
      sentAt: new Date(nowMs).toISOString(),
      complete: true,
      runs: [
        {
          runId: 'run-a',
          runner: 'codex',
          kind: 'agent_run',
          label: 'Run A',
          slotMode: 'shared',
          status: 'running',
          updatedAt: new Date(nowMs).toISOString(),
        },
        {
          runId: 'run-b',
          runner: 'claude',
          kind: 'orchestrator_job',
          label: 'Run B',
          slotMode: 'exclusive',
          status: 'queued',
          updatedAt: new Date(nowMs).toISOString(),
        },
      ],
    });
    await flushMessages();

    // Incomplete snapshot omits run-b -> run-b MUST stay queued (not stopped)
    nowMs += 5_000;
    socket.message({
      type: 'agent.runs.snapshot',
      protocolVersion: AGENT_PROTOCOL_VERSION,
      sentAt: new Date(nowMs).toISOString(),
      complete: false,
      runs: [
        {
          runId: 'run-a',
          runner: 'codex',
          kind: 'agent_run',
          label: 'Run A',
          slotMode: 'shared',
          status: 'running',
          updatedAt: new Date(nowMs).toISOString(),
        },
      ],
    });
    await flushMessages();

    const afterPartial = new Map(
      (await runStore.listRuns({ machineId: 'machine-partial' })).map((r) => [r.runId, r]),
    );
    expect(afterPartial.get('run-a')?.status).toBe('running');
    expect(afterPartial.get('run-b')?.status).toBe('queued');

    // Subsequent complete snapshot omits run-b -> run-b MUST now be marked stopped
    nowMs += 5_000;
    socket.message({
      type: 'agent.runs.snapshot',
      protocolVersion: AGENT_PROTOCOL_VERSION,
      sentAt: new Date(nowMs).toISOString(),
      complete: true,
      runs: [
        {
          runId: 'run-a',
          runner: 'codex',
          kind: 'agent_run',
          label: 'Run A',
          slotMode: 'shared',
          status: 'running',
          updatedAt: new Date(nowMs).toISOString(),
        },
      ],
    });
    await flushMessages();

    const afterComplete = new Map(
      (await runStore.listRuns({ machineId: 'machine-partial' })).map((r) => [r.runId, r]),
    );
    expect(afterComplete.get('run-a')?.status).toBe('running');
    expect(afterComplete.get('run-b')).toMatchObject({
      status: 'stopped',
      exitReason: 'not_reported_in_snapshot',
    });
    await hub.close();
  });

  it('keeps active and stale runs visible under status filters even with 500+ newer terminal rows', async () => {
    const auth = await createAuthenticatedTestContext();
    const nowMs = Date.parse('2026-11-28T16:00:00.000Z');
    const runStore = new InMemoryRunStore();
    const hub = new MachineHub({
      runStore,
      now: () => nowMs,
    });
    const app = buildApp(undefined, {
      authService: auth.authService,
      machineHub: hub,
    });

    try {
      const onlineSocket = new FakeSocket();
      await connectAndHeartbeat(hub, onlineSocket, 'machine-online');

      const offlineSocket = new FakeSocket();
      await connectAndHeartbeat(hub, offlineSocket, 'machine-offline');
      offlineSocket.emitClose();

      // Seed older active runs on online & offline machines
      await runStore.upsertMachineRuns('machine-online', [
        {
          runId: 'older-running',
          runner: 'codex',
          kind: 'agent_run',
          label: 'Older running job',
          projectId: null,
          ticketId: null,
          slotMode: 'shared',
          status: 'running',
          updatedAt: '2026-11-28T10:00:00.000Z',
        },
        {
          runId: 'older-queued',
          runner: 'codex',
          kind: 'orchestrator_job',
          label: 'Older queued job',
          projectId: null,
          ticketId: null,
          slotMode: 'exclusive',
          status: 'queued',
          updatedAt: '2026-11-28T10:00:01.000Z',
        },
      ]);
      await runStore.upsertMachineRuns('machine-offline', [
        {
          runId: 'older-stale',
          runner: 'claude',
          kind: 'agent_run',
          label: 'Older offline running job',
          projectId: null,
          ticketId: null,
          slotMode: 'shared',
          status: 'running',
          updatedAt: '2026-11-28T09:00:00.000Z',
        },
      ]);

      // Seed 550 newer terminal rows on another machine so naive LIMIT 500 would hide older active/stale runs
      const terminalRuns = Array.from({ length: 550 }, (_, index) => {
        const ts = new Date(Date.parse('2026-11-28T12:00:00.000Z') + index * 1_000).toISOString();
        return {
          runId: `term-${index}`,
          runner: 'codex',
          kind: 'agent_run',
          label: `Terminal ${index}`,
          projectId: null,
          ticketId: null,
          slotMode: 'none' as const,
          status: 'succeeded' as const,
          updatedAt: ts,
          endedAt: ts,
          exitCode: 0,
        };
      });
      await runStore.upsertMachineRuns('machine-history', terminalRuns);

      const staleRes = await app.inject({
        method: 'GET',
        url: '/api/runs?status=stale',
        headers: { cookie: auth.cookie },
      });
      expect(staleRes.statusCode).toBe(200);
      expect(staleRes.json().runs.map((r: { runId: string }) => r.runId)).toEqual(['older-stale']);
      expect(staleRes.json().runs[0]).toMatchObject({
        status: 'stale',
        staleReason: 'machine_offline',
      });

      const runningRes = await app.inject({
        method: 'GET',
        url: '/api/runs?status=running',
        headers: { cookie: auth.cookie },
      });
      expect(runningRes.statusCode).toBe(200);
      expect(runningRes.json().runs.map((r: { runId: string }) => r.runId)).toEqual([
        'older-running',
      ]);

      const queuedRes = await app.inject({
        method: 'GET',
        url: '/api/runs?status=queued',
        headers: { cookie: auth.cookie },
      });
      expect(queuedRes.statusCode).toBe(200);
      expect(queuedRes.json().runs.map((r: { runId: string }) => r.runId)).toEqual([
        'older-queued',
      ]);
    } finally {
      await app.close();
    }
  });

  it('uses colon-safe composite keys so (a:b, c) and (a, b:c) never collide', async () => {
    const id1 = buildMachineRunRecordId('a:b', 'c');
    const id2 = buildMachineRunRecordId('a', 'b:c');
    expect(id1).toBe('a%3Ab:c');
    expect(id2).toBe('a:b%3Ac');
    expect(id1).not.toBe(id2);
    expect(extractRunIdFromRecordId('a:b', id1)).toBe('c');
    expect(extractRunIdFromRecordId('a', id2)).toBe('b:c');

    const store = new InMemoryRunStore();
    await store.upsertMachineRuns('a:b', [
      {
        runId: 'c',
        runner: 'codex',
        kind: 'agent_run',
        label: 'Run on a:b',
        projectId: null,
        ticketId: null,
        slotMode: 'none',
        status: 'running',
        updatedAt: '2026-11-28T16:00:00.000Z',
      },
    ]);
    await store.upsertMachineRuns('a', [
      {
        runId: 'b:c',
        runner: 'claude',
        kind: 'agent_run',
        label: 'Run on a',
        projectId: null,
        ticketId: null,
        slotMode: 'none',
        status: 'succeeded',
        updatedAt: '2026-11-28T16:01:00.000Z',
        endedAt: '2026-11-28T16:01:00.000Z',
        exitCode: 0,
      },
    ]);

    const all = await store.listRuns();
    expect(all).toHaveLength(2);
    expect(all.find((r) => r.machineId === 'a:b')).toMatchObject({
      id: 'a%3Ab:c',
      machineId: 'a:b',
      runId: 'c',
      label: 'Run on a:b',
    });
    expect(all.find((r) => r.machineId === 'a')).toMatchObject({
      id: 'a:b%3Ac',
      machineId: 'a',
      runId: 'b:c',
      label: 'Run on a',
    });
  });
});
