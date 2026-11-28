import type {
  ActiveSessionsResponse,
  AuthSessionResponse,
  CapacityCurrentResponse,
  ChangePasswordInput,
  LoginInput,
  MachineActionInput,
  MachineActionRecord,
  MachineActionsResponse,
  MachinesResponse,
  ProjectDetailResponse,
  ProjectsResponse,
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

export function fetchProjects(signal?: AbortSignal): Promise<ProjectsResponse> {
  return apiFetch<ProjectsResponse>('/api/projects', { signal });
}

export function fetchProjectDetail(
  projectId: string,
  signal?: AbortSignal,
): Promise<ProjectDetailResponse> {
  return apiFetch<ProjectDetailResponse>(`/api/projects/${encodeURIComponent(projectId)}`, {
    signal,
  });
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

export function fetchCapacity(signal?: AbortSignal): Promise<CapacityCurrentResponse> {
  return apiFetch<CapacityCurrentResponse>('/api/capacity', { signal });
}
