import { describe, expect, it, vi } from 'vitest';

import {
  ApiError,
  DEFAULT_API_BASE_URL,
  apiFetch,
  buildApiUrl,
  buildRunsQuery,
  buildTicketFiltersQuery,
  commitLinearImport,
  createProject,
  createTicket,
  createTicketComment,
  createTicketLink,
  deleteProject,
  deleteTicket,
  deleteTicketComment,
  deleteTicketLink,
  fetchLinearImportStatus,
  fetchLinearProjects,
  fetchProjectRuns,
  fetchProjectTickets,
  fetchProjects,
  fetchRuns,
  fetchTicketDetail,
  fetchTicketRuns,
  onUnauthorized,
  previewLinearApiImport,
  previewLinearCsvImport,
  resolveApiBaseUrl,
  updateProject,
  updateTicket,
} from './client.js';

describe('API client URL construction', () => {
  it('defaults to relative /api base URL and avoids duplicate /api prefixes', () => {
    expect(DEFAULT_API_BASE_URL).toBe('/api');
    expect(resolveApiBaseUrl(undefined)).toBe('/api');
    expect(resolveApiBaseUrl('')).toBe('/api');
    expect(resolveApiBaseUrl('   ')).toBe('/api');

    expect(buildApiUrl('/projects', '')).toBe('/api/projects');
    expect(buildApiUrl('/api/projects', '')).toBe('/api/projects');
    expect(buildApiUrl('auth/session', '')).toBe('/api/auth/session');
    expect(buildApiUrl('/api', '')).toBe('/api');
  });

  it('strips trailing slashes when VITE_API_BASE_URL override is provided', () => {
    expect(resolveApiBaseUrl('/api///')).toBe('/api');
    expect(resolveApiBaseUrl('https://hub.example.com/api/')).toBe('https://hub.example.com/api');
    expect(resolveApiBaseUrl('http://127.0.0.1:3000/')).toBe('http://127.0.0.1:3000');

    expect(buildApiUrl('/projects', 'https://hub.example.com/api///')).toBe(
      'https://hub.example.com/api/projects',
    );
    expect(buildApiUrl('/api/machines', 'https://hub.example.com/api/')).toBe(
      'https://hub.example.com/api/machines',
    );
    expect(buildApiUrl('/api/projects', 'http://127.0.0.1:3000/')).toBe(
      'http://127.0.0.1:3000/api/projects',
    );
  });
});

