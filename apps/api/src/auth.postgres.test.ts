import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';

import { hashPassword, hashSessionToken } from './auth.js';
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

  afterAll(async () => {
    await pool?.end();
  });
});
