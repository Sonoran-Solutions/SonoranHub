import type { Pool } from 'pg';

import { inTransaction } from './postgres.js';

export interface ConnectorClientRecord {
  readonly clientId: string;
  readonly clientName: string | null;
  readonly redirectUris: readonly string[];
  readonly createdAt: string;
}

export interface ConnectorTokenRecord {
  readonly id: string;
  /** Every token issued from one authorization shares a grant ID, so a replayed refresh token can revoke them all. */
  readonly grantId: string;
  readonly clientId: string;
  readonly accountId: string;
  readonly accessTokenHash: string;
  readonly refreshTokenHash: string;
  readonly accessExpiresAt: string;
  readonly refreshExpiresAt: string;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
  readonly revokedAt: string | null;
}

export interface ConnectorStore {
  createClient(client: ConnectorClientRecord): Promise<ConnectorClientRecord>;
  getClient(clientId: string): Promise<ConnectorClientRecord | null>;
  countClients(): Promise<number>;
  /** Delete clients created before the cutoff that never received a token. */
  deleteUnusedClients(createdBefore: Date): Promise<number>;
  createToken(token: ConnectorTokenRecord): Promise<ConnectorTokenRecord>;
  getTokenByAccessHash(accessTokenHash: string): Promise<ConnectorTokenRecord | null>;
  getTokenByRefreshHash(refreshTokenHash: string): Promise<ConnectorTokenRecord | null>;
  /**
   * Revoke `previousId` and store `next` atomically. Returns false, storing nothing, when the
   * previous token was already revoked (a refresh token replay or a concurrent refresh).
   */
  rotateToken(previousId: string, next: ConnectorTokenRecord, now: Date): Promise<boolean>;
  touchToken(tokenId: string, now: Date): Promise<void>;
  listActiveTokens(now: Date): Promise<readonly ConnectorTokenRecord[]>;
  revokeToken(tokenId: string, now: Date): Promise<boolean>;
  revokeGrant(grantId: string, now: Date): Promise<number>;
  revokeAllTokens(now: Date): Promise<number>;
}

export class InMemoryConnectorStore implements ConnectorStore {
  private readonly clients = new Map<string, ConnectorClientRecord>();
  private readonly tokens = new Map<string, ConnectorTokenRecord>();

  async createClient(client: ConnectorClientRecord): Promise<ConnectorClientRecord> {
    this.clients.set(client.clientId, client);
    return client;
  }

  async getClient(clientId: string): Promise<ConnectorClientRecord | null> {
    return this.clients.get(clientId) ?? null;
  }

  async countClients(): Promise<number> {
    return this.clients.size;
  }

  async deleteUnusedClients(createdBefore: Date): Promise<number> {
    const used = new Set([...this.tokens.values()].map((token) => token.clientId));
    let deleted = 0;
    for (const client of [...this.clients.values()]) {
      if (!used.has(client.clientId) && Date.parse(client.createdAt) < createdBefore.getTime()) {
        this.clients.delete(client.clientId);
        deleted += 1;
      }
    }
    return deleted;
  }

  async createToken(token: ConnectorTokenRecord): Promise<ConnectorTokenRecord> {
    this.tokens.set(token.id, token);
    return token;
  }

  async getTokenByAccessHash(accessTokenHash: string): Promise<ConnectorTokenRecord | null> {
    return this.findToken((token) => token.accessTokenHash === accessTokenHash);
  }

  async getTokenByRefreshHash(refreshTokenHash: string): Promise<ConnectorTokenRecord | null> {
    return this.findToken((token) => token.refreshTokenHash === refreshTokenHash);
  }

  async rotateToken(previousId: string, next: ConnectorTokenRecord, now: Date): Promise<boolean> {
    const previous = this.tokens.get(previousId);
    if (!previous || previous.revokedAt !== null) return false;
    this.tokens.set(previousId, { ...previous, revokedAt: now.toISOString() });
    this.tokens.set(next.id, next);
    return true;
  }

  async touchToken(tokenId: string, now: Date): Promise<void> {
    const token = this.tokens.get(tokenId);
    if (token) this.tokens.set(tokenId, { ...token, lastUsedAt: now.toISOString() });
  }

