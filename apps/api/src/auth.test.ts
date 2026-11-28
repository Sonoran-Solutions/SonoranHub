import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { loadConfig } from '@sonoran-hub/config';

import { buildApp } from './app.js';
import {
  AuthService,
  DEFAULT_SESSION_TTL_SECONDS,
  SESSION_COOKIE_NAME,
  hashPassword,
  isValidPasswordHash,
  parseCookieSecure,
  parseSessionTtlSeconds,
  verifyPassword,
} from './auth.js';
import { InMemoryAuthStore } from './authStore.js';
import { resolveWebDistDir } from './staticSpa.js';

const testConfig = loadConfig(
  { NODE_ENV: 'test', LOG_LEVEL: 'silent', SERVICE_NAME: 'sonoran-hub-api' },
  { defaultServiceName: 'sonoran-hub-api' },
);

function extractSessionCookie(setCookieHeader: string | string[] | undefined): string {
  const first = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  if (!first) {
    throw new Error('Missing Set-Cookie header');
  }
  const cookiePair = first.split(';')[0];
  if (!cookiePair || !cookiePair.startsWith(`${SESSION_COOKIE_NAME}=`)) {
    throw new Error(`Unexpected Set-Cookie header: ${first}`);
  }
  return cookiePair;
}

async function seedAuthService(
  options: {
    readonly username?: string;
    readonly password?: string;
    readonly cookieSecure?: boolean;
    readonly sessionTtlSeconds?: number;
    readonly now?: () => Date;
  } = {},
) {
  const username = options.username ?? 'owner';
  const password = options.password ?? 'correct-horse-battery-staple';
  const store = new InMemoryAuthStore();
  const authService = new AuthService({
    store,
    cookieSecure: options.cookieSecure ?? false,
    sessionTtlSeconds: options.sessionTtlSeconds,
    now: options.now,
  });
  const passwordHash = await hashPassword(password);
  await authService.ensureOwnerAccount({ username, passwordHash });
  return { authService, store, username, password, passwordHash };
}

