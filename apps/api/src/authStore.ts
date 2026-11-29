import type { Pool } from 'pg';

export const DEFAULT_OWNER_ACCOUNT_ID = 'owner';

export interface OwnerAccountRecord {
  readonly id: string;
  readonly username: string;
  readonly passwordHash: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface UserSessionRecord {
  readonly id: string;
  readonly accountId: string;
  readonly tokenHash: string;
  readonly userAgent: string | null;
  readonly createdAt: string;
  readonly lastSeenAt: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
}

export interface UpsertOwnerAccountInput {
  readonly id?: string;
  readonly username: string;
  readonly passwordHash: string;
  readonly now?: Date;
}

export interface EnsureOwnerAccountInput extends UpsertOwnerAccountInput {
  readonly forceReset?: boolean;
}

export interface UpdatePasswordResult {
  readonly account: OwnerAccountRecord;
  readonly revokedSessions: number;
}

export interface AuthStore {
  hasOwnerAccount(): Promise<boolean>;
  getOwnerByUsername(username: string): Promise<OwnerAccountRecord | null>;
  getOwnerById(id: string): Promise<OwnerAccountRecord | null>;
  ensureOwnerAccount(input: EnsureOwnerAccountInput): Promise<OwnerAccountRecord>;
  upsertOwnerAccount(input: UpsertOwnerAccountInput): Promise<OwnerAccountRecord>;
  updateOwnerPasswordHash(
    accountId: string,
    passwordHash: string,
    now?: Date,
  ): Promise<OwnerAccountRecord | null>;
  updatePasswordAndRevokeOtherSessions(
    accountId: string,
    passwordHash: string,
    exceptSessionId: string,
    now?: Date,
  ): Promise<UpdatePasswordResult | null>;
  createSession(session: UserSessionRecord): Promise<UserSessionRecord>;
  getSessionByTokenHash(tokenHash: string): Promise<UserSessionRecord | null>;
  touchSession(sessionId: string, lastSeenAt: Date): Promise<void>;
  listActiveSessions(accountId: string, now: Date): Promise<readonly UserSessionRecord[]>;
  revokeSessionById(sessionId: string, revokedAt: Date): Promise<boolean>;
  revokeAllSessions(
    accountId: string,
    revokedAt: Date,
    options?: { readonly exceptSessionId?: string },
  ): Promise<number>;
}

export class InMemoryAuthStore implements AuthStore {
  private readonly accountsById = new Map<string, OwnerAccountRecord>();
  private readonly sessionsById = new Map<string, UserSessionRecord>();
  private readonly sessionIdByTokenHash = new Map<string, string>();

  async hasOwnerAccount(): Promise<boolean> {
    return this.accountsById.size > 0;
  }

  async getOwnerByUsername(username: string): Promise<OwnerAccountRecord | null> {
    for (const account of this.accountsById.values()) {
      if (account.username === username) {
        return { ...account };
      }
    }
    return null;
  }

  async getOwnerById(id: string): Promise<OwnerAccountRecord | null> {
    const account = this.accountsById.get(id);
    return account ? { ...account } : null;
  }

  async ensureOwnerAccount(input: EnsureOwnerAccountInput): Promise<OwnerAccountRecord> {
    const id = input.id ?? DEFAULT_OWNER_ACCOUNT_ID;
    const now = input.now ?? new Date();
    const existing = this.accountsById.get(id);
    if (existing && !input.forceReset) {
      return { ...existing };
    }

    const record = await this.upsertOwnerAccount({
      id,
      username: input.username,
      passwordHash: input.passwordHash,
      now,
    });
    if (input.forceReset) {
      await this.revokeAllSessions(id, now);
    }
    return record;
  }

  async upsertOwnerAccount(input: UpsertOwnerAccountInput): Promise<OwnerAccountRecord> {
    const id = input.id ?? DEFAULT_OWNER_ACCOUNT_ID;
    const nowIso = (input.now ?? new Date()).toISOString();

    for (const existing of this.accountsById.values()) {
      if (existing.username === input.username && existing.id !== id) {
        throw new Error(`Owner username "${input.username}" is already in use`);
      }
    }

    const previous = this.accountsById.get(id);
    const record: OwnerAccountRecord = {
      id,
      username: input.username,
      passwordHash: input.passwordHash,
      createdAt: previous?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };
    this.accountsById.set(id, record);
    return { ...record };
  }

