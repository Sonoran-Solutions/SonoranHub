import {
  importCommitResponseSchema,
  importPreviewResponseSchema,
  LINEAR_CSV_MAX_BYTES,
  linearApiPreviewRequestSchema,
  linearCommitRequestSchema,
  linearCsvPreviewRequestSchema,
  linearProjectsListRequestSchema,
  linearProjectsListResponseSchema,
} from '@sonoran-hub/contracts';
import type { FastifyError, FastifyInstance } from 'fastify';

import {
  LinearGraphqlClient,
  loadApiBundle,
  parseLinearCsv,
  type LinearApiClient,
} from './linearImport.js';
import type { LinearImportStore } from './linearImportStore.js';
import { parseRequest, ResourceError } from './resourceErrors.js';

// A byte of CSV may expand into six bytes when escaped in the JSON envelope.
const csvBodyLimit = LINEAR_CSV_MAX_BYTES * 6 + 1024 * 1024;

export interface LinearImportRouteOptions {
  apiClient?: LinearApiClient;
  serverApiKey?: string;
  store?: LinearImportStore;
}

function readBody<T>(schema: Parameters<typeof parseRequest<T>>[0], value: unknown): T {
  try {
    return parseRequest(schema, value, 'invalid_body');
  } catch {
    throw new ResourceError(400, 'invalid_body', 'Linear import request is invalid');
  }
}

export function registerLinearImportRoutes(
  app: FastifyInstance,
  { apiClient = new LinearGraphqlClient(), serverApiKey, store }: LinearImportRouteOptions,
): void {
  const serverKey = serverApiKey?.trim();
  const hasServerApiKey = Boolean(serverKey);
  function key(provided?: string): string {
    const resolved = provided || serverKey;
    if (!resolved) {
      throw new ResourceError(400, 'linear_api_key_required', 'A Linear API key is required');
    }
    return resolved;
  }

  function importStore(): LinearImportStore {
    if (!store)
      throw new ResourceError(503, 'linear_import_unavailable', 'Linear import is unavailable');
    return store;
  }

  app.setErrorHandler((error: FastifyError, _request, reply) => {
    if (error instanceof ResourceError) {
      return reply
        .code(error.statusCode)
        .send({ error: { code: error.code, message: error.message } });
    }
    if (error.statusCode && error.statusCode < 500) {
      return reply.code(error.statusCode).send({
        error: { code: 'invalid_body', message: 'Linear import request could not be read' },
      });
    }
    return reply.code(503).send({
      error: { code: 'linear_import_unavailable', message: 'Linear import is unavailable' },
    });
  });

  app.get('/status', async () => ({ hasServerApiKey }));

  app.post('/projects', async (request) => {
    const input = readBody(linearProjectsListRequestSchema, request.body ?? {});
    const apiKey = key(input.apiKey);
    try {
      return linearProjectsListResponseSchema.parse({
        projects: await apiClient.listProjects(apiKey),
        hasServerApiKey,
      });
    } catch {
      throw new ResourceError(502, 'linear_api_error', 'Linear API request failed');
    }
  });

  app.post('/preview', async (request) => {
    const input = readBody(linearApiPreviewRequestSchema, request.body);
    const bundle = await loadApiBundle(apiClient, key(input.apiKey), input.linearProjectId);
    return importPreviewResponseSchema.parse(await importStore().preview(bundle, input));
  });

  app.post('/csv/preview', { bodyLimit: csvBodyLimit }, async (request) => {
    const input = readBody(linearCsvPreviewRequestSchema, request.body);
    const bundle = parseLinearCsv(input.csvText, input.targetProjectId);
    return importPreviewResponseSchema.parse(await importStore().preview(bundle, input));
  });

  app.post('/commit', { bodyLimit: csvBodyLimit }, async (request) => {
    const input = readBody(linearCommitRequestSchema, request.body);
    const bundle =
      input.source === 'linear_api'
        ? await loadApiBundle(apiClient, key(input.apiKey), input.linearProjectId)
        : parseLinearCsv(input.csvText, input.targetProjectId);
    return importCommitResponseSchema.parse(await importStore().commit(bundle, input));
  });
}