describe('Password hashing and auth configuration helpers', () => {
  it('hashes and verifies passwords with scrypt$16384$8$1 format', async () => {
    const hash = await hashPassword('my-very-secret-passphrase');
    expect(hash).toMatch(/^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
    expect(isValidPasswordHash(hash)).toBe(true);

    await expect(verifyPassword('my-very-secret-passphrase', hash)).resolves.toBe(true);
    await expect(verifyPassword('wrong-passphrase', hash)).resolves.toBe(false);
    await expect(verifyPassword('my-very-secret-passphrase', 'not-a-valid-hash')).resolves.toBe(
      false,
    );
    await expect(
      verifyPassword(
        'my-very-secret-passphrase',
        `${hash.slice(0, -1)}${hash.endsWith('0') ? '1' : '0'}`,
      ),
    ).resolves.toBe(false);
  });

  it('validates session TTL bounds and cookieSecure defaults', () => {
    expect(parseSessionTtlSeconds(undefined)).toBe(DEFAULT_SESSION_TTL_SECONDS);
    expect(parseSessionTtlSeconds('300')).toBe(300);
    expect(parseSessionTtlSeconds('7776000')).toBe(7_776_000);
    expect(() => parseSessionTtlSeconds('299')).toThrow();
    expect(() => parseSessionTtlSeconds('7776001')).toThrow();
    expect(() => parseSessionTtlSeconds('abc')).toThrow();

    expect(parseCookieSecure({ NODE_ENV: 'production' })).toBe(true);
    expect(parseCookieSecure({ NODE_ENV: 'development' })).toBe(false);
    expect(parseCookieSecure({ NODE_ENV: 'development', SONORAN_COOKIE_SECURE: 'true' })).toBe(
      true,
    );
    expect(parseCookieSecure({ NODE_ENV: 'production', SONORAN_COOKIE_SECURE: 'false' })).toBe(
      false,
    );
  });

  it('rejects invalid password hashes in ensureOwnerAccount', async () => {
    const authService = new AuthService();
    await expect(
      authService.ensureOwnerAccount({ username: 'owner', passwordHash: 'plain-text' }),
    ).rejects.toThrow();
  });
});

describe('Mandatory /api/* authentication gate', () => {
  it.each([
    ['GET', '/api/machines', undefined],
    ['POST', '/api/machines/machine-1/actions', { kind: 'repo.status', targetId: 'repo' }],
    ['GET', '/api/machines/machine-1/actions', undefined],
    ['GET', '/api/actions/00000000-0000-4000-8000-000000000001', undefined],
    ['GET', '/api/capacity', undefined],
    ['GET', '/api/capacity/history', undefined],
    ['GET', '/api/projects', undefined],
    ['GET', '/api/projects/sonoran-hub', undefined],
    ['POST', '/api/auth/logout', undefined],
    ['POST', '/api/auth/logout-all', undefined],
    ['GET', '/api/auth/sessions', undefined],
    [
      'POST',
      '/api/auth/change-password',
      { currentPassword: 'old', newPassword: 'new-strong-password-123' },
    ],
  ] as const)(
    'rejects unauthenticated %s %s with 401 unauthorized',
    async (method, url, payload) => {
      const { authService } = await seedAuthService();
      const app = buildApp(testConfig, { authService });

      const response = await app.inject({
        method,
        url,
        ...(payload ? { payload } : {}),
      });
      await app.close();

      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({
        error: {
          code: 'unauthorized',
          message: 'Authentication required',
        },
      });
    },
  );

  it('keeps GET /health and GET /api/auth/session accessible without authentication', async () => {
    const unconfiguredApp = buildApp(testConfig);
    const healthRes = await unconfiguredApp.inject({ method: 'GET', url: '/health' });
    const unconfiguredSession = await unconfiguredApp.inject({
      method: 'GET',
      url: '/api/auth/session',
    });
    await unconfiguredApp.close();

    expect(healthRes.statusCode).toBe(200);
    expect(unconfiguredSession.statusCode).toBe(200);
    expect(unconfiguredSession.headers['cache-control']).toBe('no-store');
    expect(unconfiguredSession.json()).toEqual({
      authenticated: false,
      configured: false,
    });
  });
});

describe('Auth session lifecycle, logout, logout-all, and password change', () => {
  it('logs in, sets secure/non-secure HttpOnly cookies appropriately, and persists session', async () => {
    const { authService, username, password } = await seedAuthService({
      sessionTtlSeconds: 3600,
    });
    const app = buildApp(testConfig, { authService });

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: {
        'user-agent': 'SonoranTestBrowser/1.0',
        'x-forwarded-proto': 'https',
      },
      payload: { username, password },
    });

    expect(loginRes.statusCode).toBe(200);
    const setCookie = String(loginRes.headers['set-cookie']);
    expect(setCookie).toContain(`${SESSION_COOKIE_NAME}=`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Path=/');
    expect(setCookie).toContain('Max-Age=3600');
    expect(setCookie).toContain('Secure');

    const loginBody = loginRes.json();
    expect(loginBody).toMatchObject({
      authenticated: true,
      configured: true,
      username,
    });

    const cookie = extractSessionCookie(loginRes.headers['set-cookie']);
    const sessionRes = await app.inject({
      method: 'GET',
      url: '/api/auth/session',
      headers: { cookie },
    });
    expect(sessionRes.statusCode).toBe(200);
    expect(sessionRes.json()).toEqual(loginBody);

    const machinesRes = await app.inject({
      method: 'GET',
      url: '/api/machines',
      headers: { cookie },
    });
    expect(machinesRes.statusCode).toBe(200);

    const sessionsRes = await app.inject({
      method: 'GET',
      url: '/api/auth/sessions',
      headers: { cookie },
    });
    expect(sessionsRes.statusCode).toBe(200);
    expect(sessionsRes.json().sessions).toHaveLength(1);
    expect(sessionsRes.json().sessions[0]).toMatchObject({
      id: loginBody.sessionId,
      userAgent: 'SonoranTestBrowser/1.0',
      current: true,
    });

    await app.close();
  });

  it('revokes only the current session on POST /api/auth/logout', async () => {
    const { authService, username, password } = await seedAuthService();
    const app = buildApp(testConfig, { authService });

    const loginA = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'user-agent': 'Device-A' },
      payload: { username, password },
    });
    const loginB = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'user-agent': 'Device-B' },
      payload: { username, password },
    });
    const cookieA = extractSessionCookie(loginA.headers['set-cookie']);
    const cookieB = extractSessionCookie(loginB.headers['set-cookie']);

    const logoutRes = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie: cookieA },
    });
    expect(logoutRes.statusCode).toBe(200);
    expect(String(logoutRes.headers['set-cookie'])).toContain('Max-Age=0');

    const afterA = await app.inject({
      method: 'GET',
      url: '/api/machines',
      headers: { cookie: cookieA },
    });
    const afterB = await app.inject({
      method: 'GET',
      url: '/api/machines',
      headers: { cookie: cookieB },
    });

    await app.close();

    expect(afterA.statusCode).toBe(401);
    expect(afterB.statusCode).toBe(200);
  });

  it('revokes all sessions including other sessions on POST /api/auth/logout-all', async () => {
    const { authService, username, password } = await seedAuthService();
    const app = buildApp(testConfig, { authService });

    const loginA = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username, password },
    });
    const loginB = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username, password },
    });
    const cookieA = extractSessionCookie(loginA.headers['set-cookie']);
    const cookieB = extractSessionCookie(loginB.headers['set-cookie']);

    const logoutAllRes = await app.inject({
      method: 'POST',
      url: '/api/auth/logout-all',
      headers: { cookie: cookieA },
    });
    expect(logoutAllRes.statusCode).toBe(200);
    expect(logoutAllRes.json()).toEqual({ ok: true, revokedCount: 2 });

    const checkA = await app.inject({
      method: 'GET',
      url: '/api/machines',
      headers: { cookie: cookieA },
    });
    const checkB = await app.inject({
      method: 'GET',
      url: '/api/machines',
      headers: { cookie: cookieB },
    });

    await app.close();

    expect(checkA.statusCode).toBe(401);
    expect(checkB.statusCode).toBe(401);
  });

  it('changes password, revokes other sessions, keeps current session active, and enforces new password', async () => {
    const { authService, username, password } = await seedAuthService();
    const app = buildApp(testConfig, { authService });

    const loginA = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username, password },
    });
    const loginB = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username, password },
    });
    const cookieA = extractSessionCookie(loginA.headers['set-cookie']);
    const cookieB = extractSessionCookie(loginB.headers['set-cookie']);

    const wrongCurrent = await app.inject({
      method: 'POST',
      url: '/api/auth/change-password',
      headers: { cookie: cookieA },
      payload: {
        currentPassword: 'wrong-password',
        newPassword: 'brand-new-passphrase-2026',
      },
    });
    expect(wrongCurrent.statusCode).toBe(401);

    const tooShort = await app.inject({
      method: 'POST',
      url: '/api/auth/change-password',
      headers: { cookie: cookieA },
      payload: {
        currentPassword: password,
        newPassword: 'short',
      },
    });
    expect(tooShort.statusCode).toBe(400);

    const changed = await app.inject({
      method: 'POST',
      url: '/api/auth/change-password',
      headers: { cookie: cookieA },
      payload: {
        currentPassword: password,
        newPassword: 'brand-new-passphrase-2026',
      },
    });
    expect(changed.statusCode).toBe(200);
    expect(changed.json()).toEqual({ ok: true, revokedSessions: 1 });

    // Current session remains valid; other session is revoked
    const checkA = await app.inject({
      method: 'GET',
      url: '/api/machines',
      headers: { cookie: cookieA },
    });
    const checkB = await app.inject({
      method: 'GET',
      url: '/api/machines',
      headers: { cookie: cookieB },
    });
    expect(checkA.statusCode).toBe(200);
    expect(checkB.statusCode).toBe(401);

    // Old password fails; new password succeeds
    const oldLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username, password },
    });
    const newLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username, password: 'brand-new-passphrase-2026' },
    });

    await app.close();

    expect(oldLogin.statusCode).toBe(401);
    expect(newLogin.statusCode).toBe(200);
  });
});