  async updateOwnerPasswordHash(
    accountId: string,
    passwordHash: string,
    now: Date = new Date(),
  ): Promise<OwnerAccountRecord | null> {
    const existing = this.accountsById.get(accountId);
    if (!existing) {
      return null;
    }
    const updated: OwnerAccountRecord = {
      ...existing,
      passwordHash,
      updatedAt: now.toISOString(),
    };
    this.accountsById.set(accountId, updated);
    return { ...updated };
  }

  async updatePasswordAndRevokeOtherSessions(
    accountId: string,
    passwordHash: string,
    exceptSessionId: string,
    now: Date = new Date(),
  ): Promise<UpdatePasswordResult | null> {
    const updated = await this.updateOwnerPasswordHash(accountId, passwordHash, now);
    if (!updated) {
      return null;
    }
    const revokedSessions = await this.revokeAllSessions(accountId, now, {
      exceptSessionId,
    });
    return { account: updated, revokedSessions };
  }

  async createSession(session: UserSessionRecord): Promise<UserSessionRecord> {
    if (!this.accountsById.has(session.accountId)) {
      throw new Error(`Owner account "${session.accountId}" does not exist`);
    }
    if (this.sessionIdByTokenHash.has(session.tokenHash)) {
      throw new Error('Duplicate session token hash');
    }
    const copy: UserSessionRecord = { ...session };
    this.sessionsById.set(copy.id, copy);
    this.sessionIdByTokenHash.set(copy.tokenHash, copy.id);
    return { ...copy };
  }

  async getSessionByTokenHash(tokenHash: string): Promise<UserSessionRecord | null> {
    const sessionId = this.sessionIdByTokenHash.get(tokenHash);
    if (!sessionId) {
      return null;
    }
    const session = this.sessionsById.get(sessionId);
    return session ? { ...session } : null;
  }

  async touchSession(sessionId: string, lastSeenAt: Date): Promise<void> {
    const existing = this.sessionsById.get(sessionId);
    if (!existing || existing.revokedAt !== null) {
      return;
    }
    this.sessionsById.set(sessionId, {
      ...existing,
      lastSeenAt: lastSeenAt.toISOString(),
    });
  }

  async listActiveSessions(accountId: string, now: Date): Promise<readonly UserSessionRecord[]> {
    const nowMs = now.getTime();
    const active: UserSessionRecord[] = [];
    for (const session of this.sessionsById.values()) {
      if (
        session.accountId === accountId &&
        session.revokedAt === null &&
        Date.parse(session.expiresAt) > nowMs
      ) {
        active.push({ ...session });
      }
    }
    active.sort((a, b) => {
      const lastSeenDiff = Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt);
      if (lastSeenDiff !== 0) return lastSeenDiff;
      return Date.parse(b.createdAt) - Date.parse(a.createdAt);
    });
    return active;
  }

  async revokeSessionById(sessionId: string, revokedAt: Date): Promise<boolean> {
    const existing = this.sessionsById.get(sessionId);
    if (!existing || existing.revokedAt !== null) {
      return false;
    }
    this.sessionsById.set(sessionId, {
      ...existing,
      revokedAt: revokedAt.toISOString(),
    });
    return true;
  }

  async revokeAllSessions(
    accountId: string,
    revokedAt: Date,
    options?: { readonly exceptSessionId?: string },
  ): Promise<number> {
    const revokedAtMs = revokedAt.getTime();
    const revokedAtIso = revokedAt.toISOString();
    let count = 0;
    for (const [id, session] of this.sessionsById.entries()) {
      if (
        session.accountId === accountId &&
        session.revokedAt === null &&
        Date.parse(session.expiresAt) > revokedAtMs &&
        id !== options?.exceptSessionId
      ) {
        this.sessionsById.set(id, {
          ...session,
          revokedAt: revokedAtIso,
        });
        count += 1;
      }
    }
    return count;
  }
}

interface OwnerAccountRow {
  readonly id: string;
  readonly username: string;
  readonly password_hash: string;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface UserSessionRow {
  readonly id: string;
  readonly account_id: string;
  readonly token_hash: string;
  readonly user_agent: string | null;
  readonly created_at: Date | string;
  readonly last_seen_at: Date | string;
  readonly expires_at: Date | string;
  readonly revoked_at: Date | string | null;
}

export class PostgresAuthStore implements AuthStore {
  constructor(private readonly pool: Pool) {}

