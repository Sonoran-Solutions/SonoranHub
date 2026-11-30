import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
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
export const DEFAULT_LOGIN_ACCOUNT_MAX_ATTEMPTS = 30;
export const DEFAULT_LOGIN_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
export const DEFAULT_RATE_LIMIT_MAX_KEYS = 10_000;

const RATE_LIMIT_PRUNE_THRESHOLD = 256;
const ACCOUNT_WIDE_LOGIN_RATE_KEY = 'account:login';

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

function parseIpv6Groups(address: string): number[] | null {
  const doubleColonIndex = address.indexOf('::');
  let headParts: string[];
  let tailParts: string[];

  if (doubleColonIndex !== -1) {
    if (address.indexOf('::', doubleColonIndex + 2) !== -1) {
      return null;
    }
    const headStr = address.slice(0, doubleColonIndex);
    const tailStr = address.slice(doubleColonIndex + 2);
    headParts = headStr ? headStr.split(':') : [];
    tailParts = tailStr ? tailStr.split(':') : [];
  } else {
    headParts = address.split(':');
    tailParts = [];
  }

  const expandParts = (parts: string[]): number[] | null => {
    const groups: number[] = [];
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i] ?? '';
      if (part.includes('.')) {
        if (i !== parts.length - 1) {
          return null;
        }
        const octets = part.split('.');
        if (octets.length !== 4) {
          return null;
        }
        const nums = octets.map((octet) => Number(octet));
        if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
          return null;
        }
        groups.push(((nums[0] ?? 0) << 8) | (nums[1] ?? 0));
        groups.push(((nums[2] ?? 0) << 8) | (nums[3] ?? 0));
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(part)) {
          return null;
        }
        groups.push(Number.parseInt(part, 16));
      }
    }
    return groups;
  };

  const headGroups = expandParts(headParts);
  const tailGroups = expandParts(tailParts);
  if (!headGroups || !tailGroups) {
    return null;
  }

  if (doubleColonIndex !== -1) {
    const missing = 8 - headGroups.length - tailGroups.length;
    if (missing < 1) {
      return null;
    }
    return [...headGroups, ...Array<number>(missing).fill(0), ...tailGroups];
  }

  return headGroups.length === 8 ? headGroups : null;
}

export function normalizeRateLimitKey(rawKey: string): string {
  let trimmed = rawKey.trim();
  if (!trimmed) {
    return 'unknown';
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    trimmed = trimmed.slice(1, -1);
  }
  const zoneIndex = trimmed.indexOf('%');
  const withoutZone = zoneIndex === -1 ? trimmed : trimmed.slice(0, zoneIndex);
  const ipVersion = isIP(withoutZone);
  if (ipVersion === 4) {
    return withoutZone;
  }
  if (ipVersion !== 6) {
    return trimmed;
  }

  const groups = parseIpv6Groups(withoutZone);
  if (!groups) {
    return withoutZone.toLowerCase();
  }

  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  ) {
    const high = groups[6] ?? 0;
    const low = groups[7] ?? 0;
    return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
  }

  const prefix = groups
    .slice(0, 4)
    .map((group) => group.toString(16).padStart(4, '0'))
    .join(':');
  return `${prefix}/64`;
}

export class LoginRateLimiter {
  private readonly failuresByKey = new Map<string, number[]>();
  private insertsSincePrune = 0;

  constructor(
    private readonly maxAttempts: number = DEFAULT_LOGIN_MAX_ATTEMPTS,
    private readonly windowMs: number = DEFAULT_LOGIN_WINDOW_MS,
    private readonly maxKeys: number = DEFAULT_RATE_LIMIT_MAX_KEYS,
    private readonly pruneThreshold: number = RATE_LIMIT_PRUNE_THRESHOLD,
  ) {}

  get size(): number {
    return this.failuresByKey.size;
  }

  isRateLimited(key: string, nowMs: number): boolean {
    const normalizedKey = normalizeRateLimitKey(key);
    const attempts = this.pruneKey(normalizedKey, nowMs);
    return attempts.length >= this.maxAttempts;
  }