  async listActiveTokens(now: Date): Promise<readonly ConnectorTokenRecord[]> {
    return [...this.tokens.values()]
      .filter((token) => token.revokedAt === null && Date.parse(token.refreshExpiresAt) > +now)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  async revokeToken(tokenId: string, now: Date): Promise<boolean> {
    const token = this.tokens.get(tokenId);
    if (!token || token.revokedAt !== null) return false;
    this.tokens.set(tokenId, { ...token, revokedAt: now.toISOString() });
    return true;
  }

  async revokeGrant(grantId: string, now: Date): Promise<number> {
    return this.revokeWhere((token) => token.grantId === grantId, now);
  }

  async revokeAllTokens(now: Date): Promise<number> {
    return this.revokeWhere(() => true, now);
  }

  private revokeWhere(predicate: (token: ConnectorTokenRecord) => boolean, now: Date): number {
    let revoked = 0;
    for (const token of [...this.tokens.values()]) {
      if (token.revokedAt === null && predicate(token)) {
        this.tokens.set(token.id, { ...token, revokedAt: now.toISOString() });
        revoked += 1;
      }
    }
    return revoked;
  }

  private findToken(
    predicate: (token: ConnectorTokenRecord) => boolean,
  ): ConnectorTokenRecord | null {
    for (const token of this.tokens.values()) {
      if (predicate(token)) return token;
    }
    return null;
  }
}

interface ClientRow {
  client_id: string;
  client_name: string | null;
  redirect_uris: unknown;
  created_at: Date | string;
}

interface TokenRow {
  id: string;
  grant_id: string;
  client_id: string;
  account_id: string;
  access_token_hash: string;
  refresh_token_hash: string;
  access_expires_at: Date | string;
  refresh_expires_at: Date | string;
  created_at: Date | string;
  last_used_at: Date | string | null;
  revoked_at: Date | string | null;
}

const TOKEN_COLUMNS = `id, grant_id, client_id, account_id, access_token_hash, refresh_token_hash,
  access_expires_at, refresh_expires_at, created_at, last_used_at, revoked_at`;

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toIsoOrNull(value: Date | string | null): string | null {
  return value === null ? null : toIso(value);
}

function mapClient(row: ClientRow): ConnectorClientRecord {
  const redirectUris = Array.isArray(row.redirect_uris)
    ? row.redirect_uris.filter((uri): uri is string => typeof uri === 'string')
    : [];
  return {
    clientId: row.client_id,
    clientName: row.client_name,
    redirectUris,
    createdAt: toIso(row.created_at),
  };
}

function mapToken(row: TokenRow): ConnectorTokenRecord {
  return {
    id: row.id,
    grantId: row.grant_id,
    clientId: row.client_id,
    accountId: row.account_id,
    accessTokenHash: row.access_token_hash,
    refreshTokenHash: row.refresh_token_hash,
    accessExpiresAt: toIso(row.access_expires_at),
    refreshExpiresAt: toIso(row.refresh_expires_at),
    createdAt: toIso(row.created_at),
    lastUsedAt: toIsoOrNull(row.last_used_at),
    revokedAt: toIsoOrNull(row.revoked_at),
  };
}

function tokenValues(token: ConnectorTokenRecord): unknown[] {
  return [
    token.id,
    token.grantId,
    token.clientId,
    token.accountId,
    token.accessTokenHash,
    token.refreshTokenHash,
    token.accessExpiresAt,
    token.refreshExpiresAt,
    token.createdAt,
    token.lastUsedAt,
    token.revokedAt,
  ];
}

const INSERT_TOKEN_SQL = `INSERT INTO connector_oauth_tokens (${TOKEN_COLUMNS})
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
  RETURNING ${TOKEN_COLUMNS}`;

export class PostgresConnectorStore implements ConnectorStore {
  constructor(private readonly pool: Pool) {}

  async createClient(client: ConnectorClientRecord): Promise<ConnectorClientRecord> {
    const result = await this.pool.query<ClientRow>(
      `INSERT INTO connector_oauth_clients (client_id, client_name, redirect_uris, created_at)
       VALUES ($1, $2, $3::jsonb, $4)
       RETURNING client_id, client_name, redirect_uris, created_at`,
      [client.clientId, client.clientName, JSON.stringify(client.redirectUris), client.createdAt],
    );
    return mapClient(result.rows[0]!);
  }

