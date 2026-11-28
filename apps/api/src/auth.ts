import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import type { ActiveSessionSummary } from '@sonoran-hub/contracts';

import {
  DEFAULT_OWNER_ACCOUNT_ID,
  InMemoryAuthStore,
  type AuthStore,
  type OwnerAccountRecord,
  type UserSessionRecord,
} from './authStore.js';

export const SESSION_COOKIE_NAME = 'sonoran_session';
export const DEFAULT_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
export const MIN_SESSION_TTL_SECONDS = 300; // 5 minutes
export const MAX_SESSION_TTL_SECONDS = 90 * 24 * 60 * 60; // 90 days
export const DEFAULT_LOGIN_MAX_ATTEMPTS = 10;
export const DEFAULT_LOGIN_WINDOW_MS = 15 * 60 * 1000; // 15 minutes

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_SALT_BYTES = 16;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const SESSION_TOKEN_BYTES = 32;
const MAX_USER_AGENT_LENGTH = 512;
const HEX_PATTERN = /^[0-9a-f]+$/i;

// Used to perform constant-work password verification when a username is not found.
const DUMMY_PASSWORD_HASH =
  'scrypt$16384$8$1$000102030405060708090a0b0c0d0e0f$' + '00'.repeat(SCRYPT_KEYLEN);

interface ParsedScryptHash {
  readonly n: number;
  readonly r: number;
  readonly p: number;
  readonly salt: Buffer;
  readonly hash: Buffer;
}

function deriveScrypt(
  password: string,
  salt: Buffer,
  keylen: number,
  params: { readonly n: number; readonly r: number; readonly p: number },
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(
      password,
      salt,
      keylen,
      { N: params.n, r: params.r, p: params.p, maxmem: SCRYPT_MAXMEM },
      (error, derivedKey) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(derivedKey);
      },
    );
  });
}

function parseScryptHash(storedHash: string): ParsedScryptHash | null {
  const parts = storedHash.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    return null;
  }

  const nStr = parts[1];
  const rStr = parts[2];
  const pStr = parts[3];
  const saltHex = parts[4];
  const hashHex = parts[5];

  if (
    !nStr ||
    !rStr ||
    !pStr ||
    !saltHex ||
    !hashHex ||
    !/^\d+$/.test(nStr) ||
    !/^\d+$/.test(rStr) ||
    !/^\d+$/.test(pStr)
  ) {
    return null;
  }

  const n = Number(nStr);
  const r = Number(rStr);
  const p = Number(pStr);

  const isPowerOfTwo = n > 0 && (n & (n - 1)) === 0;
  if (
    !Number.isSafeInteger(n) ||
    !Number.isSafeInteger(r) ||
    !Number.isSafeInteger(p) ||
    !isPowerOfTwo ||
    n < 1024 ||
    n > 1_048_576 ||
    r < 1 ||
    r > 64 ||
    p < 1 ||
    p > 16 ||
    128 * n * r > SCRYPT_MAXMEM
  ) {
    return null;
  }

  if (
    saltHex.length < 16 ||
    saltHex.length % 2 !== 0 ||
    !HEX_PATTERN.test(saltHex) ||
    hashHex.length < 64 ||
    hashHex.length % 2 !== 0 ||
    !HEX_PATTERN.test(hashHex)
  ) {
    return null;
  }

  return {
    n,
    r,
    p,
    salt: Buffer.from(saltHex, 'hex'),
    hash: Buffer.from(hashHex, 'hex'),
  };
}