  tryConsume(key: string, nowMs: number): boolean {
    const normalizedKey = normalizeRateLimitKey(key);
    const attempts = this.pruneKey(normalizedKey, nowMs);
    if (attempts.length >= this.maxAttempts) {
      return false;
    }
    this.storeAttempt(normalizedKey, attempts, nowMs);
    return true;
  }

  recordFailure(key: string, nowMs: number): void {
    const normalizedKey = normalizeRateLimitKey(key);
    const attempts = this.pruneKey(normalizedKey, nowMs);
    this.storeAttempt(normalizedKey, attempts, nowMs);
  }

  release(key: string, timestampMs: number): void {
    const normalizedKey = normalizeRateLimitKey(key);
    const existing = this.failuresByKey.get(normalizedKey);
    if (!existing) {
      return;
    }
    const index = existing.lastIndexOf(timestampMs);
    if (index === -1) {
      return;
    }
    existing.splice(index, 1);
    if (existing.length === 0) {
      this.failuresByKey.delete(normalizedKey);
    }
  }

  clear(key: string): void {
    this.failuresByKey.delete(normalizeRateLimitKey(key));
  }

  private storeAttempt(normalizedKey: string, attempts: number[], nowMs: number): void {
    const isNewKey = !this.failuresByKey.has(normalizedKey);
    if (isNewKey) {
      this.insertsSincePrune += 1;
      if (
        this.failuresByKey.size >= this.maxKeys ||
        (this.failuresByKey.size >= this.pruneThreshold &&
          this.insertsSincePrune >= this.pruneThreshold)
      ) {
        this.pruneAllExpired(nowMs);
        this.insertsSincePrune = 0;
      }
      while (this.failuresByKey.size >= this.maxKeys) {
        const oldestKey = this.failuresByKey.keys().next().value;
        if (oldestKey === undefined) {
          break;
        }
        this.failuresByKey.delete(oldestKey);
      }
    } else {
      this.failuresByKey.delete(normalizedKey);
    }
    attempts.push(nowMs);
    this.failuresByKey.set(normalizedKey, attempts);
  }

  private pruneAllExpired(nowMs: number): void {
    const cutoff = nowMs - this.windowMs;
    for (const [key, attempts] of this.failuresByKey.entries()) {
      const recent = attempts.filter((timestamp) => timestamp > cutoff);
      if (recent.length === 0) {
        this.failuresByKey.delete(key);
      } else if (recent.length !== attempts.length) {
        this.failuresByKey.set(key, recent);
      }
    }
  }

