import { describe, expect, it, vi } from 'vitest';

import {
  ApiError,
  DEFAULT_API_BASE_URL,
  apiFetch,
  buildApiUrl,
  onUnauthorized,
  resolveApiBaseUrl,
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