describe('apiFetch credentials, headers, and 401 unauthorized handling', () => {
  it('sends same-origin credentials, JSON headers when body is present, and omits content-type on empty POST', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => {
      return new Response(JSON.stringify({ authenticated: false, configured: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const logoutResult = await apiFetch<{ authenticated: boolean }>('/api/auth/logout', {
      method: 'POST',
      baseUrl: '/api',
      fetchImpl: fetchMock,
    });
    expect(logoutResult).toEqual({ authenticated: false, configured: true });

    const [logoutUrl, logoutInit] = fetchMock.mock.calls[0]!;
    expect(logoutUrl).toBe('/api/auth/logout');
    expect(logoutInit?.credentials).toBe('same-origin');
    const logoutHeaders = new Headers(logoutInit?.headers);
    expect(logoutHeaders.get('accept')).toBe('application/json');
    expect(logoutHeaders.has('content-type')).toBe(false);

    await apiFetch('/api/auth/login', {
      method: 'POST',
      json: { username: 'owner', password: 'secret-password-123' },
      baseUrl: '/api',
      fetchImpl: fetchMock,
    });

    const [loginUrl, loginInit] = fetchMock.mock.calls[1]!;
    expect(loginUrl).toBe('/api/auth/login');
    expect(loginInit?.credentials).toBe('same-origin');
    expect(loginInit?.body).toBe(
      JSON.stringify({ username: 'owner', password: 'secret-password-123' }),
    );
    const loginHeaders = new Headers(loginInit?.headers);
    expect(loginHeaders.get('content-type')).toBe('application/json');
  });

  it('throws structured ApiError and notifies unauthorized listeners on 401 responses', async () => {
    const listener = vi.fn();
    const unsubscribe = onUnauthorized(listener);

    const fetchMock = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          error: {
            code: 'unauthorized',
            message: 'Authentication required',
          },
        }),
        {
          status: 401,
          headers: {
            'content-type': 'application/json',
            'x-request-id': 'req-401-test',
          },
        },
      );
    });

    try {
      await expect(
        apiFetch('/api/projects', { baseUrl: '/api', fetchImpl: fetchMock }),
      ).rejects.toMatchObject({
        name: 'ApiError',
        status: 401,
        code: 'unauthorized',
        message: 'Authentication required',
        requestId: 'req-401-test',
      });
      expect(listener).toHaveBeenCalledTimes(1);

      unsubscribe();

      await expect(
        apiFetch('/api/projects', { baseUrl: '/api', fetchImpl: fetchMock }),
      ).rejects.toBeInstanceOf(ApiError);
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });

  it('does not trigger session sign-out listener on login 401 or wrong current password 401', async () => {
    const listener = vi.fn();
    const unsubscribe = onUnauthorized(listener);

    const invalidCredsFetch = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          error: {
            code: 'invalid_credentials',
            message: 'Current password is incorrect',
          },
        }),
        {
          status: 401,
          headers: { 'content-type': 'application/json' },
        },
      );
    });

    const expiredSessionFetch = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          error: {
            code: 'unauthorized',
            message: 'Authentication required',
          },
        }),
        {
          status: 401,
          headers: { 'content-type': 'application/json' },
        },
      );
    });

    try {
      await expect(
        apiFetch('/api/auth/login', {
          method: 'POST',
          json: { username: 'owner', password: 'wrong' },
          skipUnauthorizedHandler: true,
          baseUrl: '/api',
          fetchImpl: invalidCredsFetch,
        }),
      ).rejects.toMatchObject({ status: 401, code: 'invalid_credentials' });
      expect(listener).not.toHaveBeenCalled();

      await expect(
        apiFetch('/api/auth/change-password', {
          method: 'POST',
          json: { currentPassword: 'wrong', newPassword: 'new-strong-password-123' },
          ignoreInvalidCredentials401: true,
          baseUrl: '/api',
          fetchImpl: invalidCredsFetch,
        }),
      ).rejects.toMatchObject({ status: 401, code: 'invalid_credentials' });
      expect(listener).not.toHaveBeenCalled();

      await expect(
        apiFetch('/api/auth/change-password', {
          method: 'POST',
          json: { currentPassword: 'old', newPassword: 'new-strong-password-123' },
          ignoreInvalidCredentials401: true,
          baseUrl: '/api',
          fetchImpl: expiredSessionFetch,
        }),
      ).rejects.toMatchObject({ status: 401, code: 'unauthorized' });
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });
});

