import type {
  ActiveSessionsResponse,
  AuthSessionResponse,
  CapacityCurrentResponse,
  ChangePasswordInput,
  CreateProjectInput,
  CreateTicketCommentInput,
  CreateTicketInput,
  CreateTicketLinkInput,
  ImportCommitResponse,
  ImportPreviewResponse,
  LinearApiPreviewRequest,
  LinearCommitRequest,
  LinearCsvPreviewRequest,
  LinearProjectsListRequest,
  LinearProjectsListResponse,
  LoginInput,
  MachineActionInput,
  MachineActionRecord,
  MachineActionsResponse,
  MachinesResponse,
  ProjectDetailResponse,
  ProjectsResponse,
  RunsQuery,
  RunsResponse,
  TicketComment,
  TicketDetailResponse,
  TicketFilters,
  TicketLinkSummary,
  TicketsResponse,
  UpdateProjectInput,
  UpdateTicketInput,
} from '@sonoran-hub/contracts';

export const DEFAULT_API_BASE_URL = '/api';

export function resolveApiBaseUrl(configuredBaseUrl?: string): string {
  const trimmed = configuredBaseUrl?.trim().replace(/\/+$/, '');
  return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_API_BASE_URL;
}

export function getConfiguredApiBaseUrl(): string {
  const envValue = import.meta.env?.VITE_API_BASE_URL as string | undefined;
  return resolveApiBaseUrl(envValue);
}

export function buildApiUrl(path: string, configuredBaseUrl?: string): string {
  const baseUrl =
    configuredBaseUrl === undefined
      ? getConfiguredApiBaseUrl()
      : resolveApiBaseUrl(configuredBaseUrl);

  let normalizedPath = path.trim();
  if (!normalizedPath.startsWith('/')) {
    normalizedPath = `/${normalizedPath}`;
  }

  if (baseUrl.endsWith('/api')) {
    if (normalizedPath === '/api') {
      normalizedPath = '';
    } else if (normalizedPath.startsWith('/api/')) {
      normalizedPath = normalizedPath.slice('/api'.length);
    }
  }

  return `${baseUrl}${normalizedPath}`;
}

export interface ApiErrorOptions {
  readonly message: string;
  readonly status: number;
  readonly code: string;
  readonly requestId?: string;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId?: string;

  constructor(options: ApiErrorOptions) {
    super(options.message);
    this.name = 'ApiError';
    this.status = options.status;
    this.code = options.code;
    this.requestId = options.requestId;
  }
}

export type UnauthorizedListener = () => void;

const unauthorizedListeners = new Set<UnauthorizedListener>();

