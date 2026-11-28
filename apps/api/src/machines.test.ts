import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';

import {
  AGENT_PROTOCOL_VERSION,
  type MachineActionRecord,
  type AgentHello,
  type MachineTelemetry,
} from '@sonoran-hub/contracts';
import WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildApp } from './app.js';
import {
  InMemoryMachineStore,
  MachineHub,
  type ActiveMachineSession,
  type MachineAuditEvent,
} from './machines.js';
import { InMemoryMachineActionStore } from './actions.js';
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
  capturedAt: '2026-09-15T12:00:00.000Z',
  uptimeSeconds: 123,
  cpuPercent: 27.4,
  memoryUsedBytes: 31_400_000_000,
  memoryTotalBytes: 64_000_000_000,
  disks: [{ id: '/', usedBytes: 812_000_000_000, totalBytes: 1_800_000_000_000 }],
};

function hello(machineId = 'machine-x'): AgentHello {
  return {
    type: 'agent.hello',
    protocolVersion: AGENT_PROTOCOL_VERSION,
    agentVersion: '0.2.0',
    machine: { id: machineId, name: 'Main PC', platform: 'linux', arch: 'x64' },
    capabilities: ['machine.read.telemetry'],
    policyRevision: `sha256:${'b'.repeat(64)}`,
    actionCatalog: { repositories: [], services: [] },
  };
}

function actionHello(machineId = 'machine-actions'): AgentHello {
  return {
    ...hello(machineId),
    capabilities: ['machine.read.telemetry', 'repo.read'],
    policyRevision: `sha256:${'a'.repeat(64)}`,
    actionCatalog: {
      repositories: [{ id: 'repo', label: 'Repository' }],
      services: [],
    },
  };
}

async function flushMessages(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function connectAndHeartbeat(
  hub: MachineHub,
  socket: FakeSocket,
  machineId = 'machine-x',
  sequence = 1,
): Promise<void> {
  hub.handleSocket(socket as unknown as WebSocket);
  socket.message(hello(machineId));
  await flushMessages();
  socket.message({
    type: 'agent.heartbeat',
    protocolVersion: AGENT_PROTOCOL_VERSION,
    sequence,
    sentAt: telemetry.capturedAt,
    telemetry,
  });
  await flushMessages();
}

async function connectActionAgent(hub: MachineHub, socket: FakeSocket): Promise<void> {
  hub.handleSocket(socket as unknown as WebSocket);
  socket.message(actionHello());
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

describe('MachineHub authentication', () => {
  const request = (authorization?: string) =>
    ({ headers: { ...(authorization === undefined ? {} : { authorization }) } }) as IncomingMessage;

  it.each([
    ['missing auth', undefined],
    ['wrong same-length token', 'Bearer abcdEFGH'],
    ['wrong different-length token', 'Bearer wrong'],
  ])('rejects %s', (_label, authorization) => {
    const hub = new MachineHub({ agentToken: 'abcdefgh' });
    expect(hub.authenticate(request(authorization))).toBe(false);
  });

  it('accepts the correct bearer token without exposing it in machine data', async () => {
    const store = new InMemoryMachineStore();
    const hub = new MachineHub({ agentToken: 'abcdefgh', store });
    expect(hub.authenticate(request('Bearer abcdefgh'))).toBe(true);
    const socket = new FakeSocket();
    await connectAndHeartbeat(hub, socket);
    expect(JSON.stringify(await hub.list())).not.toContain('abcdefgh');
  });

  it('rejects unauthenticated upgrades and accepts the correct token', async () => {
    const app = buildApp(undefined, { agentToken: 'abcdefgh' });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('missing test server address');
    const url = `ws://127.0.0.1:${address.port}/agent/ws`;
    expect(await upgrade(url, 'Bearer abcdEFGH')).toBe(false);
    expect(await upgrade(url, 'Bearer abcdefgh')).toBe(true);
    await app.close();
  });
});

async function upgrade(url: string, authorization: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new WebSocket(url, { headers: { authorization } });
    socket.once('open', () => {
      socket.close();
      resolve(true);
    });
    socket.once('unexpected-response', (_request, response) => {
      response.resume();
      resolve(false);
    });
    socket.once('error', () => resolve(false));
  });
}