export function isValidPasswordHash(storedHash: string): boolean {
  return parseScryptHash(storedHash) !== null;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SCRYPT_SALT_BYTES);
  const derived = await deriveScrypt(password, salt, SCRYPT_KEYLEN, {
    n: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${derived.toString('hex')}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const parsed = parseScryptHash(storedHash);
  if (!parsed) {
    return false;
  }

  try {
    const derived = await deriveScrypt(password, parsed.salt, parsed.hash.length, {
      n: parsed.n,
      r: parsed.r,
      p: parsed.p,
    });
    if (derived.length !== parsed.hash.length) {
      return false;
    }
    return timingSafeEqual(derived, parsed.hash);
  } catch {
    return false;
  }
}

export function generateSessionToken(): string {
  return randomBytes(SESSION_TOKEN_BYTES).toString('base64url');
}

export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function parseSessionTtlSeconds(value: string | undefined): number {
  if (value === undefined || value.trim() === '') {
    return DEFAULT_SESSION_TTL_SECONDS;
  }
  const trimmed = value.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(
      `SONORAN_SESSION_TTL_SECONDS must be an integer between ${MIN_SESSION_TTL_SECONDS} and ${MAX_SESSION_TTL_SECONDS}`,
    );
  }
  const parsed = Number(trimmed);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < MIN_SESSION_TTL_SECONDS ||
    parsed > MAX_SESSION_TTL_SECONDS
  ) {
    throw new Error(
      `SONORAN_SESSION_TTL_SECONDS must be an integer between ${MIN_SESSION_TTL_SECONDS} and ${MAX_SESSION_TTL_SECONDS}`,
    );
  }
  return parsed;
}

export function parseCookieSecure(environment: NodeJS.ProcessEnv): boolean {
  const explicit = environment.SONORAN_COOKIE_SECURE?.trim().toLowerCase();
  if (explicit === 'true') {
    return true;
  }
  if (explicit === 'false') {
    return false;
  }
  return environment.NODE_ENV === 'production';
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) {
    return cookies;
  }

  for (const part of cookieHeader.split(';')) {
    const separatorIndex = part.indexOf('=');
    if (separatorIndex <= 0) {
      continue;
    }
    const name = part.slice(0, separatorIndex).trim();
    if (!name) {
      continue;
    }
    const value = part.slice(separatorIndex + 1).trim();
    cookies[name] = value;
  }
  return cookies;
}

export function serializeSessionCookie(
  token: string,
  options: { readonly maxAgeSeconds: number; readonly secure: boolean },
): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${token}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${Math.max(0, Math.floor(options.maxAgeSeconds))}`,
  ];
  if (options.secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function serializeClearSessionCookie(options: { readonly secure: boolean }): string {
  const parts = [`${SESSION_COOKIE_NAME}=`, 'HttpOnly', 'SameSite=Lax', 'Path=/', 'Max-Age=0'];
  if (options.secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function firstHeaderValue(header: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(header) ? header[0] : header;
  if (raw === undefined) {
    return undefined;
  }
  const first = raw.split(',')[0]?.trim();
  return first ? first : undefined;
}

export function isForwardedHttps(
  headers: Readonly<Record<string, string | string[] | undefined>>,
): boolean {
  return firstHeaderValue(headers['x-forwarded-proto'])?.toLowerCase() === 'https';
}

export function isAllowedCsrfOrigin(options: {
  readonly origin: string | undefined;
  readonly host: string | undefined;
  readonly forwardedHost?: string | string[];
  readonly forwardedProto?: string | string[];
  readonly protocol?: string;
  readonly allowedOrigins: ReadonlySet<string>;
}): boolean {
  if (options.origin === undefined) {
    return true;
  }

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(options.origin);
  } catch {
    return false;
  }

  if (
    (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') ||
    parsedOrigin.origin !== options.origin
  ) {
    return false;
  }

  if (options.allowedOrigins.has(parsedOrigin.origin)) {
    return true;
  }

  const host = firstHeaderValue(options.forwardedHost) ?? options.host?.trim();
  if (!host) {
    return false;
  }

  const forwardedProto = firstHeaderValue(options.forwardedProto)?.toLowerCase();
  const proto =
    forwardedProto === 'http' || forwardedProto === 'https'
      ? forwardedProto
      : options.protocol === 'https'
        ? 'https'
        : 'http';

  try {
    const requestOrigin = new URL(`${proto}://${host}`).origin;
    return parsedOrigin.origin === requestOrigin;
  } catch {
    return false;
  }
}

export class LoginRateLimiter {
  private readonly failuresByIp = new Map<string, number[]>();

  constructor(
    private readonly maxAttempts: number = DEFAULT_LOGIN_MAX_ATTEMPTS,
    private readonly windowMs: number = DEFAULT_LOGIN_WINDOW_MS,
  ) {}

