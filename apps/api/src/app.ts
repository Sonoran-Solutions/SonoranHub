import { type IncomingMessage } from 'node:http';
import { type Socket } from 'node:net';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';

import {
  createCorrelationId,
  loadConfig,
  parseCorrelationId,
  redactMetadata,
  type AppConfig,
} from '@sonoran-hub/config';
import {
  activeSessionsResponseSchema,
  authSessionResponseSchema,
  capacityCurrentResponseSchema,
  capacityHistoryResponseSchema,
  capacityTimestampSchema,
  changePasswordInputSchema,
  loginInputSchema,
  machineActionInputSchema,
  machineActionResponseSchema,
  machineActionsResponseSchema,
  machinesResponseSchema,
  projectIdSchema,
  runsQuerySchema,
  runsResponseSchema,
  serviceHealthSchema,
  ticketIdSchema,
  type CapacitySnapshot,
} from '@sonoran-hub/contracts';

import {
  MAX_HISTORY_LIMIT,
  CapacitySnapshotStoreError,
  CapacityService,
} from '@sonoran-hub/ai-capacity';

import {
  AuthService,
  isAllowedCsrfOrigin,
  serializeClearSessionCookie,
  serializeSessionCookie,
  type AuthenticatedSession,
} from './auth.js';
import { type AuthStore } from './authStore.js';
import { registerConnectorRoutes, type ConnectorService } from './connector.js';
import { DEFAULT_WEB_ORIGINS } from './cors.js';
import {
  createAgentWebSocketServer,
  MachineActionDispatchError,
  MachineHub,
  type MachineActionDispatchErrorCode,
  type MachineEventSink,
  type MachineStore,
} from './machines.js';
import { type MachineActionStore } from './actions.js';
import type { ProjectStore } from './projectStore.js';
import { registerProjectRoutes, type ProjectService } from './projects.js';
import { sendResourceError } from './resourceErrors.js';
import type { RunStore } from './runStore.js';
import type { TicketStore } from './ticketStore.js';
import { registerTicketRoutes } from './tickets.js';
import { createStaticSpaHandler, isReservedBackendPath } from './staticSpa.js';
import { registerGitHubWebhookRoutes } from './webhooks.js';
import {
  InMemoryGitHubWebhookDeliveryStore,
  type GitHubWebhookDeliveryStore,
} from './webhookDeliveryStore.js';
import { GitHubRefreshCoordinator } from './refreshCoordinator.js';
import type { LinearApiClient } from './linearImport.js';
import { registerLinearImportRoutes } from './linearImportRoutes.js';
import type { LinearImportStore } from './linearImportStore.js';

const STATE_CHANGING_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

interface ApiRouteConfig {
  readonly publicAuth?: boolean;
}

export interface BuildAppOptions {
  readonly capacityService?: CapacityService;
  readonly projectService?: ProjectService;
  readonly projectStore?: ProjectStore;
  readonly ticketStore?: TicketStore;
  readonly linearImportStore?: LinearImportStore;
  readonly linearApiClient?: LinearApiClient;
  readonly linearApiKey?: string;
  readonly allowedOrigins?: readonly string[];
  readonly machineStore?: MachineStore;
  readonly machineActionStore?: MachineActionStore;
  readonly runStore?: RunStore;
  readonly agentToken?: string;
  readonly machineHub?: MachineHub;
  readonly machineEventSink?: MachineEventSink;
  readonly webhookSecret?: string;
  readonly webhookDeliveryStore?: GitHubWebhookDeliveryStore;
  readonly refreshCoordinator?: GitHubRefreshCoordinator;
  readonly authStore?: AuthStore;
  readonly authService?: AuthService;
  readonly sessionTtlSeconds?: number;
  readonly cookieSecure?: boolean;
  readonly webDistDir?: string;
  /** Claude custom connector (OAuth + MCP). Off when undefined. */
  readonly connector?: ConnectorService;
}