describe('M2 project, ticket, comment, and link client helpers', () => {
  it('supports project list includeArchived query and CRUD endpoints', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      if (init?.method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    await fetchProjects({ baseUrl: '/api', fetchImpl: fetchMock });
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/projects');

    await fetchProjects({ includeArchived: true, baseUrl: '/api', fetchImpl: fetchMock });
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/projects?includeArchived=true');

    await createProject(
      {
        id: 'desert-idea',
        name: 'Desert Idea',
        status: 'idea',
        sortOrder: 0,
        attentionLabels: [],
        repositories: [],
      },
      { baseUrl: '/api', fetchImpl: fetchMock },
    );
    expect(fetchMock.mock.calls[2]?.[0]).toBe('/api/projects');
    expect(fetchMock.mock.calls[2]?.[1]?.method).toBe('POST');

    await updateProject(
      'desert-idea',
      { status: 'planned' },
      { baseUrl: '/api', fetchImpl: fetchMock },
    );
    expect(fetchMock.mock.calls[3]?.[0]).toBe('/api/projects/desert-idea');
    expect(fetchMock.mock.calls[3]?.[1]?.method).toBe('PATCH');

    await deleteProject('desert-idea', { baseUrl: '/api', fetchImpl: fetchMock });
    expect(fetchMock.mock.calls[4]?.[0]).toBe('/api/projects/desert-idea');
    expect(fetchMock.mock.calls[4]?.[1]?.method).toBe('DELETE');
  });

  it('builds ticket filter queries and calls ticket, comment, and link endpoints', async () => {
    expect(buildTicketFiltersQuery()).toBe('');
    expect(buildTicketFiltersQuery({ q: '   ' })).toBe('');
    expect(
      buildTicketFiltersQuery({
        status: 'in_progress',
        blocked: true,
        priority: 'urgent',
        label: ' backend ',
        q: ' auth ',
      }),
    ).toBe('?status=in_progress&blocked=true&priority=urgent&label=backend&q=auth');

    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      if (init?.method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    await fetchProjectTickets(
      'sonoran-hub',
      { blocked: true, q: 'board' },
      { baseUrl: '/api', fetchImpl: fetchMock },
    );
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      '/api/projects/sonoran-hub/tickets?blocked=true&q=board',
    );

    await createTicket(
      'sonoran-hub',
      {
        title: 'Build Kanban',
        description: '',
        status: 'ready',
        blocked: false,
        blockedReason: null,
        priority: 'high',
        labels: ['ui'],
        sortOrder: 0,
        parentTicketId: null,
      },
      { baseUrl: '/api', fetchImpl: fetchMock },
    );
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/projects/sonoran-hub/tickets');
    expect(fetchMock.mock.calls[1]?.[1]?.method).toBe('POST');

    const ticketId = '11111111-1111-4111-8111-111111111111';
    const targetId = '22222222-2222-4222-8222-222222222222';
    const commentId = '33333333-3333-4333-8333-333333333333';
    const linkId = '44444444-4444-4444-8444-444444444444';

    await fetchTicketDetail(ticketId, { baseUrl: '/api', fetchImpl: fetchMock });
    expect(fetchMock.mock.calls[2]?.[0]).toBe(`/api/tickets/${ticketId}`);

    await updateTicket(ticketId, { status: 'done' }, { baseUrl: '/api', fetchImpl: fetchMock });
    expect(fetchMock.mock.calls[3]?.[0]).toBe(`/api/tickets/${ticketId}`);
    expect(fetchMock.mock.calls[3]?.[1]?.method).toBe('PATCH');

    await createTicketComment(
      ticketId,
      { authorLabel: 'Owner', body: 'Looks good' },
      { baseUrl: '/api', fetchImpl: fetchMock },
    );
    expect(fetchMock.mock.calls[4]?.[0]).toBe(`/api/tickets/${ticketId}/comments`);
    expect(fetchMock.mock.calls[4]?.[1]?.method).toBe('POST');

    await deleteTicketComment(ticketId, commentId, { baseUrl: '/api', fetchImpl: fetchMock });
    expect(fetchMock.mock.calls[5]?.[0]).toBe(`/api/tickets/${ticketId}/comments/${commentId}`);
    expect(fetchMock.mock.calls[5]?.[1]?.method).toBe('DELETE');

    await createTicketLink(
      ticketId,
      { targetTicketId: targetId, kind: 'blocks' },
      { baseUrl: '/api', fetchImpl: fetchMock },
    );
    expect(fetchMock.mock.calls[6]?.[0]).toBe(`/api/tickets/${ticketId}/links`);
    expect(fetchMock.mock.calls[6]?.[1]?.method).toBe('POST');

    await deleteTicketLink(ticketId, linkId, { baseUrl: '/api', fetchImpl: fetchMock });
    expect(fetchMock.mock.calls[7]?.[0]).toBe(`/api/tickets/${ticketId}/links/${linkId}`);
    expect(fetchMock.mock.calls[7]?.[1]?.method).toBe('DELETE');

    await deleteTicket(ticketId, { baseUrl: '/api', fetchImpl: fetchMock });
    expect(fetchMock.mock.calls[8]?.[0]).toBe(`/api/tickets/${ticketId}`);
    expect(fetchMock.mock.calls[8]?.[1]?.method).toBe('DELETE');
  });
});

