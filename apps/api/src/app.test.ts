import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { loadConfig, parseCorrelationId } from '@sonoran-hub/config';
import {
  CapacityAdapterRegistry,
  CapacityCoordinator,
  CapacityService,
  CapacitySnapshotStoreError,
  InMemoryCapacitySnapshotStore,
  type CapacityProviderAdapter,
} from '@sonoran-hub/ai-capacity';
import type { CapacityCollectionResult } from '@sonoran-hub/contracts';

import { buildApp } from './app.js';
import { GitHubRefreshCoordinator } from './refreshCoordinator.js';
import { createAuthenticatedTestContext } from './testAuth.js';

describe('API health endpoint', () => {
  let app: ReturnType<typeof buildApp>;

  beforeEach(() => {
    app = buildApp();
  });

  afterEach(async () => {
    await app.close();
  });

  it('returns structured healthy status with a generated request ID', async () => {
    const response = await app.inject({ method: 'GET', url: '/health' });
    const requestId = response.headers['x-request-id'];

    expect(response.statusCode).toBe(200);
    expect(requestId).toEqual(expect.any(String));
    expect(parseCorrelationId(requestId)).toBe(requestId);
    expect(response.json()).toEqual({
      status: 'ok',
      service: 'sonoran-hub-api',
    });
  });

  it('preserves a valid incoming request ID', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { 'x-request-id': 'test-request-123' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-request-id']).toBe('test-request-123');
  });

  it('replaces an invalid incoming request ID with a safe generated ID', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { 'x-request-id': 'unsafe request id with spaces' },
    });
    const requestId = response.headers['x-request-id'];

    expect(response.statusCode).toBe(200);
    expect(requestId).not.toBe('unsafe request id with spaces');
    expect(parseCorrelationId(requestId)).toBe(requestId);
  });
});

describe('API CORS', () => {
  it('allows a configured origin and omits the header for arbitrary origins', async () => {
    const app = buildApp(testConfig, { allowedOrigins: ['https://trusted.example'] });

    const allowed = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { origin: 'https://trusted.example' },
    });
    const arbitrary = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { origin: 'https://arbitrary.example' },
    });
    await app.close();

    expect(allowed.headers['access-control-allow-origin']).toBe('https://trusted.example');
    expect(allowed.headers['access-control-allow-credentials']).toBe('true');
    expect(allowed.headers.vary).toBe('Origin');
    expect(arbitrary.headers['access-control-allow-origin']).toBeUndefined();
    expect(arbitrary.headers['access-control-allow-credentials']).toBeUndefined();
  });

  it('handles OPTIONS preflight cleanly for allowed origins', async () => {
    const app = buildApp(testConfig, { allowedOrigins: ['https://trusted.example'] });

    const preflight = await app.inject({
      method: 'OPTIONS',
      url: '/api/machines',
      headers: { origin: 'https://trusted.example' },
    });
    await app.close();

    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe('https://trusted.example');
    expect(preflight.headers['access-control-allow-credentials']).toBe('true');
    expect(preflight.headers['access-control-allow-methods']).toContain('POST');
    expect(preflight.headers['access-control-allow-headers']).toBe('content-type');
  });

  it('allows the documented local development origins by default', async () => {
    const app = buildApp(testConfig);

    const loopback = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { origin: 'http://127.0.0.1:5173' },
    });
    const localhost = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { origin: 'http://localhost:5173' },
    });
    await app.close();

    expect(loopback.headers['access-control-allow-origin']).toBe('http://127.0.0.1:5173');
    expect(localhost.headers['access-control-allow-origin']).toBe('http://localhost:5173');
  });
});

const testConfig = loadConfig(
  { NODE_ENV: 'test', LOG_LEVEL: 'silent', SERVICE_NAME: 'sonoran-hub-api' },
  { defaultServiceName: 'sonoran-hub-api' },
);
const collectedAt = '2026-09-14T12:00:00.000Z';

class TestCapacityAdapter implements CapacityProviderAdapter {
  constructor(
    readonly id: string,
    private readonly collection: CapacityCollectionResult,
    private readonly available = true,
  ) {}

  async probe() {
    return {
      providerId: this.id,
      available: this.available,
      checkedAt: collectedAt,
      ...(this.available ? {} : { reason: 'Provider probe unavailable' }),
    };
  }

  async collect() {
    return this.collection;
  }
}

function testCollection(provider: string): CapacityCollectionResult {
  return {
    collectedAt,
    resources: [
      {
        id: `${provider}-wallet`,
        provider,
        kind: 'wallet',
        name: `${provider} wallet`,
        remaining: 12.5,
        unit: 'usd',
        status: 'available',
        source: 'official_api',
        collectedAt,
        freshness: 'fresh',
      },
    ],
  };
}

function serviceWith(...adapters: readonly CapacityProviderAdapter[]) {
  const registry = new CapacityAdapterRegistry();
  for (const adapter of adapters) {
    registry.register(adapter);
  }
  const coordinator = new CapacityCoordinator(registry, { now: () => collectedAt });
  return new CapacityService(coordinator, new InMemoryCapacitySnapshotStore(), {
    now: () => collectedAt,
    staleAfterMs: 300_000,
  });
}