  async hasOwnerAccount(): Promise<boolean> {
    const result = await this.pool.query('SELECT 1 FROM owner_accounts LIMIT 1');
    return (result.rowCount ?? 0) > 0;
  }

  async getOwnerByUsername(username: string): Promise<OwnerAccountRecord | null> {
    const result = await this.pool.query<OwnerAccountRow>(
      `SELECT id, username, password_hash, created_at, updated_at
       FROM owner_accounts
       WHERE username = $1`,
      [username],
    );
    const row = result.rows[0];
    return row ? mapOwnerAccountRow(row) : null;
  }

  async getOwnerById(id: string): Promise<OwnerAccountRecord | null> {
    const result = await this.pool.query<OwnerAccountRow>(
      `SELECT id, username, password_hash, created_at, updated_at
       FROM owner_accounts
       WHERE id = $1`,
      [id],
    );
    const row = result.rows[0];
    return row ? mapOwnerAccountRow(row) : null;
  }

  async ensureOwnerAccount(input: EnsureOwnerAccountInput): Promise<OwnerAccountRecord> {
    const id = input.id ?? DEFAULT_OWNER_ACCOUNT_ID;
    const nowIso = (input.now ?? new Date()).toISOString();

    if (!input.forceReset) {
      const inserted = await this.pool.query<OwnerAccountRow>(
        `INSERT INTO owner_accounts (id, username, password_hash, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $4)
         ON CONFLICT (id) DO NOTHING
         RETURNING id, username, password_hash, created_at, updated_at`,
        [id, input.username, input.passwordHash, nowIso],
      );
      const insertedRow = inserted.rows[0];
      if (insertedRow) {
        return mapOwnerAccountRow(insertedRow);
      }

      const existing = await this.getOwnerById(id);
      if (!existing) {
        throw new Error('Failed to ensure owner account');
      }
      return existing;
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query<OwnerAccountRow>(
        `INSERT INTO owner_accounts (id, username, password_hash, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $4)
         ON CONFLICT (id) DO UPDATE SET
           username = EXCLUDED.username,
           password_hash = EXCLUDED.password_hash,
           updated_at = EXCLUDED.updated_at
         RETURNING id, username, password_hash, created_at, updated_at`,
        [id, input.username, input.passwordHash, nowIso],
      );
      const row = result.rows[0];
      if (!row) {
        throw new Error('Failed to force-reset owner account');
      }
      await client.query(
        `UPDATE user_sessions
         SET revoked_at = $2
         WHERE account_id = $1 AND revoked_at IS NULL`,
        [id, nowIso],
      );
      await client.query('COMMIT');
      return mapOwnerAccountRow(row);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async upsertOwnerAccount(input: UpsertOwnerAccountInput): Promise<OwnerAccountRecord> {
    const id = input.id ?? DEFAULT_OWNER_ACCOUNT_ID;
    const nowIso = (input.now ?? new Date()).toISOString();
    const result = await this.pool.query<OwnerAccountRow>(
      `INSERT INTO owner_accounts (id, username, password_hash, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $4)
       ON CONFLICT (id) DO UPDATE SET
         username = EXCLUDED.username,
         password_hash = EXCLUDED.password_hash,
         updated_at = EXCLUDED.updated_at
       RETURNING id, username, password_hash, created_at, updated_at`,
      [id, input.username, input.passwordHash, nowIso],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error('Failed to upsert owner account');
    }
    return mapOwnerAccountRow(row);
  }

  async updateOwnerPasswordHash(
    accountId: string,
    passwordHash: string,
    now: Date = new Date(),
  ): Promise<OwnerAccountRecord | null> {
    const result = await this.pool.query<OwnerAccountRow>(
      `UPDATE owner_accounts
       SET password_hash = $2, updated_at = $3
       WHERE id = $1
       RETURNING id, username, password_hash, created_at, updated_at`,
      [accountId, passwordHash, now.toISOString()],
    );
    const row = result.rows[0];
    return row ? mapOwnerAccountRow(row) : null;
  }

  async updatePasswordAndRevokeOtherSessions(
    accountId: string,
    passwordHash: string,
    exceptSessionId: string,
    now: Date = new Date(),
  ): Promise<UpdatePasswordResult | null> {
    const nowIso = now.toISOString();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const accountResult = await client.query<OwnerAccountRow>(
        `UPDATE owner_accounts
         SET password_hash = $2, updated_at = $3
         WHERE id = $1
         RETURNING id, username, password_hash, created_at, updated_at`,
        [accountId, passwordHash, nowIso],
      );
      const row = accountResult.rows[0];
      if (!row) {
        await client.query('ROLLBACK');
        return null;
      }
      const revokeResult = await client.query(
        `UPDATE user_sessions
         SET revoked_at = $2
         WHERE account_id = $1 AND revoked_at IS NULL AND expires_at > $2 AND id <> $3`,
        [accountId, nowIso, exceptSessionId],
      );
      await client.query('COMMIT');
      return {
        account: mapOwnerAccountRow(row),
        revokedSessions: revokeResult.rowCount ?? 0,
      };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async createSession(session: UserSessionRecord): Promise<UserSessionRecord> {
    const result = await this.pool.query<UserSessionRow>(
      `INSERT INTO user_sessions (
         id,
         account_id,
         token_hash,
         user_agent,
         created_at,
         last_seen_at,
         expires_at,
         revoked_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, account_id, token_hash, user_agent, created_at, last_seen_at, expires_at, revoked_at`,
      [
        session.id,
        session.accountId,
        session.tokenHash,
        session.userAgent,
        session.createdAt,
        session.lastSeenAt,
        session.expiresAt,
        session.revokedAt,
      ],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error('Failed to create user session');
    }
    return mapUserSessionRow(row);
  }

  async getSessionByTokenHash(tokenHash: string): Promise<UserSessionRecord | null> {
    const result = await this.pool.query<UserSessionRow>(
      `SELECT id, account_id, token_hash, user_agent, created_at, last_seen_at, expires_at, revoked_at
       FROM user_sessions
       WHERE token_hash = $1`,
      [tokenHash],
    );
    const row = result.rows[0];
    return row ? mapUserSessionRow(row) : null;
  }

  async touchSession(sessionId: string, lastSeenAt: Date): Promise<void> {
    await this.pool.query(
      `UPDATE user_sessions
       SET last_seen_at = $2
       WHERE id = $1 AND revoked_at IS NULL`,
      [sessionId, lastSeenAt.toISOString()],
    );
  }

  async listActiveSessions(accountId: string, now: Date): Promise<readonly UserSessionRecord[]> {
    const result = await this.pool.query<UserSessionRow>(
      `SELECT id, account_id, token_hash, user_agent, created_at, last_seen_at, expires_at, revoked_at
       FROM user_sessions
       WHERE account_id = $1 AND revoked_at IS NULL AND expires_at > $2
       ORDER BY last_seen_at DESC, created_at DESC`,
      [accountId, now.toISOString()],
    );
    return result.rows.map(mapUserSessionRow);
  }

  async revokeSessionById(sessionId: string, revokedAt: Date): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE user_sessions
       SET revoked_at = $2
       WHERE id = $1 AND revoked_at IS NULL`,
      [sessionId, revokedAt.toISOString()],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async revokeAllSessions(
    accountId: string,
    revokedAt: Date,
    options?: { readonly exceptSessionId?: string },
  ): Promise<number> {
    if (options?.exceptSessionId) {
      const result = await this.pool.query(
        `UPDATE user_sessions
         SET revoked_at = $2
         WHERE account_id = $1 AND revoked_at IS NULL AND expires_at > $2 AND id <> $3`,
        [accountId, revokedAt.toISOString(), options.exceptSessionId],
      );
      return result.rowCount ?? 0;
    }

    const result = await this.pool.query(
      `UPDATE user_sessions
       SET revoked_at = $2
       WHERE account_id = $1 AND revoked_at IS NULL AND expires_at > $2`,
      [accountId, revokedAt.toISOString()],
    );
    return result.rowCount ?? 0;
  }
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapOwnerAccountRow(row: OwnerAccountRow): OwnerAccountRecord {
  return {
    id: row.id,
    username: row.username,
    passwordHash: row.password_hash,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

function mapUserSessionRow(row: UserSessionRow): UserSessionRecord {
  return {
    id: row.id,
    accountId: row.account_id,
    tokenHash: row.token_hash,
    userAgent: row.user_agent,
    createdAt: toIsoString(row.created_at),
    lastSeenAt: toIsoString(row.last_seen_at),
    expiresAt: toIsoString(row.expires_at),
    revokedAt: row.revoked_at ? toIsoString(row.revoked_at) : null,
  };
}