export function onUnauthorized(listener: UnauthorizedListener): () => void {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

function notifyUnauthorized(): void {
  for (const listener of unauthorizedListeners) {
    listener();
  }
}

export interface ApiFetchOptions extends Omit<RequestInit, 'body' | 'credentials'> {
  readonly json?: unknown;
  readonly body?: BodyInit | null;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly skipUnauthorizedHandler?: boolean;
  readonly ignoreInvalidCredentials401?: boolean;
}

interface ErrorEnvelope {
  readonly error?: {
    readonly code?: unknown;
    readonly message?: unknown;
  };
}

export async function apiFetch<T>(path: string, options: ApiFetchOptions = {}): Promise<T> {
  const {
    json,
    body,
    baseUrl,
    fetchImpl = globalThis.fetch,
    skipUnauthorizedHandler = false,
    ignoreInvalidCredentials401 = false,
    headers: initHeaders,
    ...restInit
  } = options;

  const headers = new Headers(initHeaders);
  if (!headers.has('accept')) {
    headers.set('accept', 'application/json');
  }

  let requestBody: BodyInit | null | undefined = body;
  if (json !== undefined) {
    if (!headers.has('content-type')) {
      headers.set('content-type', 'application/json');
    }
    requestBody = JSON.stringify(json);
  } else if (typeof body === 'string' && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }

  const url = buildApiUrl(path, baseUrl);
  const response = await fetchImpl(url, {
    ...restInit,
    credentials: 'same-origin',
    headers,
    ...(requestBody !== undefined ? { body: requestBody } : {}),
  });

  const requestId = response.headers.get('x-request-id') ?? undefined;
  const contentType = response.headers.get('content-type') ?? '';
  const isJson = contentType.toLowerCase().includes('application/json');

  let parsedBody: unknown;
  if (response.status !== 204) {
    if (isJson) {
      try {
        parsedBody = await response.json();
      } catch {
        parsedBody = undefined;
      }
    } else {
      const text = await response.text().catch(() => '');
      if (text.trim().startsWith('{') || text.trim().startsWith('[')) {
        try {
          parsedBody = JSON.parse(text) as unknown;
        } catch {
          parsedBody = undefined;
        }
      }
    }
  }

  if (!response.ok) {
    const envelope = (parsedBody ?? {}) as ErrorEnvelope;
    const code =
      typeof envelope.error?.code === 'string' && envelope.error.code.length > 0
        ? envelope.error.code
        : response.status === 401
          ? 'unauthorized'
          : `http_${response.status}`;
    const message =
      typeof envelope.error?.message === 'string' && envelope.error.message.length > 0
        ? envelope.error.message
        : `Request failed with status ${response.status}`;

    const shouldNotifyUnauthorized =
      response.status === 401 &&
      !skipUnauthorizedHandler &&
      !(ignoreInvalidCredentials401 && code === 'invalid_credentials');

    if (shouldNotifyUnauthorized) {
      notifyUnauthorized();
    }

    throw new ApiError({
      message,
      status: response.status,
      code,
      requestId,
    });
  }

  return parsedBody as T;
}

export function fetchAuthSession(signal?: AbortSignal): Promise<AuthSessionResponse> {
  return apiFetch<AuthSessionResponse>('/api/auth/session', { signal });
}

export function loginOwner(input: LoginInput): Promise<AuthSessionResponse> {
  return apiFetch<AuthSessionResponse>('/api/auth/login', {
    method: 'POST',
    json: input,
    skipUnauthorizedHandler: true,
  });
}

export function logoutSession(): Promise<AuthSessionResponse> {
  return apiFetch<AuthSessionResponse>('/api/auth/logout', {
    method: 'POST',
  });
}

export interface LogoutAllResponse {
  readonly ok: boolean;
  readonly revokedCount: number;
}

export function logoutAllSessions(): Promise<LogoutAllResponse> {
  return apiFetch<LogoutAllResponse>('/api/auth/logout-all', {
    method: 'POST',
  });
}

export function fetchActiveSessions(signal?: AbortSignal): Promise<ActiveSessionsResponse> {
  return apiFetch<ActiveSessionsResponse>('/api/auth/sessions', { signal });
}

export interface ChangePasswordResponse {
  readonly ok: boolean;
  readonly revokedSessions: number;
}

export function changeOwnerPassword(input: ChangePasswordInput): Promise<ChangePasswordResponse> {
  return apiFetch<ChangePasswordResponse>('/api/auth/change-password', {
    method: 'POST',
    json: input,
    ignoreInvalidCredentials401: true,
  });
}

export type ApiRequestOverrides = Pick<ApiFetchOptions, 'baseUrl' | 'fetchImpl' | 'signal'>;

function normalizeRequestOverrides(
  options?: AbortSignal | ApiRequestOverrides,
): ApiRequestOverrides {
  if (!options) {
    return {};
  }
  if (options instanceof AbortSignal) {
    return { signal: options };
  }
  return options;
}

export interface FetchProjectsOptions extends ApiRequestOverrides {
  readonly includeArchived?: boolean;
}

export function fetchProjects(
  options?: AbortSignal | FetchProjectsOptions,
): Promise<ProjectsResponse> {
  const normalized: FetchProjectsOptions =
    options instanceof AbortSignal ? { signal: options } : (options ?? {});
  const { includeArchived, ...requestOptions } = normalized;
  const query = includeArchived ? '?includeArchived=true' : '';
  return apiFetch<ProjectsResponse>(`/api/projects${query}`, requestOptions);
}

export function createProject(
  input: CreateProjectInput,
  options?: ApiRequestOverrides,
): Promise<ProjectDetailResponse> {
  return apiFetch<ProjectDetailResponse>('/api/projects', {
    ...options,
    method: 'POST',
    json: input,
  });
}

export function fetchProjectDetail(
  projectId: string,
  options?: AbortSignal | ApiRequestOverrides,
): Promise<ProjectDetailResponse> {
  return apiFetch<ProjectDetailResponse>(
    `/api/projects/${encodeURIComponent(projectId)}`,
    normalizeRequestOverrides(options),
  );
}

export function updateProject(
  projectId: string,
  input: UpdateProjectInput,
  options?: ApiRequestOverrides,
): Promise<ProjectDetailResponse> {
  return apiFetch<ProjectDetailResponse>(`/api/projects/${encodeURIComponent(projectId)}`, {
    ...options,
    method: 'PATCH',
    json: input,
  });
}

export function deleteProject(projectId: string, options?: ApiRequestOverrides): Promise<void> {
  return apiFetch<void>(`/api/projects/${encodeURIComponent(projectId)}`, {
    ...options,
    method: 'DELETE',
  });
}

export function buildTicketFiltersQuery(filters?: TicketFilters): string {
  if (!filters) {
    return '';
  }
  const params = new URLSearchParams();
  if (filters.status !== undefined) {
    params.set('status', filters.status);
  }
  if (filters.blocked !== undefined) {
    params.set('blocked', filters.blocked ? 'true' : 'false');
  }
  if (filters.priority !== undefined) {
    params.set('priority', filters.priority);
  }
  const label = filters.label?.trim();
  if (label) {
    params.set('label', label);
  }
  const q = filters.q?.trim();
  if (q) {
    params.set('q', q);
  }
  const serialized = params.toString();
  return serialized ? `?${serialized}` : '';
}

export function fetchProjectTickets(
  projectId: string,
  filters?: TicketFilters,
  options?: AbortSignal | ApiRequestOverrides,
): Promise<TicketsResponse> {
  const query = buildTicketFiltersQuery(filters);
  return apiFetch<TicketsResponse>(
    `/api/projects/${encodeURIComponent(projectId)}/tickets${query}`,
    normalizeRequestOverrides(options),
  );
}

export function createTicket(
  projectId: string,
  input: CreateTicketInput,
  options?: ApiRequestOverrides,
): Promise<TicketDetailResponse> {
  return apiFetch<TicketDetailResponse>(`/api/projects/${encodeURIComponent(projectId)}/tickets`, {
    ...options,
    method: 'POST',
    json: input,
  });
}

export function fetchTicketDetail(
  ticketId: string,
  options?: AbortSignal | ApiRequestOverrides,
): Promise<TicketDetailResponse> {
  return apiFetch<TicketDetailResponse>(
    `/api/tickets/${encodeURIComponent(ticketId)}`,
    normalizeRequestOverrides(options),
  );
}

export function updateTicket(
  ticketId: string,
  input: UpdateTicketInput,
  options?: ApiRequestOverrides,
): Promise<TicketDetailResponse> {
  return apiFetch<TicketDetailResponse>(`/api/tickets/${encodeURIComponent(ticketId)}`, {
    ...options,
    method: 'PATCH',
    json: input,
  });
}

export function deleteTicket(ticketId: string, options?: ApiRequestOverrides): Promise<void> {
  return apiFetch<void>(`/api/tickets/${encodeURIComponent(ticketId)}`, {
    ...options,
    method: 'DELETE',
  });
}

export interface TicketCommentResponse {
  readonly comment: TicketComment;
}

export function createTicketComment(
  ticketId: string,
  input: CreateTicketCommentInput,
  options?: ApiRequestOverrides,
): Promise<TicketCommentResponse> {
  return apiFetch<TicketCommentResponse>(`/api/tickets/${encodeURIComponent(ticketId)}/comments`, {
    ...options,
    method: 'POST',
    json: input,
  });
}

export function deleteTicketComment(
  ticketId: string,
  commentId: string,
  options?: ApiRequestOverrides,
): Promise<void> {
  return apiFetch<void>(
    `/api/tickets/${encodeURIComponent(ticketId)}/comments/${encodeURIComponent(commentId)}`,
    {
      ...options,
      method: 'DELETE',
    },
  );
}

export interface TicketLinkResponse {
  readonly link: TicketLinkSummary;
}

export function createTicketLink(
  ticketId: string,
  input: CreateTicketLinkInput,
  options?: ApiRequestOverrides,
): Promise<TicketLinkResponse> {
  return apiFetch<TicketLinkResponse>(`/api/tickets/${encodeURIComponent(ticketId)}/links`, {
    ...options,
    method: 'POST',
    json: input,
  });
}

export function deleteTicketLink(
  ticketId: string,
  linkId: string,
  options?: ApiRequestOverrides,
): Promise<void> {
  return apiFetch<void>(
    `/api/tickets/${encodeURIComponent(ticketId)}/links/${encodeURIComponent(linkId)}`,
    {
      ...options,
      method: 'DELETE',
    },
  );
}

export function fetchMachines(signal?: AbortSignal): Promise<MachinesResponse> {
  return apiFetch<MachinesResponse>('/api/machines', { signal });
}

export function fetchMachineActions(
  machineId: string,
  signal?: AbortSignal,
): Promise<MachineActionsResponse> {
  return apiFetch<MachineActionsResponse>(
    `/api/machines/${encodeURIComponent(machineId)}/actions`,
    { signal },
  );
}

export function requestMachineAction(
  machineId: string,
  input: MachineActionInput,
): Promise<MachineActionRecord> {
  return apiFetch<MachineActionRecord>(`/api/machines/${encodeURIComponent(machineId)}/actions`, {
    method: 'POST',
    json: input,
  });
}

export function fetchAction(actionId: string, signal?: AbortSignal): Promise<MachineActionRecord> {
  return apiFetch<MachineActionRecord>(`/api/actions/${encodeURIComponent(actionId)}`, { signal });
}

export function buildRunsQuery(filters?: RunsQuery): string {
  if (!filters) {
    return '';
  }
  const params = new URLSearchParams();
  const machineId = filters.machineId?.trim();
  if (machineId) {
    params.set('machineId', machineId);
  }
  const projectId = filters.projectId?.trim();
  if (projectId) {
    params.set('projectId', projectId);
  }
  const ticketId = filters.ticketId?.trim();
  if (ticketId) {
    params.set('ticketId', ticketId);
  }
  if (filters.status !== undefined) {
    params.set('status', filters.status);
  }
  const runner = filters.runner?.trim();
  if (runner) {
    params.set('runner', runner);
  }
  if (typeof filters.limit === 'number' && Number.isInteger(filters.limit) && filters.limit > 0) {
    params.set('limit', String(filters.limit));
  }
  const serialized = params.toString();
  return serialized ? `?${serialized}` : '';
}

export function fetchRuns(
  filters?: RunsQuery,
  options?: AbortSignal | ApiRequestOverrides,
): Promise<RunsResponse> {
  const query = buildRunsQuery(filters);
  return apiFetch<RunsResponse>(`/api/runs${query}`, normalizeRequestOverrides(options));
}

export function fetchProjectRuns(
  projectId: string,
  filters?: Omit<RunsQuery, 'projectId'>,
  options?: AbortSignal | ApiRequestOverrides,
): Promise<RunsResponse> {
  const query = buildRunsQuery(filters);
  return apiFetch<RunsResponse>(
    `/api/projects/${encodeURIComponent(projectId)}/runs${query}`,
    normalizeRequestOverrides(options),
  );
}

export function fetchTicketRuns(
  ticketId: string,
  filters?: Omit<RunsQuery, 'ticketId'>,
  options?: AbortSignal | ApiRequestOverrides,
): Promise<RunsResponse> {
  const query = buildRunsQuery(filters);
  return apiFetch<RunsResponse>(
    `/api/tickets/${encodeURIComponent(ticketId)}/runs${query}`,
    normalizeRequestOverrides(options),
  );
}

export function fetchCapacity(signal?: AbortSignal): Promise<CapacityCurrentResponse> {
  return apiFetch<CapacityCurrentResponse>('/api/capacity', { signal });
}

export interface LinearImportStatusResponse {
  readonly hasServerApiKey: boolean;
}

function normalizeEphemeralApiKey(apiKey?: string): string | undefined {
  const trimmed = apiKey?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

export function fetchLinearImportStatus(
  options?: AbortSignal | ApiRequestOverrides,
): Promise<LinearImportStatusResponse> {
  return apiFetch<LinearImportStatusResponse>(
    '/api/imports/linear/status',
    normalizeRequestOverrides(options),
  );
}

export function fetchLinearProjects(
  input: LinearProjectsListRequest = {},
  options?: ApiRequestOverrides,
): Promise<LinearProjectsListResponse> {
  const apiKey = normalizeEphemeralApiKey(input.apiKey);
  const payload: LinearProjectsListRequest = apiKey ? { apiKey } : {};
  return apiFetch<LinearProjectsListResponse>('/api/imports/linear/projects', {
    ...options,
    method: 'POST',
    json: payload,
  });
}

export function previewLinearApiImport(
  input: LinearApiPreviewRequest,
  options?: ApiRequestOverrides,
): Promise<ImportPreviewResponse> {
  const { apiKey: rawApiKey, ...rest } = input;
  const apiKey = normalizeEphemeralApiKey(rawApiKey);
  const payload: LinearApiPreviewRequest = apiKey ? { ...rest, apiKey } : rest;
  return apiFetch<ImportPreviewResponse>('/api/imports/linear/preview', {
    ...options,
    method: 'POST',
    json: payload,
  });
}

export function previewLinearCsvImport(
  input: LinearCsvPreviewRequest,
  options?: ApiRequestOverrides,
): Promise<ImportPreviewResponse> {
  return apiFetch<ImportPreviewResponse>('/api/imports/linear/csv/preview', {
    ...options,
    method: 'POST',
    json: input,
  });
}

export function commitLinearImport(
  input: LinearCommitRequest,
  options?: ApiRequestOverrides,
): Promise<ImportCommitResponse> {
  let payload: LinearCommitRequest = input;
  if (input.source === 'linear_api') {
    const { apiKey: rawApiKey, ...rest } = input;
    const apiKey = normalizeEphemeralApiKey(rawApiKey);
    payload = apiKey ? { ...rest, apiKey } : rest;
  }
  return apiFetch<ImportCommitResponse>('/api/imports/linear/commit', {
    ...options,
    method: 'POST',
    json: payload,
  });
}