export function buildApp(
  config: AppConfig = loadConfig(process.env, { defaultServiceName: 'sonoran-hub-api' }),
  options: BuildAppOptions = {},
): FastifyInstance {
  const app = Fastify({
    logger: {
      base: { service: config.serviceName },
      level: config.logLevel,
    },
    genReqId: (request) => {
      const requestHeader = request.headers['x-request-id'];
      const requestId = Array.isArray(requestHeader) ? requestHeader[0] : requestHeader;
      return parseCorrelationId(requestId) ?? createCorrelationId();
    },
  });
  const allowedOrigins = new Set(options.allowedOrigins ?? DEFAULT_WEB_ORIGINS);
  const authService =
    options.authService ??
    new AuthService({
      store: options.authStore,
      sessionTtlSeconds: options.sessionTtlSeconds,
      cookieSecure: options.cookieSecure ?? config.runtimeEnvironment === 'production',
    });
  const authenticatedRequests = new WeakMap<FastifyRequest, AuthenticatedSession>();
  const staticSpaHandler = options.webDistDir
    ? createStaticSpaHandler(options.webDistDir)
    : undefined;

  const resolvedProjectStore = options.projectStore ?? options.projectService?.store;
  const resolvedTicketStore = options.ticketStore ?? options.projectService?.ticketStore;

  const machineHub =
    options.machineHub ??
    new MachineHub({
      store: options.machineStore,
      actionStore: options.machineActionStore,
      runStore: options.runStore,
      projectStore: resolvedProjectStore,
      ticketStore: resolvedTicketStore,
      agentToken: options.agentToken,
      eventSink: options.machineEventSink ?? {
        emit: (event) => app.log.info({ event: event.type, ...event }, event.type),
      },
    });
  const agentWebSocketServer = createAgentWebSocketServer();

  const deliveryStore = options.webhookDeliveryStore ?? new InMemoryGitHubWebhookDeliveryStore();
  const refreshCoordinator =
    options.refreshCoordinator ??
    new GitHubRefreshCoordinator({
      refreshHandler: async (owner, repo) => {
        if (options.projectService) {
          await options.projectService.refreshRepository(owner, repo);
        }
      },
    });

  if (options.projectService) {
    registerGitHubWebhookRoutes(app, {
      webhookSecret: options.webhookSecret,
      deliveryStore,
      refreshCoordinator,
      projectService: options.projectService,
    });
  } else {
    app.post('/github/webhooks', async (_req, reply) => {
      reply.code(503);
      return {
        error: {
          code: 'github_webhook_unconfigured',
          message: 'GitHub webhook subsystem is unconfigured',
        },
      };
    });
  }

  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
    const origin = request.headers.origin;
    if (origin !== undefined) {
      reply.header('vary', 'Origin');
      if (allowedOrigins.has(origin)) {
        reply.header('access-control-allow-origin', origin);
        reply.header('access-control-allow-credentials', 'true');
      }
    }

    const rawUrl = request.raw.url ?? request.url;
    if (!rawUrl.startsWith('/')) {
      return reply.code(400).send({
        error: {
          code: 'invalid_request_target',
          message: 'Request target must be an origin-form path',
        },
      });
    }

    if (request.method === 'OPTIONS') {
      if (origin !== undefined && allowedOrigins.has(origin)) {
        reply.header('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
        reply.header('access-control-allow-headers', 'content-type');
        reply.header('access-control-max-age', '600');
      }
      return reply.code(204).send();
    }

    const matchedRouteUrl = request.routeOptions?.url;
    const rawPathname = extractPathname(rawUrl);
    const decodedPathname = decodePathname(rawPathname);
    const isApiRequest =
      (typeof matchedRouteUrl === 'string' && isApiPath(matchedRouteUrl)) ||
      isApiPath(rawPathname) ||
      (decodedPathname !== null && isApiPath(decodedPathname));
    if (!isApiRequest) {
      return;
    }

    reply.header('cache-control', 'no-store');

    if (STATE_CHANGING_METHODS.has(request.method) && origin !== undefined) {
      const allowed = isAllowedCsrfOrigin({
        origin,
        host: request.headers.host,
        forwardedHost: request.headers['x-forwarded-host'],
        forwardedProto: request.headers['x-forwarded-proto'],
        protocol: request.protocol,
        allowedOrigins,
      });
      if (!allowed) {
        return reply.code(403).send({
          error: {
            code: 'invalid_origin',
            message: 'Cross-origin request rejected',
          },
        });
      }
    }

    const routeConfig = request.routeOptions?.config as ApiRouteConfig | undefined;
    if (routeConfig?.publicAuth === true) {
      return;
    }

    const auth = await authService.authenticateCookie(request.headers.cookie);
    if (!auth) {
      return reply.code(401).send({
        error: {
          code: 'unauthorized',
          message: 'Authentication required',
        },
      });
    }
    authenticatedRequests.set(request, auth);
  });

  app.get('/health', async () => {
    return serviceHealthSchema.parse({
      status: 'ok',
      service: 'sonoran-hub-api',
    });
  });

  app.get('/api/auth/session', { config: { publicAuth: true } }, async (request) => {
    const configured = await authService.isConfigured();
    const auth = await authService.authenticateCookie(request.headers.cookie);
    if (!auth) {
      return authSessionResponseSchema.parse({
        authenticated: false,
        configured,
      });
    }
    return authSessionResponseSchema.parse({
      authenticated: true,
      configured: true,
      username: auth.account.username,
      sessionId: auth.session.id,
      expiresAt: auth.session.expiresAt,
    });
  });

  app.post('/api/auth/login', { config: { publicAuth: true } }, async (request, reply) => {
    const parsed = loginInputSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400);
      return {
        error: {
          code: 'invalid_login',
          message: 'Username and password are required',
        },
      };
    }

    const userAgentHeader = request.headers['user-agent'];
    const userAgent = Array.isArray(userAgentHeader) ? userAgentHeader[0] : userAgentHeader;
    const result = await authService.login({
      username: parsed.data.username,
      password: parsed.data.password,
      ip: request.ip,
      userAgent: userAgent ?? null,
    });

    if (!result.ok) {
      if (result.code === 'rate_limited') {
        reply.code(429);
        return {
          error: {
            code: 'rate_limited',
            message: 'Too many failed login attempts. Please try again later.',
          },
        };
      }
      if (result.code === 'auth_unconfigured') {
        reply.code(503);
        return {
          error: {
            code: 'auth_unconfigured',
            message: 'Owner account is not configured',
          },
        };
      }
      reply.code(401);
      return {
        error: {
          code: 'invalid_credentials',
          message: 'Invalid username or password',
        },
      };
    }

    reply.header(
      'set-cookie',
      serializeSessionCookie(result.token, {
        maxAgeSeconds: authService.sessionTtlSeconds,
        secure: authService.shouldUseSecureCookie(request.headers),
      }),
    );

    return authSessionResponseSchema.parse({
      authenticated: true,
      configured: true,
      username: result.account.username,
      sessionId: result.session.id,
      expiresAt: result.session.expiresAt,
    });
  });

  app.post('/api/auth/logout', async (request, reply) => {
    const auth = authenticatedRequests.get(request);
    if (auth) {
      await authService.logout(auth.session.id);
    }
    reply.header(
      'set-cookie',
      serializeClearSessionCookie({
        secure: authService.shouldUseSecureCookie(request.headers),
      }),
    );
    return authSessionResponseSchema.parse({
      authenticated: false,
      configured: true,
    });
  });

  app.post('/api/auth/logout-all', async (request, reply) => {
    const auth = authenticatedRequests.get(request);
    const revokedCount = auth ? await authService.logoutAll(auth.account.id) : 0;
    reply.header(
      'set-cookie',
      serializeClearSessionCookie({
        secure: authService.shouldUseSecureCookie(request.headers),
      }),
    );
    return {
      ok: true,
      revokedCount,
    };
  });

  app.get('/api/auth/sessions', async (request) => {
    const auth = authenticatedRequests.get(request);
    if (!auth) {
      return activeSessionsResponseSchema.parse({ sessions: [] });
    }
    const sessions = await authService.listActiveSessions(auth.account.id, auth.session.id);
    return activeSessionsResponseSchema.parse({ sessions });
  });

  app.post('/api/auth/change-password', async (request, reply) => {
    const parsed = changePasswordInputSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400);
      return {
        error: {
          code: 'invalid_password_change',
          message: 'Current password and a new password of at least 12 characters are required',
        },
      };
    }

    const auth = authenticatedRequests.get(request);
    if (!auth) {
      reply.code(401);
      return {
        error: {
          code: 'unauthorized',
          message: 'Authentication required',
        },
      };
    }

    const result = await authService.changePassword({
      accountId: auth.account.id,
      currentSessionId: auth.session.id,
      currentPassword: parsed.data.currentPassword,
      newPassword: parsed.data.newPassword,
    });
    if (!result.ok) {
      if (result.code === 'rate_limited') {
        reply.code(429);
        return {
          error: {
            code: 'rate_limited',
            message: 'Too many failed password change attempts. Please try again later.',
          },
        };
      }
      reply.code(401);
      return {
        error: {
          code: 'invalid_credentials',
          message: 'Current password is incorrect',
        },
      };
    }

    // A new password also cuts off the Claude connector; reconnect it from Claude afterwards.
    await options.connector?.revokeAll();

    return {
      ok: true,
      revokedSessions: result.revokedSessions,
    };
  });

  app.get('/api/connector/grants', async () => {
    const connector = options.connector;
    return {
      enabled: connector !== undefined,
      resourceUrl: connector?.resourceUrl ?? null,
      grants: connector ? await connector.listGrants() : [],
    };
  });

  app.post('/api/connector/revoke-all', async () => {
    return { ok: true, revokedTokens: (await options.connector?.revokeAll()) ?? 0 };
  });

  app.get('/api/machines', async (_request, reply) => {
    try {
      return machinesResponseSchema.parse(await machineHub.list());
    } catch {
      reply.code(503);
      return { error: { code: 'machines_unavailable', message: 'Machine data is unavailable' } };
    }
  });

  app.post<{ Params: { machineId: string } }>(
    '/api/machines/:machineId/actions',
    async (request, reply) => {
      const parsed = machineActionInputSchema.safeParse(request.body);
      if (!parsed.success) {
        reply.code(400);
        return { error: { code: 'invalid_action', message: 'Action request is invalid' } };
      }
      try {
        const action = await machineHub.requestAction(request.params.machineId, parsed.data);
        reply.code(202);
        return machineActionResponseSchema.parse(action);
      } catch (error) {
        if (error instanceof MachineActionDispatchError) {
          reply.code(actionDispatchStatusCode(error.code));
          return { error: { code: error.code, message: error.message } };
        }
        reply.code(503);
        return { error: { code: 'action_unavailable', message: 'Action dispatch is unavailable' } };
      }
    },
  );

  app.get<{ Params: { machineId: string } }>(
    '/api/machines/:machineId/actions',
    async (request, reply) => {
      try {
        return machineActionsResponseSchema.parse({
          actions: await machineHub.listActions(request.params.machineId),
        });
      } catch (error) {
        if (error instanceof MachineActionDispatchError) {
          reply.code(404);
          return { error: { code: error.code, message: error.message } };
        }
        reply.code(503);
        return { error: { code: 'action_unavailable', message: 'Action data is unavailable' } };
      }
    },
  );

  app.get<{ Params: { actionId: string } }>('/api/actions/:actionId', async (request, reply) => {
    const action = await machineHub.getAction(request.params.actionId);
    if (!action) {
      reply.code(404);
      return { error: { code: 'action_not_found', message: 'Action was not found' } };
    }
    return machineActionResponseSchema.parse(action);
  });

  app.get('/api/runs', async (request, reply) => {
    const parsed = runsQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      reply.code(400);
      return { error: { code: 'invalid_query', message: 'Runs query is invalid' } };
    }
    try {
      return runsResponseSchema.parse(await machineHub.listRuns(parsed.data));
    } catch {
      reply.code(503);
      return { error: { code: 'runs_unavailable', message: 'Run data is unavailable' } };
    }
  });

  app.get<{ Params: { projectId: string } }>(
    '/api/projects/:projectId/runs',
    async (request, reply) => {
      const parsedProjectId = projectIdSchema.safeParse(request.params.projectId);
      if (!parsedProjectId.success) {
        reply.code(400);
        return { error: { code: 'invalid_id', message: 'Project ID is invalid' } };
      }
      const parsedQuery = runsQuerySchema.safeParse(request.query);
      if (!parsedQuery.success) {
        reply.code(400);
        return { error: { code: 'invalid_query', message: 'Runs query is invalid' } };
      }
      try {
        if (
          resolvedProjectStore &&
          !(await resolvedProjectStore.getProject(parsedProjectId.data))
        ) {
          reply.code(404);
          return { error: { code: 'project_not_found', message: 'Project was not found' } };
        }
        return runsResponseSchema.parse(
          await machineHub.listRuns({ ...parsedQuery.data, projectId: parsedProjectId.data }),
        );
      } catch {
        reply.code(503);
        return { error: { code: 'runs_unavailable', message: 'Run data is unavailable' } };
      }
    },
  );

  app.get<{ Params: { ticketId: string } }>(
    '/api/tickets/:ticketId/runs',
    async (request, reply) => {
      const parsedTicketId = ticketIdSchema.safeParse(request.params.ticketId);
      if (!parsedTicketId.success) {
        reply.code(400);
        return { error: { code: 'invalid_id', message: 'Ticket ID is invalid' } };
      }
      const parsedQuery = runsQuerySchema.safeParse(request.query);
      if (!parsedQuery.success) {
        reply.code(400);
        return { error: { code: 'invalid_query', message: 'Runs query is invalid' } };
      }
      try {
        if (resolvedTicketStore && !(await resolvedTicketStore.getTicket(parsedTicketId.data))) {
          reply.code(404);
          return { error: { code: 'ticket_not_found', message: 'Ticket was not found' } };
        }
        return runsResponseSchema.parse(
          await machineHub.listRuns({ ...parsedQuery.data, ticketId: parsedTicketId.data }),
        );
      } catch {
        reply.code(503);
        return { error: { code: 'runs_unavailable', message: 'Run data is unavailable' } };
      }
    },
  );

  const loadCurrentCapacity = async () => {
    const service = options.capacityService;
    if (!service) {
      return capacityCurrentResponseSchema.parse({
        generatedAt: new Date().toISOString(),
        providers: [],
      });
    }
    const snapshots = await service.latest();
    const snapshotByProvider = new Map(
      snapshots.map((snapshot) => [snapshot.provider, markSnapshotFreshness(snapshot)]),
    );
    return capacityCurrentResponseSchema.parse({
      generatedAt: new Date().toISOString(),
      providers: service.listProviderIds().map((providerId) => ({
        providerId,
        snapshot: snapshotByProvider.get(providerId) ?? null,
        health: publicHealth(service.getHealth(providerId)),
      })),
    });
  };

  app.get('/api/capacity', async (_request, reply) => {
    try {
      return await loadCurrentCapacity();
    } catch {
      reply.code(503);
      return { error: { code: 'capacity_unavailable', message: 'Capacity data is unavailable' } };
    }
  });

  app.get<{ Querystring: { provider?: string; since?: string; limit?: string } }>(
    '/api/capacity/history',
    async (request, reply) => {
      const provider = request.query.provider;
      const since = request.query.since;
      const parsedLimit = request.query.limit === undefined ? 50 : Number(request.query.limit);
      if (
        (provider !== undefined && !provider.trim()) ||
        (since !== undefined && !capacityTimestampSchema.safeParse(since).success) ||
        !Number.isInteger(parsedLimit) ||
        parsedLimit < 1 ||
        parsedLimit > MAX_HISTORY_LIMIT
      ) {
        reply.code(400);
        return {
          error: {
            code: 'invalid_query',
            message: `provider, since, and limit (${MAX_HISTORY_LIMIT} maximum) are invalid`,
          },
        };
      }

      const service = options.capacityService;
      if (!service) {
        return capacityHistoryResponseSchema.parse({ snapshots: [] });
      }
      try {
        return capacityHistoryResponseSchema.parse({
          snapshots: await service.history({ providerId: provider, since, limit: parsedLimit }),
        });
      } catch (error) {
        if (error instanceof CapacitySnapshotStoreError) {
          reply.code(503);
          return {
            error: { code: 'capacity_unavailable', message: 'Capacity history is unavailable' },
          };
        }
        reply.code(400);
        return { error: { code: 'invalid_query', message: 'Capacity history query is invalid' } };
      }
    },
  );

  app.register(async (routes) => {
    routes.setErrorHandler(sendResourceError);
    const ticketStore = options.ticketStore ?? options.projectService?.ticketStore;
    registerProjectRoutes(routes, options.projectService, ticketStore);
    registerTicketRoutes(routes, ticketStore);
  });

  if (options.connector) {
    registerConnectorRoutes(app, {
      service: options.connector,
      toolContext: {
        projectService: options.projectService,
        ticketStore: resolvedTicketStore,
        listMachines: async () => machinesResponseSchema.parse(await machineHub.list()),
        listRuns: async (filter) => runsResponseSchema.parse(await machineHub.listRuns(filter)),
        loadCapacity: loadCurrentCapacity,
        logError: (error, toolName) =>
          app.log.error({ err: error, toolName }, 'Connector tool call failed'),
      },
    });
  }

  app.register(
    async (routes) => {
      registerLinearImportRoutes(routes, {
        apiClient: options.linearApiClient,
        serverApiKey: options.linearApiKey ?? process.env.LINEAR_API_KEY,
        store: options.linearImportStore,
      });
    },
    { prefix: '/api/imports/linear', logLevel: 'silent' },
  );

  app.setNotFoundHandler(async (request, reply) => {
    const rawPathname = extractPathname(request.raw.url ?? request.url);
    const decodedPathname = decodePathname(rawPathname);
    if (
      staticSpaHandler &&
      !isReservedBackendPath(rawPathname) &&
      (decodedPathname === null || !isReservedBackendPath(decodedPathname))
    ) {
      return staticSpaHandler(request, reply);
    }
    reply.code(404);
    return {
      error: {
        code: 'not_found',
        message: 'Route not found',
      },
    };
  });

  const upgradeHandler = (request: IncomingMessage, socket: Socket, head: Buffer) => {
    let pathname: string;
    try {
      pathname = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`)
        .pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname !== '/agent/ws') return;
    if (!machineHub.authenticate(request)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    agentWebSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
      machineHub.handleSocket(webSocket);
    });
  };
  app.server.on('upgrade', upgradeHandler);
  app.addHook('preClose', async () => {
    app.server.off('upgrade', upgradeHandler);
    await refreshCoordinator.stop();
    await machineHub.close();
  });
  app.addHook('onClose', async () => {
    await new Promise<void>((resolve) => agentWebSocketServer.close(() => resolve()));
  });

  return app;
}

function extractPathname(rawUrl: string): string {
  const queryIndex = rawUrl.indexOf('?');
  const hashIndex = rawUrl.indexOf('#');
  let end = rawUrl.length;
  if (queryIndex !== -1 && queryIndex < end) end = queryIndex;
  if (hashIndex !== -1 && hashIndex < end) end = hashIndex;
  return rawUrl.slice(0, end);
}

function decodePathname(pathname: string): string | null {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return null;
  }
}

function isApiPath(pathname: string): boolean {
  return pathname === '/api' || pathname.startsWith('/api/');
}

function publicHealth(health: ReturnType<CapacityService['getHealth']>) {
  if (!health) {
    return { providerId: 'unknown' };
  }
  return {
    providerId: health.providerId,
    ...(health.available === undefined ? {} : { available: health.available }),
    ...(health.lastProbe
      ? {
          lastProbe: {
            providerId: health.lastProbe.providerId,
            available: health.lastProbe.available,
            checkedAt: health.lastProbe.checkedAt,
            ...(health.lastProbe.reason ? { reason: safeMessage(health.lastProbe.reason) } : {}),
            ...(health.lastProbe.failure
              ? {
                  error: safeHealthError(
                    health.lastProbe.failure.message,
                    health.lastProbe.failure.code,
                  ),
                }
              : {}),
          },
        }
      : {}),
    ...(health.lastCollectionAttempt
      ? { lastCollectionAttempt: health.lastCollectionAttempt }
      : {}),
    ...(health.lastSuccessfulCollection
      ? { lastSuccessfulCollection: health.lastSuccessfulCollection }
      : {}),
    ...(health.lastProbeFailure
      ? {
          lastProbeFailure: safeHealthError(
            health.lastProbeFailure.message,
            health.lastProbeFailure.code,
          ),
        }
      : {}),
    ...(health.lastCollectionFailure
      ? {
          lastCollectionFailure: safeHealthError(
            health.lastCollectionFailure.message,
            health.lastCollectionFailure.code,
          ),
        }
      : {}),
    ...(health.lastError
      ? { lastError: safeHealthError(health.lastError.message, health.lastError.code) }
      : {}),
  };
}

function safeHealthError(message: string, code: string) {
  return { code, message: safeMessage(message) };
}

function safeMessage(message: string): string {
  const redacted = redactMetadata(message);
  return (typeof redacted === 'string' ? redacted : 'Capacity operation failed')
    .replace(/\s+/g, ' ')
    .slice(0, 300);
}

function actionDispatchStatusCode(code: MachineActionDispatchErrorCode): number {
  if (code === 'machine_not_found' || code === 'target_not_found') return 404;
  if (code === 'machine_offline' || code === 'action_busy') return 409;
  return 503;
}

function markSnapshotFreshness(snapshot: CapacitySnapshot): CapacitySnapshot {
  const now = Date.now();
  const resources = snapshot.resources.map((resource) => {
    if (
      resource.freshness === 'fresh' &&
      resource.staleAfter !== undefined &&
      Date.parse(resource.staleAfter) <= now
    ) {
      return { ...resource, freshness: 'stale' as const };
    }
    return resource;
  });
  const freshness = resources.some((resource) => resource.freshness === 'stale')
    ? ('stale' as const)
    : snapshot.freshness;
  return { ...snapshot, resources, freshness };
}