  isRateLimited(ip: string, nowMs: number): boolean {
    const attempts = this.pruneIp(ip, nowMs);
    return attempts.length >= this.maxAttempts;
  }

  recordFailure(ip: string, nowMs: number): void {
    const attempts = this.pruneIp(ip, nowMs);
    attempts.push(nowMs);
    this.failuresByIp.set(ip, attempts);
  }

  clear(ip: string): void {
    this.failuresByIp.delete(ip);
  }

  private pruneIp(ip: string, nowMs: number): number[] {
    const existing = this.failuresByIp.get(ip);
    if (!existing) {
      return [];
    }
    const cutoff = nowMs - this.windowMs;
    const recent = existing.filter((timestamp) => timestamp > cutoff);
    if (recent.length === 0) {
      this.failuresByIp.delete(ip);
    } else if (recent.length !== existing.length) {
      this.failuresByIp.set(ip, recent);
    }
    return recent;
  }
}

export interface AuthenticatedSession {
  readonly account: OwnerAccountRecord;
  readonly session: UserSessionRecord;
}

export type LoginResult =
  | {
      readonly ok: true;
      readonly account: OwnerAccountRecord;
      readonly session: UserSessionRecord;
      readonly token: string;
    }
  | {
      readonly ok: false;
      readonly code: 'rate_limited' | 'auth_unconfigured' | 'invalid_credentials';
    };

export type ChangePasswordResult =
  | {
      readonly ok: true;
      readonly revokedSessions: number;
    }
  | {
      readonly ok: false;
      readonly code: 'invalid_credentials' | 'account_not_found';
    };

export interface AuthServiceOptions {
  readonly store?: AuthStore;
  readonly sessionTtlSeconds?: number;
  readonly cookieSecure?: boolean;
  readonly loginMaxAttempts?: number;
  readonly loginWindowMs?: number;
  readonly now?: () => Date;
}

export class AuthService {
  readonly store: AuthStore;
  readonly sessionTtlSeconds: number;
  readonly cookieSecure: boolean;
  private readonly rateLimiter: LoginRateLimiter;
  private readonly getNow: () => Date;

  constructor(options: AuthServiceOptions = {}) {
    this.store = options.store ?? new InMemoryAuthStore();
    this.sessionTtlSeconds = options.sessionTtlSeconds ?? DEFAULT_SESSION_TTL_SECONDS;
    this.cookieSecure = options.cookieSecure ?? false;
    this.rateLimiter = new LoginRateLimiter(
      options.loginMaxAttempts ?? DEFAULT_LOGIN_MAX_ATTEMPTS,
      options.loginWindowMs ?? DEFAULT_LOGIN_WINDOW_MS,
    );
    this.getNow = options.now ?? (() => new Date());
  }

  shouldUseSecureCookie(headers: Readonly<Record<string, string | string[] | undefined>>): boolean {
    return this.cookieSecure || isForwardedHttps(headers);
  }

  async isConfigured(): Promise<boolean> {
    return this.store.hasOwnerAccount();
  }

  async ensureOwnerAccount(input: {
    readonly id?: string;
    readonly username: string;
    readonly passwordHash: string;
  }): Promise<OwnerAccountRecord> {
    const username = input.username.trim();
    if (!username) {
      throw new Error('Owner username must not be empty');
    }
    if (!isValidPasswordHash(input.passwordHash)) {
      throw new Error('Owner password hash must be a valid scrypt$<N>$<r>$<p>$<salt>$<hash> value');
    }
    return this.store.upsertOwnerAccount({
      id: input.id ?? DEFAULT_OWNER_ACCOUNT_ID,
      username,
      passwordHash: input.passwordHash,
      now: this.getNow(),
    });
  }

  async createSessionForAccount(
    accountId: string,
    userAgent: string | null = null,
  ): Promise<{ readonly session: UserSessionRecord; readonly token: string }> {
    const now = this.getNow();
    const nowIso = now.toISOString();
    const expiresAtIso = new Date(now.getTime() + this.sessionTtlSeconds * 1000).toISOString();
    const token = generateSessionToken();
    const tokenHash = hashSessionToken(token);
    const normalizedAgent = normalizeUserAgent(userAgent);

    const session = await this.store.createSession({
      id: randomUUID(),
      accountId,
      tokenHash,
      userAgent: normalizedAgent,
      createdAt: nowIso,
      lastSeenAt: nowIso,
      expiresAt: expiresAtIso,
      revokedAt: null,
    });

    return { session, token };
  }