describe('MachineHub live session semantics', () => {
  afterEach(() => vi.useRealTimers());

  it('times out unauthenticated protocol sessions before persisting a machine', async () => {
    vi.useFakeTimers();
    const store = new InMemoryMachineStore();
    const hub = new MachineHub({ store, helloTimeoutMs: 5_000 });
    const socket = new FakeSocket();
    hub.handleSocket(socket as unknown as WebSocket);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(socket.closeCalls).toEqual([{ code: 1008, reason: 'hello_required' }]);
    expect(await store.list()).toHaveLength(0);
  });

  it('replaces duplicate sessions and ignores the replaced socket close race', async () => {
    let now = Date.parse('2026-09-15T12:00:00.000Z');
    const store = new InMemoryMachineStore();
    const hub = new MachineHub({ store, now: () => now, staleAfterMs: 10_000 });
    const first = new FakeSocket();
    await connectAndHeartbeat(hub, first);
    const second = new FakeSocket();
    await connectAndHeartbeat(hub, second);

    expect(first.closeCalls).toEqual([{ code: 4001, reason: 'replaced_by_new_session' }]);
    expect(hub.activeSessionCount).toBe(1);
    first.emitClose();
    expect((await hub.list()).machines[0]?.status).toBe('ONLINE');
    second.emitClose();
    expect((await hub.list()).machines[0]?.status).toBe('OFFLINE');
    expect((await hub.list()).machines[0]?.telemetry).toEqual(telemetry);
    now += 1;
  });

  it('keeps STALE for an active session and becomes OFFLINE immediately on disconnect', async () => {
    let now = Date.parse('2026-09-15T12:00:00.000Z');
    const store = new InMemoryMachineStore();
    const hub = new MachineHub({ store, now: () => now, staleAfterMs: 10_000 });
    const socket = new FakeSocket();
    await connectAndHeartbeat(hub, socket);
    now += 10_001;
    expect((await hub.list()).machines[0]?.status).toBe('STALE');
    socket.message({
      type: 'agent.heartbeat',
      protocolVersion: AGENT_PROTOCOL_VERSION,
      sequence: 2,
      sentAt: telemetry.capturedAt,
      telemetry,
    });
    await flushMessages();
    expect((await hub.list()).machines[0]?.status).toBe('ONLINE');
    socket.emitClose();
    expect((await hub.list()).machines[0]?.status).toBe('OFFLINE');
  });

  it('treats persisted machines as OFFLINE when a new API instance has no session', async () => {
    const store = new InMemoryMachineStore();
    const firstHub = new MachineHub({ store });
    await connectAndHeartbeat(firstHub, new FakeSocket());
    const restartedHub = new MachineHub({ store });
    expect((await restartedHub.list()).machines[0]).toMatchObject({
      status: 'OFFLINE',
      protocolVersion: AGENT_PROTOCOL_VERSION,
    });
  });

  it('rejects non-monotonic heartbeat sequences', async () => {
    const hub = new MachineHub({ store: new InMemoryMachineStore() });
    const socket = new FakeSocket();
    await connectAndHeartbeat(hub, socket, 'machine-x', 2);
    socket.message({
      type: 'agent.heartbeat',
      protocolVersion: AGENT_PROTOCOL_VERSION,
      sequence: 2,
      sentAt: telemetry.capturedAt,
      telemetry,
    });
    await flushMessages();
    expect(socket.closeCalls.at(-1)).toEqual({ code: 1008, reason: 'non_monotonic_sequence' });
  });

  it('keeps active session data in memory only', async () => {
    const hub = new MachineHub({ store: new InMemoryMachineStore() });
    const socket = new FakeSocket();
    await connectAndHeartbeat(hub, socket);
    const session = hub.getActiveSession('machine-x') as ActiveMachineSession;
    expect(session.socket).toBe(socket);
    expect(JSON.stringify(await hub.list())).not.toContain('socket');
  });
});

