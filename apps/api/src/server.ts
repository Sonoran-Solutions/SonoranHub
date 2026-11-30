import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildApp } from './app.js';
import { AuthService, parseCookieSecure, parseSessionTtlSeconds } from './auth.js';
import { InMemoryAuthStore, PostgresAuthStore } from './authStore.js';
import {
  ConnectorService,
  createConnectorCredentialChecker,
  parseConnectorEnvironment,
} from './connector.js';
import { InMemoryConnectorStore, PostgresConnectorStore } from './connectorStore.js';
import { createCapacityRuntime } from './capacity.js';
import { parseAllowedOrigins } from './cors.js';
import { PostgresMachineStore } from './machines.js';
import { PostgresMachineActionStore } from './actions.js';
import {
  InMemoryRunStore,
  PostgresRunStore,
  createRunRetentionManager,
  parseRunRetentionDays,
} from './runStore.js';
import { LinearImportStore } from './linearImportStore.js';
import { InMemoryProjectStore } from './projectStore.js';
import { createProjectsRuntime } from './projects.js';
import { PostgresTicketStore } from './ticketStore.js';
import { resolveWebDistDir } from './staticSpa.js';
import { createStructuredLogger, loadConfig } from '@sonoran-hub/config';
import pg from 'pg';

// Automatically load .env from current directory or workspace root
for (const envCandidate of ['.env', '../../.env', '../.env']) {
  const resolved = path.resolve(process.cwd(), envCandidate);
  if (fs.existsSync(resolved)) {
    try {
      if (typeof process.loadEnvFile === 'function') {
        process.loadEnvFile(resolved);
      }
    } catch {
      // ignore
    }
    break;
  }
}

import {
  InMemoryGitHubWebhookDeliveryStore,
  PostgresGitHubWebhookDeliveryStore,
  createWebhookRetentionManager,
  parseWebhookRetentionHours,
} from './webhookDeliveryStore.js';
import { GitHubRefreshCoordinator } from './refreshCoordinator.js';

const { Pool } = pg;

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '127.0.0.1';
const config = loadConfig(process.env, { defaultServiceName: 'sonoran-hub-api' });
const logger = createStructuredLogger({ serviceName: config.serviceName, level: config.logLevel });
const capacity = createCapacityRuntime({ environment: process.env, config, logger });
const machinePool = process.env.DATABASE_URL?.trim()
  ? new Pool({ connectionString: process.env.DATABASE_URL })
  : undefined;
const projectBackend = machinePool ?? new InMemoryProjectStore();
const projects = createProjectsRuntime({
  environment: process.env,
  config,
  logger,
  pool: machinePool,
  store: projectBackend instanceof InMemoryProjectStore ? projectBackend : undefined,
  ticketStore: machinePool ? new PostgresTicketStore(machinePool) : undefined,
});

const authStore = machinePool ? new PostgresAuthStore(machinePool) : new InMemoryAuthStore();
const authService = new AuthService({
  store: authStore,
  sessionTtlSeconds: parseSessionTtlSeconds(process.env.SONORAN_SESSION_TTL_SECONDS),
  cookieSecure: parseCookieSecure(process.env),
});

const connectorSettings = parseConnectorEnvironment(process.env);
const connector = connectorSettings
  ? new ConnectorService(
      {
        ...connectorSettings,
        store: machinePool ? new PostgresConnectorStore(machinePool) : new InMemoryConnectorStore(),
      },
      createConnectorCredentialChecker(authService),
    )
  : undefined;

const serverDir = path.dirname(fileURLToPath(import.meta.url));
const webDistDir = resolveWebDistDir({
  envValue: process.env.WEB_DIST_DIR,
  defaultDir: path.resolve(serverDir, '../../web/dist'),
});

const webhookDeliveryStore = machinePool
  ? new PostgresGitHubWebhookDeliveryStore(machinePool)
  : new InMemoryGitHubWebhookDeliveryStore();

const retentionHours = parseWebhookRetentionHours(
  process.env.GITHUB_WEBHOOK_DELIVERY_RETENTION_HOURS,
);

const webhookRetention = createWebhookRetentionManager({
  store: webhookDeliveryStore,
  retentionHours,
  logger,
});

const runStore = machinePool ? new PostgresRunStore(machinePool) : new InMemoryRunStore();
const runRetention = createRunRetentionManager({
  store: runStore,
  retentionDays: parseRunRetentionDays(process.env.SONORAN_RUNS_RETENTION_DAYS),
  logger,
});

const webhookCoordinator = new GitHubRefreshCoordinator({
  refreshHandler: async (owner, repo) => projects.service.refreshRepository(owner, repo),
  logger,
});

const app = buildApp(config, {
  capacityService: capacity.service,
  projectService: projects.service,
  linearImportStore: new LinearImportStore(projectBackend),
  linearApiKey: process.env.LINEAR_API_KEY,
  allowedOrigins: parseAllowedOrigins(process.env.WEB_ORIGIN),
  machineStore: machinePool ? new PostgresMachineStore(machinePool) : undefined,
  machineActionStore: machinePool ? new PostgresMachineActionStore(machinePool) : undefined,
  runStore,
  agentToken: process.env.SONORAN_AGENT_TOKEN,
  webhookSecret: process.env.GITHUB_WEBHOOK_SECRET,
  webhookDeliveryStore,
  refreshCoordinator: webhookCoordinator,
  authService,
  webDistDir,
  connector,
});

app.addHook('onClose', async () => {
  runRetention.stop();
  webhookRetention.stop();
  await webhookCoordinator.stop();
  projects.stop();
  await capacity.stop();
  await machinePool?.end();
});

try {
  const bootstrapUsername = process.env.SONORAN_OWNER_USERNAME?.trim();
  const bootstrapPasswordHash = process.env.SONORAN_OWNER_PASSWORD_HASH?.trim();
  const forceReset = process.env.SONORAN_OWNER_FORCE_RESET?.trim().toLowerCase() === 'true';
  if (bootstrapUsername && bootstrapPasswordHash) {
    await authService.ensureOwnerAccount({
      username: bootstrapUsername,
      passwordHash: bootstrapPasswordHash,
      forceReset,
    });
    logger.info('auth.owner_bootstrapped', {
      metadata: { username: bootstrapUsername, forceReset },
    });
  } else if (bootstrapUsername || bootstrapPasswordHash) {
    logger.warn('auth.owner_bootstrap_incomplete', {
      metadata: {
        message:
          'Both SONORAN_OWNER_USERNAME and SONORAN_OWNER_PASSWORD_HASH must be set for startup owner bootstrap',
      },
    });
  }

  await projects.start();
  await app.listen({ host, port });
  if (connector) {
    logger.info('connector.enabled', { metadata: { mcpUrl: connector.resourceUrl } });
  }
  await capacity.start();
  await webhookRetention.start();
  await runRetention.start();
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await app.close();
    } catch {
      logger.error('api.shutdown_failed', { metadata: { error: 'API shutdown failed' } });
      process.exitCode = 1;
    }
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
} catch {
  logger.error('api.start_failed', { metadata: { error: 'API startup failed' } });
  runRetention.stop();
  webhookRetention.stop();
  await webhookCoordinator.stop();
  projects.stop();
  await capacity.stop();
  await machinePool?.end();
  process.exitCode = 1;
}