  private pruneKey(normalizedKey: string, nowMs: number): number[] {
    const existing = this.failuresByKey.get(normalizedKey);
    if (!existing) {
      return [];
    }
    const cutoff = nowMs - this.windowMs;
    const recent = existing.filter((timestamp) => timestamp > cutoff);
    if (recent.length === 0) {
      this.failuresByKey.delete(normalizedKey);
    } else if (recent.length !== existing.length) {
      this.failuresByKey.set(normalizedKey, recent);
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

export type VerifyCredentialsResult =
  | {
      readonly ok: true;
      readonly account: OwnerAccountRecord;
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
      readonly code: 'invalid_credentials' | 'account_not_found' | 'rate_limited';
    };

export interface AuthServiceOptions {
  readonly store?: AuthStore;
  readonly sessionTtlSeconds?: number;
  readonly cookieSecure?: boolean;
  readonly loginMaxAttempts?: number;
  readonly loginAccountMaxAttempts?: number;
  readonly loginWindowMs?: number;
  readonly now?: () => Date;
}

export class AuthService {
  readonly store: AuthStore;
  readonly sessionTtlSeconds: number;
  readonly cookieSecure: boolean;
  private readonly rateLimiter: LoginRateLimiter;
  private readonly accountRateLimiter: LoginRateLimiter;
  private readonly getNow: () => Date;

  constructor(options: AuthServiceOptions = {}) {
    this.store = options.store ?? new InMemoryAuthStore();
    this.sessionTtlSeconds = options.sessionTtlSeconds ?? DEFAULT_SESSION_TTL_SECONDS;
    this.cookieSecure = options.cookieSecure ?? false;
    const windowMs = options.loginWindowMs ?? DEFAULT_LOGIN_WINDOW_MS;
    this.rateLimiter = new LoginRateLimiter(
      options.loginMaxAttempts ?? DEFAULT_LOGIN_MAX_ATTEMPTS,
      windowMs,
    );
    this.accountRateLimiter = new LoginRateLimiter(
      options.loginAccountMaxAttempts ?? DEFAULT_LOGIN_ACCOUNT_MAX_ATTEMPTS,
      windowMs,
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
    readonly forceReset?: boolean;
  }): Promise<OwnerAccountRecord> {
    const username = input.username.trim();
    if (!username) {
      throw new Error('Owner username must not be empty');
    }
    if (!isValidPasswordHash(input.passwordHash)) {
      throw new Error('Owner password hash must be a valid scrypt$<N>$<r>$<p>$<salt>$<hash> value');
    }
    return this.store.ensureOwnerAccount({
      id: input.id ?? DEFAULT_OWNER_ACCOUNT_ID,
      username,
      passwordHash: input.passwordHash,
      forceReset: input.forceReset,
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
    const verified = await this.verifyCredentials(input);
    if (!verified.ok) {
      return verified;
    }
    const { session, token } = await this.createSessionForAccount(
      verified.account.id,
      input.userAgent ?? null,
    );
    return { ok: true, account: verified.account, session, token };
  }

  /**
   * Check owner credentials under this service's rate limits without creating a session.
   * The Claude connector's consent page uses a separate AuthService instance so failed
   * attempts on its public form cannot lock the owner out of the dashboard login.
   */
  async verifyCredentials(input: {
    readonly username: string;
    readonly password: string;
    readonly ip: string;
  }): Promise<VerifyCredentialsResult> {
    const now = this.getNow();
    const nowMs = now.getTime();
    const rateKey = normalizeRateLimitKey(input.ip || 'unknown');

    if (
      this.rateLimiter.isRateLimited(rateKey, nowMs) ||
      this.accountRateLimiter.isRateLimited(ACCOUNT_WIDE_LOGIN_RATE_KEY, nowMs)
    ) {
      return { ok: false, code: 'rate_limited' };
    }

    // Reserve synchronously before any async work so concurrent login bursts cannot race past limits.
    this.rateLimiter.recordFailure(rateKey, nowMs);
    this.accountRateLimiter.recordFailure(ACCOUNT_WIDE_LOGIN_RATE_KEY, nowMs);

    const configured = await this.store.hasOwnerAccount();
    if (!configured) {
      this.rateLimiter.release(rateKey, nowMs);
      this.accountRateLimiter.release(ACCOUNT_WIDE_LOGIN_RATE_KEY, nowMs);
      return { ok: false, code: 'auth_unconfigured' };
    }

    const account = await this.store.getOwnerByUsername(input.username);
    if (!account) {
      await verifyPassword(input.password, DUMMY_PASSWORD_HASH);
      return { ok: false, code: 'invalid_credentials' };
    }

    const valid = await verifyPassword(input.password, account.passwordHash);
    if (!valid) {
      return { ok: false, code: 'invalid_credentials' };
    }

    this.rateLimiter.clear(rateKey);
    this.accountRateLimiter.release(ACCOUNT_WIDE_LOGIN_RATE_KEY, nowMs);
    return { ok: true, account };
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
    const nowMs = this.getNow().getTime();
    const rateKey = `pwchange:${input.accountId}`;

    if (!this.rateLimiter.tryConsume(rateKey, nowMs)) {
      return { ok: false, code: 'rate_limited' };
    }

    const account = await this.store.getOwnerById(input.accountId);
    if (!account) {
      this.rateLimiter.release(rateKey, nowMs);
      return { ok: false, code: 'account_not_found' };
    }

    const valid = await verifyPassword(input.currentPassword, account.passwordHash);
    if (!valid) {
      return { ok: false, code: 'invalid_credentials' };
    }

    this.rateLimiter.clear(rateKey);
    const now = this.getNow();
    const newHash = await hashPassword(input.newPassword);
    const result = await this.store.updatePasswordAndRevokeOtherSessions(
      account.id,
      newHash,
      input.currentSessionId,
      now,
    );
    if (!result) {
      return { ok: false, code: 'account_not_found' };
    }

    return { ok: true, revokedSessions: result.revokedSessions };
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