describe('MachineHub shutdown and protocol terminals', () => {
  it('gracefully closes a live socket before shutdown resolves', async () => {
    const hub = new MachineHub({ store: new InMemoryMachineStore(), shutdownGraceMs: 500 });
    const socket = new FakeSocket();
    await connectAndHeartbeat(hub, socket);

    const shutdown = hub.close();
    expect(socket.closeCalls).toContainEqual({ code: 4002, reason: 'hub_shutdown' });
    expect(hub.activeSessionCount).toBe(1);
    socket.emitClose();
    await shutdown;
    expect(hub.activeSessionCount).toBe(0);
  });

  it('terminates a hung socket after the injectable grace period', async () => {
    const hub = new MachineHub({ store: new InMemoryMachineStore(), shutdownGraceMs: 10 });
    const socket = new FakeSocket();
    await connectAndHeartbeat(hub, socket);
    const startedAt = Date.now();
    await hub.close();
    expect(socket.closeCalls).toContainEqual({ code: 4002, reason: 'hub_shutdown' });
    expect(socket.readyState).toBe(WebSocket.CLOSED);
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(hub.activeSessionCount).toBe(0);
  });

  it('closes all connected machines and ignores new activity during shutdown', async () => {
    const store = new InMemoryMachineStore();
    const hub = new MachineHub({ store, shutdownGraceMs: 10 });
    const first = new FakeSocket();
    const second = new FakeSocket();
    await connectAndHeartbeat(hub, first, 'machine-one');
    await connectAndHeartbeat(hub, second, 'machine-two');
    const before = await store.get('machine-one');
    const shutdown = hub.close();
    first.message({
      type: 'agent.heartbeat',
      protocolVersion: AGENT_PROTOCOL_VERSION,
      sequence: 2,
      sentAt: telemetry.capturedAt,
      telemetry: { ...telemetry, cpuPercent: 99 },
    });
    await shutdown;
    expect(first.readyState).toBe(WebSocket.CLOSED);
    expect(second.readyState).toBe(WebSocket.CLOSED);
    await flushMessages();
    expect(await store.get('machine-one')).toEqual(before);
  });

  it('makes protocol rejection terminal for a queued burst', async () => {
    const store = new InMemoryMachineStore();
    const hub = new MachineHub({ store });
    const socket = new FakeSocket();
    await connectAndHeartbeat(hub, socket);
    const before = await store.get('machine-x');
    socket.message('{not-json');
    socket.message({
      type: 'agent.heartbeat',
      protocolVersion: AGENT_PROTOCOL_VERSION,
      sequence: 2,
      sentAt: telemetry.capturedAt,
      telemetry: { ...telemetry, cpuPercent: 98 },
    });
    await flushMessages();
    expect(socket.closeCalls.at(-1)).toEqual({ code: 1008, reason: 'invalid_message' });
    expect(await store.get('machine-x')).toEqual(before);
  });

  it.each([
    ['duplicate hello', (socket: FakeSocket) => socket.message(hello())],
    [
      'non-monotonic sequence',
      (socket: FakeSocket) =>
        socket.message({
          type: 'agent.heartbeat',
          protocolVersion: AGENT_PROTOCOL_VERSION,
          sequence: 1,
          sentAt: telemetry.capturedAt,
          telemetry,
        }),
    ],
  ])('%s rejects the socket and ignores later heartbeats', async (_label, invalidFrame) => {
    const store = new InMemoryMachineStore();
    const hub = new MachineHub({ store });
    const socket = new FakeSocket();
    await connectAndHeartbeat(hub, socket);
    const before = await store.get('machine-x');
    invalidFrame(socket);
    await flushMessages();
    socket.message({
      type: 'agent.heartbeat',
      protocolVersion: AGENT_PROTOCOL_VERSION,
      sequence: 99,
      sentAt: telemetry.capturedAt,
      telemetry: { ...telemetry, cpuPercent: 100 },
    });
    await flushMessages();
    expect(await store.get('machine-x')).toEqual(before);
  });
});