  async login(input: {
    readonly username: string;
    readonly password: string;
    readonly ip: string;
    readonly userAgent?: string | null;
  }): Promise<LoginResult> {
    const now = this.getNow();
    const nowMs = now.getTime();
    const rateKey = input.ip || 'unknown';

    if (this.rateLimiter.isRateLimited(rateKey, nowMs)) {
      return { ok: false, code: 'rate_limited' };
    }

    const configured = await this.store.hasOwnerAccount();
    if (!configured) {
      return { ok: false, code: 'auth_unconfigured' };
    }

    const account = await this.store.getOwnerByUsername(input.username);
    if (!account) {
      await verifyPassword(input.password, DUMMY_PASSWORD_HASH);
      this.rateLimiter.recordFailure(rateKey, nowMs);
      return { ok: false, code: 'invalid_credentials' };
    }

    const valid = await verifyPassword(input.password, account.passwordHash);
    if (!valid) {
      this.rateLimiter.recordFailure(rateKey, nowMs);
      return { ok: false, code: 'invalid_credentials' };
    }

    this.rateLimiter.clear(rateKey);
    const { session, token } = await this.createSessionForAccount(
      account.id,
      input.userAgent ?? null,
    );
    return { ok: true, account, session, token };
  }

  async authenticateCookie(cookieHeader: string | undefined): Promise<AuthenticatedSession | null> {
    const cookies = parseCookies(cookieHeader);
    const token = cookies[SESSION_COOKIE_NAME];
    if (!token) {
      return null;
    }

    const tokenHash = hashSessionToken(token);
    const session = await this.store.getSessionByTokenHash(tokenHash);
    if (!session || session.revokedAt !== null) {
      return null;
    }

    const now = this.getNow();
    if (Date.parse(session.expiresAt) <= now.getTime()) {
      return null;
    }

    const account = await this.store.getOwnerById(session.accountId);
    if (!account) {
      return null;
    }

    await this.store.touchSession(session.id, now);
    return {
      account,
      session: {
        ...session,
        lastSeenAt: now.toISOString(),
      },
    };
  }

  async logout(sessionId: string): Promise<boolean> {
    return this.store.revokeSessionById(sessionId, this.getNow());
  }

  async logoutAll(accountId: string): Promise<number> {
    return this.store.revokeAllSessions(accountId, this.getNow());
  }

  async listActiveSessions(
    accountId: string,
    currentSessionId: string,
  ): Promise<ActiveSessionSummary[]> {
    const sessions = await this.store.listActiveSessions(accountId, this.getNow());
    return sessions.map((session) => ({
      id: session.id,
      userAgent: session.userAgent,
      createdAt: session.createdAt,
      lastSeenAt: session.lastSeenAt,
      expiresAt: session.expiresAt,
      current: session.id === currentSessionId,
    }));
  }

  async changePassword(input: {
    readonly accountId: string;
    readonly currentSessionId: string;
    readonly currentPassword: string;
    readonly newPassword: string;
  }): Promise<ChangePasswordResult> {
    const account = await this.store.getOwnerById(input.accountId);
    if (!account) {
      return { ok: false, code: 'account_not_found' };
    }

    const valid = await verifyPassword(input.currentPassword, account.passwordHash);
    if (!valid) {
      return { ok: false, code: 'invalid_credentials' };
    }

    const now = this.getNow();
    const newHash = await hashPassword(input.newPassword);
    await this.store.updateOwnerPasswordHash(account.id, newHash, now);
    const revokedSessions = await this.store.revokeAllSessions(account.id, now, {
      exceptSessionId: input.currentSessionId,
    });

    return { ok: true, revokedSessions };
  }
}

function normalizeUserAgent(value: string | null | undefined): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  return trimmed.slice(0, MAX_USER_AGENT_LENGTH);
}
