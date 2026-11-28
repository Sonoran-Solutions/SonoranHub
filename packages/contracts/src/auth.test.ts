import { describe, expect, it } from 'vitest';

import {
  activeSessionSummarySchema,
  activeSessionsResponseSchema,
  authSessionResponseSchema,
  changePasswordInputSchema,
  loginInputSchema,
} from './index.js';

describe('auth contracts', () => {
  it('validates login inputs strictly and trims username', () => {
    expect(
      loginInputSchema.parse({
        username: '  owner  ',
        password: '  secret-passphrase  ',
      }),
    ).toEqual({
      username: 'owner',
      password: '  secret-passphrase  ',
    });

    expect(() => loginInputSchema.parse({ username: '   ', password: 'secret' })).toThrow();
    expect(() => loginInputSchema.parse({ username: 'owner', password: '' })).toThrow();
    expect(() =>
      loginInputSchema.parse({ username: 'owner', password: 'secret', extra: true }),
    ).toThrow();
  });

  it('enforces minimum 12-character new passwords on changePasswordInputSchema', () => {
    expect(
      changePasswordInputSchema.parse({
        currentPassword: 'old-password',
        newPassword: 'a-strong-new-password',
      }),
    ).toEqual({
      currentPassword: 'old-password',
      newPassword: 'a-strong-new-password',
    });

    expect(() =>
      changePasswordInputSchema.parse({
        currentPassword: 'old-password',
        newPassword: 'short-11chr',
      }),
    ).toThrow();
    expect(() =>
      changePasswordInputSchema.parse({
        currentPassword: 'old-password',
        newPassword: 'a-strong-new-password',
        extra: 'nope',
      }),
    ).toThrow();
  });

  it('validates authenticated and unauthenticated session responses', () => {
    expect(
      authSessionResponseSchema.parse({
        authenticated: false,
        configured: false,
      }),
    ).toEqual({
      authenticated: false,
      configured: false,
    });

    const sessionId = '11111111-2222-4333-8444-555555555555';
    const expiresAt = '2026-12-28T12:00:00.000Z';
    expect(
      authSessionResponseSchema.parse({
        authenticated: true,
        configured: true,
        username: 'owner',
        sessionId,
        expiresAt,
      }),
    ).toEqual({
      authenticated: true,
      configured: true,
      username: 'owner',
      sessionId,
      expiresAt,
    });

    expect(() =>
      authSessionResponseSchema.parse({
        authenticated: true,
        configured: true,
        sessionId: 'not-a-uuid',
      }),
    ).toThrow();
  });

  it('validates active session summaries and lists strictly', () => {
    const summary = activeSessionSummarySchema.parse({
      id: '11111111-2222-4333-8444-555555555555',
      userAgent: 'Mozilla/5.0',
      createdAt: '2026-11-28T10:00:00.000Z',
      lastSeenAt: '2026-11-28T11:00:00.000Z',
      expiresAt: '2026-12-28T10:00:00.000Z',
      current: true,
    });

    expect(
      activeSessionsResponseSchema.parse({
        sessions: [
          summary,
          {
            ...summary,
            id: '22222222-3333-4444-8555-666666666666',
            userAgent: null,
            current: false,
          },
        ],
      }).sessions,
    ).toHaveLength(2);

    expect(() =>
      activeSessionSummarySchema.parse({
        ...summary,
        tokenHash: 'must-never-leak',
      }),
    ).toThrow();
  });
});