  async getClient(clientId: string): Promise<ConnectorClientRecord | null> {
    const result = await this.pool.query<ClientRow>(
      `SELECT client_id, client_name, redirect_uris, created_at
       FROM connector_oauth_clients WHERE client_id = $1`,
      [clientId],
    );
    const row = result.rows[0];
    return row ? mapClient(row) : null;
  }

  async countClients(): Promise<number> {
    const result = await this.pool.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM connector_oauth_clients',
    );
    return Number(result.rows[0]?.count ?? 0);
  }

  async deleteUnusedClients(createdBefore: Date): Promise<number> {
    const result = await this.pool.query(
      `DELETE FROM connector_oauth_clients c
       WHERE c.created_at < $1
         AND NOT EXISTS (SELECT 1 FROM connector_oauth_tokens t WHERE t.client_id = c.client_id)`,
      [createdBefore.toISOString()],
    );
    return result.rowCount ?? 0;
  }

  async createToken(token: ConnectorTokenRecord): Promise<ConnectorTokenRecord> {
    const result = await this.pool.query<TokenRow>(INSERT_TOKEN_SQL, tokenValues(token));
    return mapToken(result.rows[0]!);
  }

  async getTokenByAccessHash(accessTokenHash: string): Promise<ConnectorTokenRecord | null> {
    const result = await this.pool.query<TokenRow>(
      `SELECT ${TOKEN_COLUMNS} FROM connector_oauth_tokens WHERE access_token_hash = $1`,
      [accessTokenHash],
    );
    const row = result.rows[0];
    return row ? mapToken(row) : null;
  }

  async getTokenByRefreshHash(refreshTokenHash: string): Promise<ConnectorTokenRecord | null> {
    const result = await this.pool.query<TokenRow>(
      `SELECT ${TOKEN_COLUMNS} FROM connector_oauth_tokens WHERE refresh_token_hash = $1`,
      [refreshTokenHash],
    );
    const row = result.rows[0];
    return row ? mapToken(row) : null;
  }

  async rotateToken(previousId: string, next: ConnectorTokenRecord, now: Date): Promise<boolean> {
    return inTransaction(this.pool, async (client) => {
      const revoked = await client.query(
        `UPDATE connector_oauth_tokens SET revoked_at = $2
         WHERE id = $1 AND revoked_at IS NULL`,
        [previousId, now.toISOString()],
      );
      if ((revoked.rowCount ?? 0) === 0) return false;
      await client.query(INSERT_TOKEN_SQL, tokenValues(next));
      return true;
    });
  }

  async touchToken(tokenId: string, now: Date): Promise<void> {
    await this.pool.query('UPDATE connector_oauth_tokens SET last_used_at = $2 WHERE id = $1', [
      tokenId,
      now.toISOString(),
    ]);
  }

  async listActiveTokens(now: Date): Promise<readonly ConnectorTokenRecord[]> {
    const result = await this.pool.query<TokenRow>(
      `SELECT ${TOKEN_COLUMNS} FROM connector_oauth_tokens
       WHERE revoked_at IS NULL AND refresh_expires_at > $1
       ORDER BY created_at DESC`,
      [now.toISOString()],
    );
    return result.rows.map(mapToken);
  }

  async revokeToken(tokenId: string, now: Date): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE connector_oauth_tokens SET revoked_at = $2 WHERE id = $1 AND revoked_at IS NULL`,
      [tokenId, now.toISOString()],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async revokeGrant(grantId: string, now: Date): Promise<number> {
    const result = await this.pool.query(
      `UPDATE connector_oauth_tokens SET revoked_at = $2
       WHERE grant_id = $1 AND revoked_at IS NULL`,
      [grantId, now.toISOString()],
    );
    return result.rowCount ?? 0;
  }

  async revokeAllTokens(now: Date): Promise<number> {
    const result = await this.pool.query(
      'UPDATE connector_oauth_tokens SET revoked_at = $1 WHERE revoked_at IS NULL',
      [now.toISOString()],
    );
    return result.rowCount ?? 0;
  }
}