describe('Login rate limiting and CSRF origin protection', () => {
  it('rate limits after 10 failed attempts within 15 minutes and clears on success', async () => {
    let nowMs = Date.parse('2026-11-28T12:00:00.000Z');
    const { authService, username, password } = await seedAuthService({
      now: () => new Date(nowMs),
    });
    const app = buildApp(testConfig, { authService });

    for (let i = 0; i < 10; i += 1) {
      const failed = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        remoteAddress: '198.51.100.10',
        payload: { username, password: 'wrong-password' },
      });
      expect(failed.statusCode).toBe(401);
    }

    const blocked = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '198.51.100.10',
      payload: { username, password },
    });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toMatchObject({ error: { code: 'rate_limited' } });

    // A different IP is not blocked and clears its failures on successful login
    for (let i = 0; i < 3; i += 1) {
      const failOther = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        remoteAddress: '198.51.100.20',
        payload: { username, password: 'wrong-password' },
      });
      expect(failOther.statusCode).toBe(401);
    }
    const successOther = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '198.51.100.20',
      payload: { username, password },
    });
    expect(successOther.statusCode).toBe(200);

    // After 15 minutes the first IP's window expires
    nowMs += 15 * 60 * 1000 + 1;
    const recovered = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '198.51.100.10',
      payload: { username, password },
    });
    expect(recovered.statusCode).toBe(200);

    await app.close();
  });

  it('rejects cross-origin state-changing /api/* requests with 403 invalid_origin', async () => {
    const { authService, username, password } = await seedAuthService();
    const app = buildApp(testConfig, {
      authService,
      allowedOrigins: ['https://allowed.example'],
    });

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username, password },
    });
    const cookie = extractSessionCookie(loginRes.headers['set-cookie']);

    // Disallowed cross-origin POST on login
    const evilLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: {
        host: 'hub.local:3000',
        origin: 'https://evil.example',
      },
      payload: { username, password },
    });
    expect(evilLogin.statusCode).toBe(403);
    expect(evilLogin.json()).toMatchObject({ error: { code: 'invalid_origin' } });

    // Disallowed cross-origin POST on authenticated endpoint
    const evilAction = await app.inject({
      method: 'POST',
      url: '/api/machines/machine-1/actions',
      headers: {
        host: 'hub.local:3000',
        origin: 'https://evil.example',
        cookie,
      },
      payload: { kind: 'repo.status', targetId: 'repo' },
    });
    expect(evilAction.statusCode).toBe(403);
    expect(evilAction.json()).toMatchObject({ error: { code: 'invalid_origin' } });

    // Allowed same-host origin succeeds
    const sameHostLogout = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: {
        host: 'hub.local:3000',
        origin: 'http://hub.local:3000',
        cookie,
      },
    });
    expect(sameHostLogout.statusCode).toBe(200);

    // Allowed explicit CORS origin succeeds
    const allowedOriginLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: {
        host: 'hub.local:3000',
        origin: 'https://allowed.example',
      },
      payload: { username, password },
    });
    expect(allowedOriginLogin.statusCode).toBe(200);

    await app.close();
  });
});