describe('Capacity API', () => {
  it('returns known providers with null snapshots for an empty database', async () => {
    const auth = await createAuthenticatedTestContext();
    const service = serviceWith(
      new TestCapacityAdapter('deepseek', testCollection('deepseek')),
      new TestCapacityAdapter('openrouter', testCollection('openrouter')),
    );
    const app = buildApp(testConfig, { capacityService: service, authService: auth.authService });

    const response = await app.inject({
      method: 'GET',
      url: '/api/capacity',
      headers: { cookie: auth.cookie },
    });
    await app.close();

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      providers: [
        { providerId: 'deepseek', snapshot: null, health: { providerId: 'deepseek' } },
        { providerId: 'openrouter', snapshot: null, health: { providerId: 'openrouter' } },
      ],
    });
  });

  it('returns current partial provider state and persisted history', async () => {
    const auth = await createAuthenticatedTestContext();
    const service = serviceWith(
      new TestCapacityAdapter('deepseek', testCollection('deepseek'), false),
    );
    await service.refresh('deepseek');
    const app = buildApp(testConfig, { capacityService: service, authService: auth.authService });

    const current = await app.inject({
      method: 'GET',
      url: '/api/capacity',
      headers: { cookie: auth.cookie },
    });
    const history = await app.inject({
      method: 'GET',
      url: '/api/capacity/history?provider=deepseek&limit=1',
      headers: { cookie: auth.cookie },
    });
    await app.close();

    expect(current.statusCode).toBe(200);
    expect(current.json()).toMatchObject({
      providers: [
        {
          providerId: 'deepseek',
          snapshot: { provider: 'deepseek', resources: [{ remaining: 12.5 }] },
          health: {
            available: false,
            lastProbeFailure: { code: 'unavailable' },
          },
        },
      ],
    });
    expect(history.statusCode).toBe(200);
    expect(history.json().snapshots).toHaveLength(1);
  });

  it('validates history filters, enforces the maximum, and maps storage failures safely', async () => {
    const auth = await createAuthenticatedTestContext();
    const service = serviceWith(
      new TestCapacityAdapter('openrouter', testCollection('openrouter')),
    );
    const app = buildApp(testConfig, { capacityService: service, authService: auth.authService });

    const invalid = await app.inject({
      method: 'GET',
      url: '/api/capacity/history?limit=101',
      headers: { cookie: auth.cookie },
    });
    const badSince = await app.inject({
      method: 'GET',
      url: '/api/capacity/history?since=tomorrow',
      headers: { cookie: auth.cookie },
    });
    await app.close();

    expect(invalid.statusCode).toBe(400);
    expect(badSince.statusCode).toBe(400);

    const failingStore = {
      async save() {
        return undefined;
      },
      async latest() {
        throw new CapacitySnapshotStoreError();
      },
      async history() {
        throw new CapacitySnapshotStoreError();
      },
    };
    const failingCoordinator = new CapacityCoordinator(new CapacityAdapterRegistry());
    const failingService = new CapacityService(failingCoordinator, failingStore);
    const failingApp = buildApp(testConfig, {
      capacityService: failingService,
      authService: auth.authService,
    });
    const failingCurrent = await failingApp.inject({
      method: 'GET',
      url: '/api/capacity',
      headers: { cookie: auth.cookie },
    });
    const failingHistory = await failingApp.inject({
      method: 'GET',
      url: '/api/capacity/history',
      headers: { cookie: auth.cookie },
    });
    await failingApp.close();

    expect(failingCurrent.statusCode).toBe(503);
    expect(failingHistory.statusCode).toBe(503);
    expect(failingCurrent.body).not.toContain('password');
  });
});

describe('API shutdown lifecycle', () => {
  it('bounds shutdown time when an in-flight webhook refresh hangs', async () => {
    let refreshStarted = false;
    let hangPromiseResolve: (() => void) | undefined;
    const coordinator = new GitHubRefreshCoordinator({
      debounceMs: 5,
      shutdownGraceMs: 50,
      refreshHandler: async () => {
        refreshStarted = true;
        await new Promise<void>((resolve) => {
          hangPromiseResolve = resolve;
        });
      },
    });

    const app = buildApp(testConfig, { refreshCoordinator: coordinator });
    coordinator.scheduleRefresh('Sonoran-Solutions', 'SonoranHub');

    // Wait until the refresh has started
    const startMs = Date.now();
    while (!refreshStarted && Date.now() - startMs < 1000) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(refreshStarted).toBe(true);

    const closeStart = Date.now();
    await app.close();
    const closeDuration = Date.now() - closeStart;

    // Shutdown should finish around shutdownGraceMs (50ms), well below 500ms
    expect(closeDuration).toBeLessThan(500);

    // Clean up hung promise
    hangPromiseResolve?.();
  });
});
