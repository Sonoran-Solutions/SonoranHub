import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';

import { PostgresAuthStore } from './authStore.js';
import { PostgresConnectorStore } from './connectorStore.js';
import type { ConnectorTokenRecord } from './connectorStore.js';

const { Pool } = pg;
const hasDatabase = Boolean(process.env.DATABASE_URL?.trim());
const pool = hasDatabase ? new Pool({ connectionString: process.env.DATABASE_URL }) : undefined;
const accountId = `connector-test-${randomUUID().slice(0, 8)}`;

describe.skipIf(!hasDatabase)('PostgresConnectorStore', () => {
  let store: PostgresConnectorStore;
  const clientId = `shc_test_${randomUUID().slice(0, 8)}`;
  const now = new Date('2026-11-30T12:00:00Z');

  function token(grantId: string, suffix: string): ConnectorTokenRecord {
    return {
      id: randomUUID(),
      grantId,
      clientId,
      accountId,
      accessTokenHash: `access-${suffix}-${randomUUID()}`,
      refreshTokenHash: `refresh-${suffix}-${randomUUID()}`,
      accessExpiresAt: new Date(now.getTime() + 3_600_000).toISOString(),
      refreshExpiresAt: new Date(now.getTime() + 86_400_000).toISOString(),
      createdAt: now.toISOString(),
      lastUsedAt: null,
      revokedAt: null,
    };
  }

  beforeAll(async () => {
    store = new PostgresConnectorStore(pool!);
    await new PostgresAuthStore(pool!).upsertOwnerAccount({
      id: accountId,
      username: accountId,
      passwordHash: 'scrypt$16384$8$1$000102030405060708090a0b0c0d0e0f$' + '00'.repeat(64),
    });
  });

  afterAll(async () => {
    await pool?.query('DELETE FROM connector_oauth_clients WHERE client_id LIKE $1', [
      'shc_test_%',
    ]);
    await pool?.query('DELETE FROM owner_accounts WHERE id = $1', [accountId]);
    await pool?.end();
  });

  it('stores clients and rotates tokens atomically', async () => {
    await store.createClient({
      clientId,
      clientName: 'Claude',
      redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
      createdAt: now.toISOString(),
    });
    expect(await store.getClient(clientId)).toMatchObject({
      clientName: 'Claude',
      redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
    });

    const grantId = randomUUID();
    const first = await store.createToken(token(grantId, 'first'));
    expect(await store.getTokenByAccessHash(first.accessTokenHash)).toMatchObject({
      id: first.id,
      revokedAt: null,
    });

    const second = token(grantId, 'second');
    expect(await store.rotateToken(first.id, second, now)).toBe(true);
    expect(await store.rotateToken(first.id, token(grantId, 'third'), now)).toBe(false);
    expect((await store.getTokenByRefreshHash(first.refreshTokenHash))?.revokedAt).not.toBeNull();

    await store.touchToken(second.id, now);
    expect((await store.getTokenByAccessHash(second.accessTokenHash))?.lastUsedAt).toBe(
      now.toISOString(),
    );
    expect((await store.listActiveTokens(now)).map((record) => record.id)).toContain(second.id);

    expect(await store.revokeGrant(grantId, now)).toBe(1);
    expect((await store.listActiveTokens(now)).map((record) => record.id)).not.toContain(second.id);
  });

  it('deletes only unused clients past the cutoff', async () => {
    const unusedId = `shc_test_unused_${randomUUID().slice(0, 8)}`;
    await store.createClient({
      clientId: unusedId,
      clientName: null,
      redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    await store.deleteUnusedClients(now);
    expect(await store.getClient(unusedId)).toBeNull();
    expect(await store.getClient(clientId)).not.toBeNull();
  });
});
