import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';

import { AuthService, hashPassword, hashSessionToken } from './auth.js';
import { PostgresAuthStore } from './authStore.js';

const { Pool } = pg;
const hasDatabase = Boolean(process.env.DATABASE_URL?.trim());
const pool = hasDatabase ? new Pool({ connectionString: process.env.DATABASE_URL }) : undefined;

describe.skipIf(!hasDatabase)('PostgresAuthStore', () => {
  let store: PostgresAuthStore;

  beforeAll(async () => {
    await pool?.query('TRUNCATE TABLE user_sessions, owner_accounts CASCADE');
    store = new PostgresAuthStore(pool!);
  });

  it('upserts owner account, updates password hash, and manages revocable sessions', async () => {
    expect(await store.hasOwnerAccount()).toBe(false);

    const hash1 = await hashPassword('initial-owner-password-123');
    const account = await store.upsertOwnerAccount({
      username: 'owner',
      passwordHash: hash1,
    });
    expect(account.id).toBe('owner');
    expect(account.username).toBe('owner');
    expect(await store.hasOwnerAccount()).toBe(true);

    const fetched = await store.getOwnerByUsername('owner');
    expect(fetched?.passwordHash).toBe(hash1);

    const now = new Date('2026-11-28T12:00:00.000Z');
    const future = new Date('2026-12-28T12:00:00.000Z');
    const past = new Date('2026-11-27T12:00:00.000Z');

    const session1 = await store.createSession({
      id: randomUUID(),
      accountId: account.id,
      tokenHash: hashSessionToken('token-one'),
      userAgent: 'TestAgent/1',
      createdAt: now.toISOString(),
      lastSeenAt: now.toISOString(),
      expiresAt: future.toISOString(),
      revokedAt: null,
    });
    const session2 = await store.createSession({
      id: randomUUID(),
      accountId: account.id,
      tokenHash: hashSessionToken('token-two'),
      userAgent: 'TestAgent/2',
      createdAt: now.toISOString(),
      lastSeenAt: now.toISOString(),
      expiresAt: future.toISOString(),
      revokedAt: null,
    });
    await store.createSession({
      id: randomUUID(),
      accountId: account.id,
      tokenHash: hashSessionToken('token-expired'),
      userAgent: 'ExpiredAgent',
      createdAt: past.toISOString(),
      lastSeenAt: past.toISOString(),
      expiresAt: past.toISOString(),
      revokedAt: null,
    });

    const loaded = await store.getSessionByTokenHash(session1.tokenHash);
    expect(loaded?.id).toBe(session1.id);

    const touchedAt = new Date('2026-11-28T13:00:00.000Z');
    await store.touchSession(session1.id, touchedAt);
    const active = await store.listActiveSessions(account.id, touchedAt);
    expect(active.map((s) => s.id)).toEqual([session1.id, session2.id]);
    expect(active[0]?.lastSeenAt).toBe(touchedAt.toISOString());

    const hash2 = await hashPassword('updated-owner-password-456');
    const updated = await store.updateOwnerPasswordHash(account.id, hash2, touchedAt);
    expect(updated?.passwordHash).toBe(hash2);

    const revokedOthers = await store.revokeAllSessions(account.id, touchedAt, {
      exceptSessionId: session1.id,
    });
    expect(revokedOthers).toBe(1);
    expect((await store.listActiveSessions(account.id, touchedAt)).map((s) => s.id)).toEqual([
      session1.id,
    ]);

    expect(await store.revokeSessionById(session1.id, touchedAt)).toBe(true);
    expect(await store.revokeSessionById(session1.id, touchedAt)).toBe(false);
    expect(await store.listActiveSessions(account.id, touchedAt)).toHaveLength(0);
  });

  it('preserves password changes across ensureOwnerAccount, supports forceReset, and updates password atomically (H1, L2)', async () => {
    await pool?.query('TRUNCATE TABLE user_sessions, owner_accounts CASCADE');

    const now = new Date('2026-11-28T14:00:00.000Z');
    const authService = new AuthService({
      store,
      now: () => now,
    });

    const initialPassword = 'initial-postgres-password-123';
    const initialHash = await hashPassword(initialPassword);
    const created = await authService.ensureOwnerAccount({
      username: 'owner',
      passwordHash: initialHash,
    });
    expect(created.passwordHash).toBe(initialHash);

    const { session: sessionA } = await authService.createSessionForAccount(created.id, 'Client-A');
    const { session: sessionB } = await authService.createSessionForAccount(created.id, 'Client-B');

    // Atomic password change revokes other sessions while preserving current session
    const rotatedPassword = 'rotated-postgres-password-456';
    const changeResult = await authService.changePassword({
      accountId: created.id,
      currentSessionId: sessionA.id,
      currentPassword: initialPassword,
      newPassword: rotatedPassword,
    });
    expect(changeResult).toEqual({ ok: true, revokedSessions: 1 });

    const activeAfterChange = await store.listActiveSessions(created.id, now);
    expect(activeAfterChange.map((s) => s.id)).toEqual([sessionA.id]);
    expect(activeAfterChange.map((s) => s.id)).not.toContain(sessionB.id);

    const afterChange = await store.getOwnerById(created.id);
    expect(afterChange).not.toBeNull();
    expect(afterChange?.passwordHash).not.toBe(initialHash);

    // Re-running startup bootstrap without forceReset preserves the rotated password hash
    const ensured = await authService.ensureOwnerAccount({
      username: 'owner',
      passwordHash: initialHash,
    });
    expect(ensured.passwordHash).toBe(afterChange?.passwordHash);

    // Explicit forceReset overwrites the hash AND revokes all remaining sessions atomically
    const resetAccount = await authService.ensureOwnerAccount({
      username: 'owner',
      passwordHash: initialHash,
      forceReset: true,
    });
    expect(resetAccount.passwordHash).toBe(initialHash);
    expect(await store.listActiveSessions(created.id, now)).toHaveLength(0);
  });

  afterAll(async () => {
    await pool?.end();
  });
});