describe('M3 Linear import client helpers', () => {
  it('calls status, projects, API preview, CSV preview, and commit routes without persisting keys', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith('/status')) {
        return new Response(JSON.stringify({ hasServerApiKey: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/projects')) {
        return new Response(
          JSON.stringify({
            hasServerApiKey: true,
            projects: [
              {
                externalId: 'lin-proj-1',
                name: 'Desert Yard',
                slugId: 'desert-yard',
                description: null,
                state: 'started',
                url: 'https://linear.app/team/project/desert-yard',
                issueCount: 12,
              },
            ],
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const status = await fetchLinearImportStatus({ baseUrl: '/api', fetchImpl: fetchMock });
    expect(status).toEqual({ hasServerApiKey: true });
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/imports/linear/status');
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBeUndefined();

    await fetchLinearProjects({ apiKey: '   ' }, { baseUrl: '/api', fetchImpl: fetchMock });
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/imports/linear/projects');
    expect(fetchMock.mock.calls[1]?.[1]?.method).toBe('POST');
    expect(fetchMock.mock.calls[1]?.[1]?.body).toBe(JSON.stringify({}));

    const projectsResult = await fetchLinearProjects(
      { apiKey: '  lin_api_ephemeral_token  ' },
      { baseUrl: '/api', fetchImpl: fetchMock },
    );
    expect(projectsResult.projects).toHaveLength(1);
    expect(fetchMock.mock.calls[2]?.[1]?.body).toBe(
      JSON.stringify({ apiKey: 'lin_api_ephemeral_token' }),
    );

    await previewLinearApiImport(
      {
        linearProjectId: 'lin-proj-1',
        apiKey: '  lin_api_ephemeral_token  ',
        targetProjectName: 'Desert Yard',
        targetProjectKeyPrefix: 'DYL',
        statusMapping: {
          'In Review': { targetStatus: 'review', markBlocked: false },
        },
      },
      { baseUrl: '/api', fetchImpl: fetchMock },
    );
    expect(fetchMock.mock.calls[3]?.[0]).toBe('/api/imports/linear/preview');
    expect(fetchMock.mock.calls[3]?.[1]?.method).toBe('POST');
    expect(JSON.parse(String(fetchMock.mock.calls[3]?.[1]?.body))).toEqual({
      linearProjectId: 'lin-proj-1',
      apiKey: 'lin_api_ephemeral_token',
      targetProjectName: 'Desert Yard',
      targetProjectKeyPrefix: 'DYL',
      statusMapping: {
        'In Review': { targetStatus: 'review', markBlocked: false },
      },
    });

    const csvText = 'ID,Title,Status\nDYL-1,Ship wizard,In Progress';
    await previewLinearCsvImport(
      {
        csvText,
        targetProjectId: 'sonoran-hub',
      },
      { baseUrl: '/api', fetchImpl: fetchMock },
    );
    expect(fetchMock.mock.calls[4]?.[0]).toBe('/api/imports/linear/csv/preview');
    expect(fetchMock.mock.calls[4]?.[1]?.method).toBe('POST');
    expect(JSON.parse(String(fetchMock.mock.calls[4]?.[1]?.body))).toEqual({
      csvText,
      targetProjectId: 'sonoran-hub',
    });

    await commitLinearImport(
      {
        source: 'linear_api',
        linearProjectId: 'lin-proj-1',
        apiKey: '   ',
        targetProjectId: 'sonoran-hub',
      },
      { baseUrl: '/api', fetchImpl: fetchMock },
    );
    expect(fetchMock.mock.calls[5]?.[0]).toBe('/api/imports/linear/commit');
    expect(fetchMock.mock.calls[5]?.[1]?.method).toBe('POST');
    expect(JSON.parse(String(fetchMock.mock.calls[5]?.[1]?.body))).toEqual({
      source: 'linear_api',
      linearProjectId: 'lin-proj-1',
      targetProjectId: 'sonoran-hub',
    });

    await commitLinearImport(
      {
        source: 'linear_csv',
        csvText,
      },
      { baseUrl: '/api', fetchImpl: fetchMock },
    );
    expect(fetchMock.mock.calls[6]?.[0]).toBe('/api/imports/linear/commit');
    expect(JSON.parse(String(fetchMock.mock.calls[6]?.[1]?.body))).toEqual({
      source: 'linear_csv',
      csvText,
    });
  });
});

describe('M4/M5 runs client helpers', () => {
  it('builds runs query strings cleanly and ignores blank or non-positive values', () => {
    expect(buildRunsQuery()).toBe('');
    expect(buildRunsQuery({})).toBe('');
    expect(buildRunsQuery({ machineId: '   ', runner: '', limit: 0 })).toBe('');
    expect(buildRunsQuery({ limit: -5 })).toBe('');
    expect(buildRunsQuery({ limit: 12.5 })).toBe('');

    expect(
      buildRunsQuery({
        machineId: ' super-x ',
        projectId: ' sonoran-hub ',
        ticketId: '11111111-1111-4111-8111-111111111111',
        status: 'running',
        runner: ' codex ',
        limit: 50,
      }),
    ).toBe(
      '?machineId=super-x&projectId=sonoran-hub&ticketId=11111111-1111-4111-8111-111111111111&status=running&runner=codex&limit=50',
    );
  });

  it('fetches global, project-scoped, and ticket-scoped runs with typed responses', async () => {
    const sampleResponse = {
      generatedAt: '2026-11-28T22:00:00.000Z',
      machines: [
        {
          id: 'super-x',
          name: 'Super X',
          status: 'ONLINE' as const,
          lastSeenAt: '2026-11-28T21:59:55.000Z',
          heavySlots: {
            totalSlots: 3,
            usedSlots: 1,
            exclusiveActive: false,
            exclusiveWaiting: false,
            capturedAt: '2026-11-28T21:59:55.000Z',
          },
        },
      ],
      runs: [
        {
          id: 'super-x:run-1',
          runId: 'run-1',
          machineId: 'super-x',
          machineName: 'Super X',
          machineStatus: 'ONLINE' as const,
          runner: 'codex',
          kind: 'worker',
          label: 'Implement M45 web UI',
          projectId: 'sonoran-hub',
          projectHint: 'sonoran-hub',
          ticketId: '11111111-1111-4111-8111-111111111111',
          ticketKey: 'SON-45',
          prUrl: 'https://github.com/Sonoran-Solutions/SonoranHub/pull/45',
          model: 'gpt-5-codex',
          slotMode: 'shared' as const,
          status: 'running' as const,
          staleReason: null,
          startedAt: '2026-11-28T21:50:00.000Z',
          updatedAt: '2026-11-28T21:59:55.000Z',
        },
      ],
    };

    const fetchMock = vi.fn<typeof fetch>(async () => {
      return new Response(JSON.stringify(sampleResponse), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const allRuns = await fetchRuns(undefined, { baseUrl: '/api', fetchImpl: fetchMock });
    expect(allRuns).toEqual(sampleResponse);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/runs');

    await fetchRuns(
      { machineId: 'super-x', status: 'stale', runner: 'claude', limit: 25 },
      { baseUrl: '/api', fetchImpl: fetchMock },
    );
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      '/api/runs?machineId=super-x&status=stale&runner=claude&limit=25',
    );

    const projectRuns = await fetchProjectRuns(
      'sonoran hub/1',
      { status: 'running', limit: 20 },
      { baseUrl: '/api', fetchImpl: fetchMock },
    );
    expect(projectRuns.runs).toHaveLength(1);
    expect(fetchMock.mock.calls[2]?.[0]).toBe(
      '/api/projects/sonoran%20hub%2F1/runs?status=running&limit=20',
    );

    const ticketId = '11111111-1111-4111-8111-111111111111';
    const ticketRuns = await fetchTicketRuns(
      ticketId,
      { limit: 10 },
      { baseUrl: '/api', fetchImpl: fetchMock },
    );
    expect(ticketRuns.machines).toHaveLength(1);
    expect(fetchMock.mock.calls[3]?.[0]).toBe(`/api/tickets/${ticketId}/runs?limit=10`);
  });

  it('propagates ApiError when a runs endpoint responds with an error', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          error: { code: 'runs_unavailable', message: 'Run data is unavailable' },
        }),
        {
          status: 503,
          headers: { 'content-type': 'application/json' },
        },
      );
    });

    await expect(
      fetchRuns(undefined, { baseUrl: '/api', fetchImpl: fetchMock }),
    ).rejects.toMatchObject({
      name: 'ApiError',
      status: 503,
      code: 'runs_unavailable',
      message: 'Run data is unavailable',
    });
  });
});