describe('MachineHub lifecycle events', () => {
  it('emits safe authentication, lifecycle, transition, replacement, and rejection events', async () => {
    const events: MachineAuditEvent[] = [];
    const store = new InMemoryMachineStore();
    let current = Date.parse('2026-09-15T12:00:00.000Z');
    const hub = new MachineHub({
      store,
      agentToken: 'secret-token',
      staleAfterMs: 10,
      now: () => current,
      eventSink: { emit: (event) => events.push(event) },
    });
    const request = (authorization?: string) =>
      ({ headers: authorization ? { authorization } : {} }) as IncomingMessage;
    expect(hub.authenticate(request('Bearer wrong-token'))).toBe(false);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'agent.authentication_failed',
        reason: 'invalid_token',
      }),
    );
    expect(JSON.stringify(events)).not.toContain('wrong-token');

    const first = new FakeSocket();
    await connectAndHeartbeat(hub, first);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'agent.hello_accepted',
        machineId: 'machine-x',
        machineName: 'Main PC',
        protocolVersion: AGENT_PROTOCOL_VERSION,
        agentVersion: '0.2.0',
        policyRevision: `sha256:${'b'.repeat(64)}`,
        capabilities: ['machine.read.telemetry'],
      }),
    );
    expect(events.filter((event) => event.type === 'agent.online')).toHaveLength(1);

    current += 11;
    expect((await hub.list()).machines[0]?.status).toBe('STALE');
    expect((await hub.list()).machines[0]?.status).toBe('STALE');
    expect(events.filter((event) => event.type === 'agent.stale')).toHaveLength(1);
    first.message({
      type: 'agent.heartbeat',
      protocolVersion: AGENT_PROTOCOL_VERSION,
      sequence: 2,
      sentAt: telemetry.capturedAt,
      telemetry,
    });
    await flushMessages();
    expect(events.filter((event) => event.type === 'agent.online')).toHaveLength(2);

    const second = new FakeSocket();
    await connectAndHeartbeat(hub, second);
    expect(events.filter((event) => event.type === 'agent.session_replaced')).toHaveLength(1);
    first.emitClose();
    expect(events.filter((event) => event.type === 'agent.disconnected')).toHaveLength(0);

    second.message('{bad-json');
    await flushMessages();
    const rejection = events.find((event) => event.type === 'agent.protocol_rejected');
    expect(rejection).toEqual(expect.objectContaining({ reason: 'invalid_message' }));
    expect(JSON.stringify(rejection)).not.toContain('bad-json');
    second.emitClose();
    expect(events.filter((event) => event.type === 'agent.disconnected')).toHaveLength(1);
  });
});

describe('MachineHub application shutdown', () => {
  it('closes a real Agent WebSocket when Fastify closes', async () => {
    const app = buildApp(undefined, { agentToken: 'abcdefgh' });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('missing test server address');
    const socket = new WebSocket(`ws://127.0.0.1:${address.port}/agent/ws`, {
      headers: { authorization: 'Bearer abcdefgh' },
    });
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve());
      socket.once('error', reject);
    });
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
    const closeStartedAt = Date.now();
    await app.close();
    await Promise.race([
      closed,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('socket stayed open')), 500),
      ),
    ]);
    expect(Date.now() - closeStartedAt).toBeLessThan(500);
  });
});