describe('Zero-dependency static SPA server', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function createSpaFixture() {
    const parent = mkdtempSync(join(tmpdir(), 'sonoran-spa-test-'));
    tempDirs.push(parent);
    const distDir = join(parent, 'dist');
    const assetsDir = join(distDir, 'assets');
    mkdirSync(assetsDir, { recursive: true });

    writeFileSync(join(parent, 'secret.txt'), 'TOP-SECRET-OUTSIDE-DIST');
    writeFileSync(
      join(distDir, 'index.html'),
      '<!doctype html><html><body>Sonoran Hub</body></html>',
    );
    writeFileSync(join(distDir, 'sw.js'), 'self.addEventListener("install", () => {});');
    writeFileSync(join(distDir, 'manifest.webmanifest'), '{"name":"Sonoran Hub"}');
    writeFileSync(join(assetsDir, 'app-abc123.js'), 'console.log("sonoran");');
    symlinkSync(join(parent, 'secret.txt'), join(distDir, 'escaped-link.txt'));

    return { parent, distDir };
  }

  it('serves static assets with proper MIME types, cache headers, SPA fallback, and rejects path traversal', async () => {
    const { distDir } = createSpaFixture();
    const { authService, username, password } = await seedAuthService();
    const app = buildApp(testConfig, { authService, webDistDir: distDir });

    // Index page
    const rootRes = await app.inject({ method: 'GET', url: '/' });
    expect(rootRes.statusCode).toBe(200);
    expect(rootRes.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(rootRes.headers['cache-control']).toBe('no-cache');
    expect(rootRes.body).toContain('Sonoran Hub');

    // Immutable hashed asset + HEAD
    const assetRes = await app.inject({ method: 'GET', url: '/assets/app-abc123.js' });
    expect(assetRes.statusCode).toBe(200);
    expect(assetRes.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(assetRes.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(assetRes.body).toBe('console.log("sonoran");');

    const headAssetRes = await app.inject({ method: 'HEAD', url: '/assets/app-abc123.js' });
    expect(headAssetRes.statusCode).toBe(200);
    expect(headAssetRes.body).toBe('');

    // No-cache PWA files
    const swRes = await app.inject({ method: 'GET', url: '/sw.js' });
    expect(swRes.statusCode).toBe(200);
    expect(swRes.headers['cache-control']).toBe('no-cache');

    const manifestRes = await app.inject({ method: 'GET', url: '/manifest.webmanifest' });
    expect(manifestRes.statusCode).toBe(200);
    expect(manifestRes.headers['content-type']).toBe('application/manifest+json; charset=utf-8');
    expect(manifestRes.headers['cache-control']).toBe('no-cache');

    // SPA client-side route fallback
    const spaFallback = await app.inject({ method: 'GET', url: '/projects/sonoran-hub' });
    expect(spaFallback.statusCode).toBe(200);
    expect(spaFallback.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(spaFallback.headers['cache-control']).toBe('no-cache');
    expect(spaFallback.body).toContain('Sonoran Hub');

    // Missing asset with extension returns 404 (not index.html)
    const missingAsset = await app.inject({ method: 'GET', url: '/assets/missing.js' });
    expect(missingAsset.statusCode).toBe(404);

    // Path traversal & symlink escape attempts must be rejected
    for (const badUrl of [
      '/../secret.txt',
      '/%2e%2e/secret.txt',
      '/assets/%2e%2e/%2e%2e/secret.txt',
      '/index.html%00.js',
      '/escaped-link.txt',
    ]) {
      const res = await app.inject({
        method: 'GET',
        url: badUrl,
        headers: { accept: 'text/html' },
      });
      expect([400, 404]).toContain(res.statusCode);
      expect(res.body).not.toContain('TOP-SECRET-OUTSIDE-DIST');
    }

    // Unknown /api/* returns JSON 404 when authenticated (never SPA fallback)
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username, password },
    });
    const cookie = extractSessionCookie(loginRes.headers['set-cookie']);

    const unknownApi = await app.inject({
      method: 'GET',
      url: '/api/does-not-exist',
      headers: { cookie, accept: 'text/html' },
    });
    expect(unknownApi.statusCode).toBe(404);
    expect(unknownApi.json()).toEqual({
      error: { code: 'not_found', message: 'Route not found' },
    });

    expect(resolveWebDistDir({ defaultDir: distDir })).toBe(distDir);
    expect(resolveWebDistDir({ defaultDir: join(distDir, 'nonexistent') })).toBeUndefined();

    await app.close();
  });
});