describe('MachineHub typed action lifecycle', () => {
  it('rejects stale action dispatch using fresh heartbeat age without creating work', async () => {
    let now = Date.parse('2026-09-15T12:00:00.000Z');
    const events: MachineAuditEvent[] = [];
    const actionStore = new InMemoryMachineActionStore();
    const hub = new MachineHub({
      store: new InMemoryMachineStore(),
      actionStore,
      staleAfterMs: 1_000,
      now: () => now,
      eventSink: { emit: (event) => events.push(event) },
    });
    const socket = new FakeSocket();
    await connectActionAgent(hub, socket);
    expect(hub.getActiveSession('machine-actions')?.status).toBe('ONLINE');
    const sentBeforeDispatch = socket.sent.length;

    now += 1_001;

    await expect(
      hub.requestAction('machine-actions', { kind: 'repo.status', targetId: 'repo' }),
    ).rejects.toMatchObject({ name: 'MachineActionDispatchError', code: 'machine_offline' });
    expect(await actionStore.listForMachine('machine-actions')).toHaveLength(0);
    expect(hub.getActiveSession('machine-actions')?.status).toBe('STALE');
    expect(socket.sent).toHaveLength(sentBeforeDispatch);
    expect(events.filter((event) => event.type === 'agent.stale')).toHaveLength(1);

    await expect(
      hub.requestAction('machine-actions', { kind: 'repo.status', targetId: 'repo' }),
    ).rejects.toMatchObject({ name: 'MachineActionDispatchError', code: 'machine_offline' });
    expect(events.filter((event) => event.type === 'agent.stale')).toHaveLength(1);
  });

  it('allows action dispatch again after a fresh heartbeat recovers a stale session', async () => {
    let now = Date.parse('2026-09-15T12:00:00.000Z');
    const actionStore = new InMemoryMachineActionStore();
    const hub = new MachineHub({
      store: new InMemoryMachineStore(),
      actionStore,
      staleAfterMs: 1_000,
      now: () => now,
    });
    const socket = new FakeSocket();
    await connectActionAgent(hub, socket);
    now += 1_001;

    await expect(
      hub.requestAction('machine-actions', { kind: 'repo.status', targetId: 'repo' }),
    ).rejects.toMatchObject({ name: 'MachineActionDispatchError', code: 'machine_offline' });
    expect(hub.getActiveSession('machine-actions')?.status).toBe('STALE');

    socket.message({
      type: 'agent.heartbeat',
      protocolVersion: AGENT_PROTOCOL_VERSION,
      sequence: 2,
      sentAt: telemetry.capturedAt,
      telemetry,
    });
    await flushMessages();
    expect(hub.getActiveSession('machine-actions')?.status).toBe('ONLINE');

    const action = await hub.requestAction('machine-actions', {
      kind: 'repo.status',
      targetId: 'repo',
    });
    expect(action.status).toBe('PENDING');
    expect(socket.sent.some((frame) => JSON.parse(frame).type === 'agent.action.request')).toBe(
      true,
    );
  });

  it('correlates accepted and terminal results without exposing local mappings', async () => {
    const actionStore = new InMemoryMachineActionStore();
    const hub = new MachineHub({
      store: new InMemoryMachineStore(),
      actionStore,
    });
    const socket = new FakeSocket();
    await connectActionAgent(hub, socket);
    const action = await hub.requestAction('machine-actions', {
      kind: 'repo.status',
      targetId: 'repo',
    });
    const wireRequest = JSON.parse(socket.sent.at(-1)!);
    expect(wireRequest).toMatchObject({
      type: 'agent.action.request',
      action: { kind: 'repo.status', targetId: 'repo' },
    });
    expect(JSON.stringify(wireRequest)).not.toContain('/');
    expect(wireRequest.command).toBeUndefined();
    expect(action.status).toBe('PENDING');

    socket.message({
      type: 'agent.action.accepted',
      protocolVersion: AGENT_PROTOCOL_VERSION,
      actionId: action.actionId,
      acceptedAt: telemetry.capturedAt,
    });
    await flushMessages();
    expect(await actionStore.get(action.actionId)).toMatchObject({ status: 'RUNNING' });
    socket.message({
      type: 'agent.action.result',
      protocolVersion: AGENT_PROTOCOL_VERSION,
      actionId: action.actionId,
      kind: 'repo.status',
      targetId: 'repo',
      policyRevision: `sha256:${'a'.repeat(64)}`,
      status: 'succeeded',
      completedAt: telemetry.capturedAt,
      result: {
        kind: 'repo.status',
        targetId: 'repo',
        branch: 'main',
        detached: false,
        dirty: false,
        ahead: 0,
        behind: 0,
        staged: 0,
        unstaged: 0,
        untracked: 0,
      },
    });
    await flushMessages();
    expect(await actionStore.get(action.actionId)).toMatchObject({ status: 'SUCCEEDED' });
  });

  it('interrupts active actions on disconnect and never replays them after reconnect', async () => {
    const actionStore = new InMemoryMachineActionStore();
    const hub = new MachineHub({ store: new InMemoryMachineStore(), actionStore });
    const first = new FakeSocket();
    await connectActionAgent(hub, first);
    const action = await hub.requestAction('machine-actions', {
      kind: 'repo.status',
      targetId: 'repo',
    });
    first.message({
      type: 'agent.action.accepted',
      protocolVersion: AGENT_PROTOCOL_VERSION,
      actionId: action.actionId,
      acceptedAt: telemetry.capturedAt,
    });
    await flushMessages();
    first.emitClose();
    await flushMessages();
    expect(await actionStore.get(action.actionId)).toMatchObject({ status: 'INTERRUPTED' });

    const second = new FakeSocket();
    await connectActionAgent(hub, second);
    expect(second.sent.some((frame) => JSON.parse(frame).type === 'agent.action.request')).toBe(
      false,
    );
  });

  it('interrupts active actions during bounded Hub shutdown', async () => {
    const actionStore = new InMemoryMachineActionStore();
    const hub = new MachineHub({
      store: new InMemoryMachineStore(),
      actionStore,
      shutdownGraceMs: 10,
    });
    const socket = new FakeSocket();
    await connectActionAgent(hub, socket);
    const action = await hub.requestAction('machine-actions', {
      kind: 'repo.status',
      targetId: 'repo',
    });
    socket.message({
      type: 'agent.action.accepted',
      protocolVersion: AGENT_PROTOCOL_VERSION,
      actionId: action.actionId,
      acceptedAt: telemetry.capturedAt,
    });
    await flushMessages();
    await hub.close();
    expect(await actionStore.get(action.actionId)).toMatchObject({
      status: 'INTERRUPTED',
      error: { code: 'interrupted' },
    });
  });

  it('interrupts old-session actions when a replacement session connects', async () => {
    const actionStore = new InMemoryMachineActionStore();
    const hub = new MachineHub({
      store: new InMemoryMachineStore(),
      actionStore,
      shutdownGraceMs: 10,
    });
    const first = new FakeSocket();
    await connectActionAgent(hub, first);
    const action = await hub.requestAction('machine-actions', {
      kind: 'repo.status',
      targetId: 'repo',
    });
    first.message({
      type: 'agent.action.accepted',
      protocolVersion: AGENT_PROTOCOL_VERSION,
      actionId: action.actionId,
      acceptedAt: telemetry.capturedAt,
    });
    await flushMessages();

    const replacement = new FakeSocket();
    await connectActionAgent(hub, replacement);
    expect(await actionStore.get(action.actionId)).toMatchObject({ status: 'INTERRUPTED' });
    expect(
      replacement.sent.some((frame) => JSON.parse(frame).type === 'agent.action.request'),
    ).toBe(false);
  });

  it('serves action records through the typed API', async () => {
    const auth = await createAuthenticatedTestContext();
    const hub = new MachineHub({
      store: new InMemoryMachineStore(),
      actionStore: new InMemoryMachineActionStore(),
    });
    const socket = new FakeSocket();
    await connectActionAgent(hub, socket);
    const app = buildApp(undefined, { machineHub: hub, authService: auth.authService });
    const created = await app.inject({
      method: 'POST',
      url: '/api/machines/machine-actions/actions',
      headers: { cookie: auth.cookie },
      payload: { kind: 'repo.status', targetId: 'repo' },
    });
    const record = created.json() as MachineActionRecord;
    const fetched = await app.inject({
      method: 'GET',
      url: `/api/actions/${record.actionId}`,
      headers: { cookie: auth.cookie },
    });
    const listed = await app.inject({
      method: 'GET',
      url: '/api/machines/machine-actions/actions',
      headers: { cookie: auth.cookie },
    });
    await app.close();
    expect(created.statusCode).toBe(202);
    expect(fetched.statusCode).toBe(200);
    expect(listed.statusCode).toBe(200);
    expect(listed.json().actions).toHaveLength(1);
  });

  it('rejects targets that are not in the Agent advertised catalog before dispatch', async () => {
    const auth = await createAuthenticatedTestContext();
    const hub = new MachineHub({
      store: new InMemoryMachineStore(),
      actionStore: new InMemoryMachineActionStore(),
      shutdownGraceMs: 10,
    });
    const socket = new FakeSocket();
    await connectActionAgent(hub, socket);
    const app = buildApp(undefined, { machineHub: hub, authService: auth.authService });
    const response = await app.inject({
      method: 'POST',
      url: '/api/machines/machine-actions/actions',
      headers: { cookie: auth.cookie },
      payload: { kind: 'repo.status', targetId: 'not-advertised' },
    });
    await app.close();
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: { code: 'target_not_found' } });
    expect(socket.sent.some((frame) => JSON.parse(frame).type === 'agent.action.request')).toBe(
      false,
    );
  });
});
