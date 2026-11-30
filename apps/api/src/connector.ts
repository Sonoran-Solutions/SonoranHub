import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { AuthService, firstHeaderValue, hashSessionToken } from './auth.js';
import {
  InMemoryConnectorStore,
  type ConnectorStore,
  type ConnectorTokenRecord,
} from './connectorStore.js';
import {
  handleMcpBody,
  isSupportedProtocolVersion,
  jsonRpcError,
  JSON_RPC_PARSE_ERROR,
} from './mcp.js';
import type { McpToolContext } from './mcpTools.js';

/**
 * Claude custom connector: OAuth 2.1 authorization server (PKCE, dynamic client registration,
 * public clients) plus the MCP endpoint at `/mcp`, all served from the Hub API.
 *
 * The connector is off unless `SONORAN_CONNECTOR_PUBLIC_URL` is set. Only `/mcp`, `/oauth/*`
 * and `/.well-known/oauth-*` need to be reachable from the internet; see docs/CLAUDE_CONNECTOR.md.
 */

export const DEFAULT_CONNECTOR_REDIRECT_URIS = [
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.com/api/mcp/auth_callback',
] as const;
export const DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 60 * 60; // 1 hour
export const DEFAULT_REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
export const AUTHORIZATION_CODE_TTL_MS = 2 * 60 * 1000;
export const MAX_PENDING_AUTHORIZATION_CODES = 100;
export const MAX_CONNECTOR_CLIENTS = 100;
const UNUSED_CLIENT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const TOKEN_TOUCH_INTERVAL_MS = 5 * 60 * 1000;
const TOKEN_BYTES = 32;
const CONNECTOR_SCOPE = 'hub';
const PARSE_FAILURE = Symbol('parse-failure');

export interface ConnectorOptions {
  /** Public HTTPS origin Claude reaches, e.g. https://hub.tailnet.ts.net:8443 (no trailing slash). */
  readonly publicUrl: string;
  readonly allowedRedirectUris?: readonly string[];
  readonly store?: ConnectorStore;
  readonly accessTokenTtlSeconds?: number;
  readonly refreshTokenTtlSeconds?: number;
  readonly now?: () => Date;
}

export interface ConnectorEnvironment {
  readonly SONORAN_CONNECTOR_PUBLIC_URL?: string;
  readonly SONORAN_CONNECTOR_REDIRECT_URIS?: string;
}

/** Read connector settings from the environment. Returns undefined when the connector is off. */
export function parseConnectorEnvironment(
  environment: ConnectorEnvironment,
): Pick<ConnectorOptions, 'publicUrl' | 'allowedRedirectUris'> | undefined {
  const rawUrl = environment.SONORAN_CONNECTOR_PUBLIC_URL?.trim();
  if (!rawUrl) return undefined;
  const publicUrl = normalizePublicUrl(rawUrl);
  const redirects = environment.SONORAN_CONNECTOR_REDIRECT_URIS?.split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  for (const redirect of redirects ?? []) {
    if (!isHttpsUrl(redirect)) {
      throw new Error(
        'SONORAN_CONNECTOR_REDIRECT_URIS must be a comma-separated list of https URLs',
      );
    }
  }
  return {
    publicUrl,
    allowedRedirectUris: redirects && redirects.length > 0 ? redirects : undefined,
  };
}

export function normalizePublicUrl(rawUrl: string): string {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('SONORAN_CONNECTOR_PUBLIC_URL must be an absolute https URL');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error(
      'SONORAN_CONNECTOR_PUBLIC_URL must be an https URL without credentials or query',
    );
  }
  if (url.pathname !== '/' && url.pathname !== '') {
    throw new Error('SONORAN_CONNECTOR_PUBLIC_URL must be an origin with no path');
  }
  return url.origin;
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

interface PendingAuthorizationCode {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly accountId: string;
  readonly expiresAtMs: number;
}

export interface IssuedTokens {
  readonly access_token: string;
  readonly token_type: 'Bearer';
  readonly expires_in: number;
  readonly refresh_token: string;
  readonly scope: string;
}

export interface ConnectorGrantSummary {
  readonly id: string;
  readonly clientName: string | null;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
  readonly expiresAt: string;
}

class OAuthError extends Error {
  constructor(
    readonly error: string,
    readonly description: string,
    readonly statusCode = 400,
  ) {
    super(description);
  }
}

export class ConnectorService {
  readonly publicUrl: string;
  readonly resourceUrl: string;
  readonly store: ConnectorStore;
  readonly allowedRedirectUris: ReadonlySet<string>;
  private readonly accessTtlSeconds: number;
  private readonly refreshTtlSeconds: number;
  private readonly getNow: () => Date;
  private readonly codes = new Map<string, PendingAuthorizationCode>();

  constructor(
    options: ConnectorOptions,
    /** Credential checker with its own rate limits, separate from the dashboard login. */
    readonly credentials: Pick<AuthService, 'verifyCredentials' | 'store'>,
  ) {
    this.publicUrl = normalizePublicUrl(options.publicUrl);
    this.resourceUrl = `${this.publicUrl}/mcp`;
    this.store = options.store ?? new InMemoryConnectorStore();
    this.allowedRedirectUris = new Set(
      options.allowedRedirectUris ?? DEFAULT_CONNECTOR_REDIRECT_URIS,
    );
    this.accessTtlSeconds = options.accessTokenTtlSeconds ?? DEFAULT_ACCESS_TOKEN_TTL_SECONDS;
    this.refreshTtlSeconds = options.refreshTokenTtlSeconds ?? DEFAULT_REFRESH_TOKEN_TTL_SECONDS;
    this.getNow = options.now ?? (() => new Date());
  }

  protectedResourceMetadata() {
    return {
      resource: this.resourceUrl,
      authorization_servers: [this.publicUrl],
      bearer_methods_supported: ['header'],
      scopes_supported: [CONNECTOR_SCOPE],
      resource_name: 'Sonoran Hub',
    };
  }

  authorizationServerMetadata() {
    return {
      issuer: this.publicUrl,
      authorization_endpoint: `${this.publicUrl}/oauth/authorize`,
      token_endpoint: `${this.publicUrl}/oauth/token`,
      registration_endpoint: `${this.publicUrl}/oauth/register`,
      revocation_endpoint: `${this.publicUrl}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      revocation_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [CONNECTOR_SCOPE],
      authorization_response_iss_parameter_supported: true,
    };
  }

  async registerClient(body: unknown) {
    if (!isRecord(body)) {
      throw new OAuthError('invalid_client_metadata', 'Registration body must be a JSON object');
    }
    const redirectUris = body.redirect_uris;
    if (
      !Array.isArray(redirectUris) ||
      redirectUris.length === 0 ||
      redirectUris.length > 5 ||
      !redirectUris.every((uri): uri is string => typeof uri === 'string')
    ) {
      throw new OAuthError('invalid_redirect_uri', 'redirect_uris must list 1 to 5 URLs');
    }
    const disallowed = redirectUris.find((uri) => !this.allowedRedirectUris.has(uri));
    if (disallowed !== undefined) {
      throw new OAuthError(
        'invalid_redirect_uri',
        'This Sonoran Hub only accepts redirect URIs on its connector allowlist',
      );
    }
    const grantTypes = body.grant_types;
    if (
      grantTypes !== undefined &&
      (!Array.isArray(grantTypes) ||
        !grantTypes.every((grant) => grant === 'authorization_code' || grant === 'refresh_token'))
    ) {
      throw new OAuthError('invalid_client_metadata', 'Unsupported grant_types');
    }
    const rawName = typeof body.client_name === 'string' ? body.client_name.trim() : '';
    const clientName = rawName ? sanitizeDisplayText(rawName).slice(0, 100) : null;

    const now = this.getNow();
    await this.store.deleteUnusedClients(new Date(now.getTime() - UNUSED_CLIENT_MAX_AGE_MS));
    if ((await this.store.countClients()) >= MAX_CONNECTOR_CLIENTS) {
      throw new OAuthError('temporarily_unavailable', 'Too many registered clients', 429);
    }

    const client = await this.store.createClient({
      clientId: `shc_${randomBytes(16).toString('base64url')}`,
      clientName,
      redirectUris: [...new Set(redirectUris)],
      createdAt: now.toISOString(),
    });
    return {
      client_id: client.clientId,
      client_id_issued_at: Math.floor(Date.parse(client.createdAt) / 1000),
      client_name: client.clientName ?? undefined,
      redirect_uris: client.redirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }

  /**
   * Validate an authorization request. Client and redirect errors are returned as `fatal` so they
   * are shown on the page instead of redirecting to an unverified URI.
   */
  async validateAuthorizationRequest(params: Record<string, unknown>): Promise<
    | { readonly ok: true; readonly request: AuthorizationRequest; readonly clientName: string }
    | { readonly ok: false; readonly fatal: string }
    | {
        readonly ok: false;
        readonly redirect: string;
      }
  > {
    const clientId = stringParam(params.client_id);
    const redirectUri = stringParam(params.redirect_uri);
    const client = clientId ? await this.store.getClient(clientId) : null;
    if (!client) {
      return { ok: false, fatal: 'This app is not registered with Sonoran Hub.' };
    }
    if (
      !redirectUri ||
      !client.redirectUris.includes(redirectUri) ||
      !this.allowedRedirectUris.has(redirectUri)
    ) {
      return { ok: false, fatal: 'The redirect address for this app is not allowed.' };
    }

    const state = stringParam(params.state);
    const fail = (error: string, description: string) => ({
      ok: false as const,
      redirect: this.redirectWith(redirectUri, { error, error_description: description, state }),
    });

    if (stringParam(params.response_type) !== 'code') {
      return fail('unsupported_response_type', 'Only response_type=code is supported');
    }
    const codeChallenge = stringParam(params.code_challenge);
    if (!codeChallenge || !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)) {
      return fail('invalid_request', 'A PKCE code_challenge is required');
    }
    if (stringParam(params.code_challenge_method) !== 'S256') {
      return fail('invalid_request', 'code_challenge_method must be S256');
    }
    const resource = stringParam(params.resource);
    if (resource !== undefined && !this.isOwnResource(resource)) {
      return fail('invalid_target', 'Unknown resource');
    }
    const scope = stringParam(params.scope);
    if (
      scope !== undefined &&
      scope.split(' ').some((value) => value && value !== CONNECTOR_SCOPE)
    ) {
      return fail('invalid_scope', `Only the ${CONNECTOR_SCOPE} scope is supported`);
    }

    return {
      ok: true,
      clientName: client.clientName ?? 'An MCP client',
      request: { clientId: client.clientId, redirectUri, codeChallenge, state, resource },
    };
  }

  /** Check the owner's credentials and, on success, return the redirect carrying a fresh code. */
  async approve(
    request: AuthorizationRequest,
    credentials: { readonly username: string; readonly password: string; readonly ip: string },
  ): Promise<{ ok: true; redirect: string } | { ok: false; message: string }> {
    const verified = await this.credentials.verifyCredentials(credentials);
    if (!verified.ok) {
      return {
        ok: false,
        message:
          verified.code === 'rate_limited'
            ? 'Too many failed attempts. Try again later.'
            : verified.code === 'auth_unconfigured'
              ? 'The Sonoran Hub owner account is not set up yet.'
              : 'Invalid username or password.',
      };
    }

    const nowMs = this.getNow().getTime();
    this.pruneCodes(nowMs);
    if (this.codes.size >= MAX_PENDING_AUTHORIZATION_CODES) {
      return { ok: false, message: 'Too many pending sign-ins. Try again in a few minutes.' };
    }
    const code = randomBytes(TOKEN_BYTES).toString('base64url');
    this.codes.set(hashSessionToken(code), {
      clientId: request.clientId,
      redirectUri: request.redirectUri,
      codeChallenge: request.codeChallenge,
      accountId: verified.account.id,
      expiresAtMs: nowMs + AUTHORIZATION_CODE_TTL_MS,
    });
    return {
      ok: true,
      redirect: this.redirectWith(request.redirectUri, { code, state: request.state }),
    };
  }

  async exchangeToken(params: Record<string, unknown>): Promise<IssuedTokens> {
    const grantType = stringParam(params.grant_type);
    if (grantType === 'authorization_code') return this.exchangeAuthorizationCode(params);
    if (grantType === 'refresh_token') return this.exchangeRefreshToken(params);
    throw new OAuthError('unsupported_grant_type', 'Unsupported grant_type');
  }

  private async exchangeAuthorizationCode(params: Record<string, unknown>): Promise<IssuedTokens> {
    const code = stringParam(params.code);
    const verifier = stringParam(params.code_verifier);
    const clientId = stringParam(params.client_id);
    const redirectUri = stringParam(params.redirect_uri);
    if (!code || !verifier || !clientId) {
      throw new OAuthError('invalid_request', 'code, code_verifier and client_id are required');
    }
    const resource = stringParam(params.resource);
    if (resource !== undefined && !this.isOwnResource(resource)) {
      throw new OAuthError('invalid_target', 'Unknown resource');
    }

    const codeHash = hashSessionToken(code);
    const pending = this.codes.get(codeHash);
    // Codes are single use: remove before any further check.
    this.codes.delete(codeHash);
    const nowMs = this.getNow().getTime();
    if (
      !pending ||
      pending.expiresAtMs <= nowMs ||
      pending.clientId !== clientId ||
      (redirectUri !== undefined && pending.redirectUri !== redirectUri) ||
      !verifyPkce(verifier, pending.codeChallenge)
    ) {
      throw new OAuthError('invalid_grant', 'Authorization code is invalid or expired');
    }

    const token = this.newTokenRecord(randomUUID(), clientId, pending.accountId);
    await this.store.createToken(token.record);
    return token.issued;
  }

  private async exchangeRefreshToken(params: Record<string, unknown>): Promise<IssuedTokens> {
    const refreshToken = stringParam(params.refresh_token);
    const clientId = stringParam(params.client_id);
    if (!refreshToken || !clientId) {
      throw new OAuthError('invalid_request', 'refresh_token and client_id are required');
    }
    const now = this.getNow();
    const existing = await this.store.getTokenByRefreshHash(hashSessionToken(refreshToken));
    if (!existing || existing.clientId !== clientId) {
      throw new OAuthError('invalid_grant', 'Refresh token is invalid');
    }
    if (existing.revokedAt !== null) {
      // A rotated refresh token came back: treat the whole grant as compromised.
      await this.store.revokeGrant(existing.grantId, now);
      throw new OAuthError('invalid_grant', 'Refresh token is invalid');
    }
    if (Date.parse(existing.refreshExpiresAt) <= now.getTime()) {
      throw new OAuthError('invalid_grant', 'Refresh token has expired');
    }
    if (!(await this.credentials.store.getOwnerById(existing.accountId))) {
      throw new OAuthError('invalid_grant', 'Refresh token is invalid');
    }

    const next = this.newTokenRecord(existing.grantId, clientId, existing.accountId);
    if (!(await this.store.rotateToken(existing.id, next.record, now))) {
      await this.store.revokeGrant(existing.grantId, now);
      throw new OAuthError('invalid_grant', 'Refresh token is invalid');
    }
    return next.issued;
  }

  /** RFC 7009 revocation. Unknown tokens are ignored, as the spec requires. */
  async revoke(params: Record<string, unknown>): Promise<void> {
    const token = stringParam(params.token);
    if (!token) throw new OAuthError('invalid_request', 'token is required');
    const hash = hashSessionToken(token);
    const record =
      (await this.store.getTokenByAccessHash(hash)) ??
      (await this.store.getTokenByRefreshHash(hash));
    if (record) await this.store.revokeGrant(record.grantId, this.getNow());
  }

  /** Resolve a bearer access token to its token record, or null when it is not usable. */
  async authenticateBearer(
    authorization: string | undefined,
  ): Promise<{ ok: true; token: ConnectorTokenRecord } | { ok: false; hadToken: boolean }> {
    const match = authorization?.match(/^Bearer ([A-Za-z0-9._~+/-]+=*)$/i);
    if (!match?.[1]) return { ok: false, hadToken: Boolean(authorization) };
    const token = await this.store.getTokenByAccessHash(hashSessionToken(match[1]));
    const now = this.getNow();
    if (
      !token ||
      token.revokedAt !== null ||
      Date.parse(token.accessExpiresAt) <= now.getTime() ||
      !(await this.credentials.store.getOwnerById(token.accountId))
    ) {
      return { ok: false, hadToken: true };
    }
    const lastUsed = token.lastUsedAt ? Date.parse(token.lastUsedAt) : 0;
    if (now.getTime() - lastUsed >= TOKEN_TOUCH_INTERVAL_MS) {
      await this.store.touchToken(token.id, now);
    }
    return { ok: true, token };
  }

  async listGrants(): Promise<ConnectorGrantSummary[]> {
    const tokens = await this.store.listActiveTokens(this.getNow());
    const names = new Map<string, string | null>();
    for (const token of tokens) {
      if (!names.has(token.clientId)) {
        names.set(token.clientId, (await this.store.getClient(token.clientId))?.clientName ?? null);
      }
    }
    return tokens.map((token) => ({
      id: token.grantId,
      clientName: names.get(token.clientId) ?? null,
      createdAt: token.createdAt,
      lastUsedAt: token.lastUsedAt,
      expiresAt: token.refreshExpiresAt,
    }));
  }

  async revokeAll(): Promise<number> {
    this.codes.clear();
    return this.store.revokeAllTokens(this.getNow());
  }

  wwwAuthenticate(error?: 'invalid_token'): string {
    const metadata = `${this.publicUrl}/.well-known/oauth-protected-resource/mcp`;
    return error
      ? `Bearer error="${error}", resource_metadata="${metadata}"`
      : `Bearer resource_metadata="${metadata}"`;
  }

  private isOwnResource(resource: string): boolean {
    const trimmed = resource.replace(/\/+$/, '');
    return trimmed === this.resourceUrl || trimmed === this.publicUrl;
  }

  private redirectWith(redirectUri: string, values: Record<string, string | undefined>): string {
    const url = new URL(redirectUri);
    for (const [key, value] of Object.entries(values)) {
      if (value !== undefined) url.searchParams.set(key, value);
    }
    url.searchParams.set('iss', this.publicUrl);
    return url.toString();
  }

  private newTokenRecord(grantId: string, clientId: string, accountId: string) {
    const now = this.getNow();
    const accessToken = randomBytes(TOKEN_BYTES).toString('base64url');
    const refreshToken = randomBytes(TOKEN_BYTES).toString('base64url');
    const record: ConnectorTokenRecord = {
      id: randomUUID(),
      grantId,
      clientId,
      accountId,
      accessTokenHash: hashSessionToken(accessToken),
      refreshTokenHash: hashSessionToken(refreshToken),
      accessExpiresAt: new Date(now.getTime() + this.accessTtlSeconds * 1000).toISOString(),
      refreshExpiresAt: new Date(now.getTime() + this.refreshTtlSeconds * 1000).toISOString(),
      createdAt: now.toISOString(),
      lastUsedAt: null,
      revokedAt: null,
    };
    const issued: IssuedTokens = {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: this.accessTtlSeconds,
      refresh_token: refreshToken,
      scope: CONNECTOR_SCOPE,
    };
    return { record, issued };
  }

  private pruneCodes(nowMs: number): void {
    for (const [hash, code] of this.codes) {
      if (code.expiresAtMs <= nowMs) this.codes.delete(hash);
    }
  }
}

export interface AuthorizationRequest {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly state?: string;
  readonly resource?: string;
}

export function verifyPkce(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const computed = Buffer.from(createHash('sha256').update(verifier).digest('base64url'));
  const expected = Buffer.from(challenge);
  return computed.length === expected.length && timingSafeEqual(computed, expected);
}

function stringParam(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.length > 0 && value.length <= 2048 ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeDisplayText(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderPage(options: { readonly title: string; readonly body: string }): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(options.title)}</title>
<style>
body{font-family:system-ui,sans-serif;background:#111827;color:#f9fafb;display:flex;justify-content:center;padding:48px 16px;margin:0}
main{max-width:380px;width:100%;background:#1f2937;border-radius:12px;padding:28px}
h1{font-size:1.25rem;margin:0 0 12px}p{color:#d1d5db;line-height:1.5}
label{display:block;margin:14px 0 4px;font-size:.9rem}
input{width:100%;box-sizing:border-box;padding:10px;border-radius:8px;border:1px solid #4b5563;background:#111827;color:#f9fafb}
button{margin-top:20px;width:100%;padding:11px;border:0;border-radius:8px;background:#f59e0b;color:#111827;font-weight:600;cursor:pointer}
.error{color:#fca5a5}.muted{font-size:.85rem;color:#9ca3af}
</style>
</head>
<body><main>${options.body}</main></body>
</html>`;
}

function sendPage(
  reply: FastifyReply,
  statusCode: number,
  html: string,
  formActionOrigins: readonly string[] = [],
) {
  // form-action also governs the redirect that follows the POST in some browsers.
  const formAction = ["'self'", ...formActionOrigins].join(' ');
  return reply
    .code(statusCode)
    .header('content-type', 'text/html; charset=utf-8')
    .header('cache-control', 'no-store')
    .header(
      'content-security-policy',
      `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`,
    )
    .header('x-frame-options', 'DENY')
    .header('referrer-policy', 'no-referrer')
    .send(html);
}

function renderConsent(request: AuthorizationRequest, clientName: string, error?: string): string {
  const hidden = (name: string, value: string | undefined) =>
    value === undefined ? '' : `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`;
  const redirectHost = new URL(request.redirectUri).host;
  return renderPage({
    title: 'Connect to Sonoran Hub',
    body: `<h1>Connect ${escapeHtml(clientName)} to Sonoran Hub</h1>
<p>It will be able to read, create and change your projects and tickets. It cannot delete anything or control your machines.</p>
<p class="muted">After you sign in you'll be sent back to ${escapeHtml(redirectHost)}.</p>
${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ''}
<form method="post" action="/oauth/authorize">
${hidden('response_type', 'code')}
${hidden('client_id', request.clientId)}
${hidden('redirect_uri', request.redirectUri)}
${hidden('code_challenge', request.codeChallenge)}
${hidden('code_challenge_method', 'S256')}
${hidden('state', request.state)}
${hidden('resource', request.resource)}
<label for="username">Hub username</label>
<input id="username" name="username" autocomplete="username" required>
<label for="password">Hub password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required>
<button type="submit">Allow access</button>
</form>`,
  });
}

function renderError(message: string): string {
  return renderPage({
    title: 'Sonoran Hub',
    body: `<h1>Can't connect</h1><p>${escapeHtml(message)}</p>`,
  });
}

function sendOAuthError(reply: FastifyReply, error: unknown) {
  if (error instanceof OAuthError) {
    return reply
      .code(error.statusCode)
      .header('cache-control', 'no-store')
      .send({ error: error.error, error_description: error.description });
  }
  throw error;
}

function requestParams(request: FastifyRequest): Record<string, unknown> {
  const body = request.body;
  return isRecord(body) ? body : {};
}

export interface ConnectorRouteOptions {
  readonly service: ConnectorService;
  readonly toolContext: McpToolContext;
}

/**
 * Register the connector's public routes. Runs in its own Fastify context so its JSON and
 * form parsers do not affect the rest of the API.
 */
export function registerConnectorRoutes(app: FastifyInstance, options: ConnectorRouteOptions) {
  const { service, toolContext } = options;
  const publicOrigin = service.publicUrl;

  app.register(async (routes) => {
    routes.removeContentTypeParser('application/json');
    routes.addContentTypeParser(
      'application/json',
      { parseAs: 'string', bodyLimit: 1024 * 1024 },
      (_request, body, done) => {
        try {
          done(null, JSON.parse(body as string));
        } catch {
          done(null, PARSE_FAILURE);
        }
      },
    );
    routes.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string', bodyLimit: 64 * 1024 },
      (_request, body, done) => {
        done(null, Object.fromEntries(new URLSearchParams(body as string)));
      },
    );

    const protectedResource = async () => service.protectedResourceMetadata();
    routes.get('/.well-known/oauth-protected-resource', protectedResource);
    routes.get('/.well-known/oauth-protected-resource/mcp', protectedResource);
    routes.get('/.well-known/oauth-authorization-server', async () =>
      service.authorizationServerMetadata(),
    );

    routes.post('/oauth/register', async (request, reply) => {
      if (request.body === PARSE_FAILURE) {
        return reply
          .code(400)
          .send({ error: 'invalid_client_metadata', error_description: 'Invalid JSON' });
      }
      try {
        return reply
          .code(201)
          .header('cache-control', 'no-store')
          .send(await service.registerClient(request.body));
      } catch (error) {
        return sendOAuthError(reply, error);
      }
    });

    routes.get('/oauth/authorize', async (request, reply) => {
      const query = isRecord(request.query) ? request.query : {};
      const validated = await service.validateAuthorizationRequest(query);
      if (!validated.ok) {
        if ('fatal' in validated) return sendPage(reply, 400, renderError(validated.fatal));
        return reply.redirect(validated.redirect, 302);
      }
      return sendPage(reply, 200, renderConsent(validated.request, validated.clientName), [
        new URL(validated.request.redirectUri).origin,
      ]);
    });

    routes.post('/oauth/authorize', async (request, reply) => {
      const origin = firstHeaderValue(request.headers.origin);
      if (origin !== undefined && origin !== 'null' && origin !== publicOrigin) {
        return sendPage(
          reply,
          403,
          renderError('This sign-in form was submitted from another site.'),
        );
      }
      const params = requestParams(request);
      const validated = await service.validateAuthorizationRequest(params);
      if (!validated.ok) {
        if ('fatal' in validated) return sendPage(reply, 400, renderError(validated.fatal));
        return reply.redirect(validated.redirect, 302);
      }
      const formOrigins = [new URL(validated.request.redirectUri).origin];
      const username = typeof params.username === 'string' ? params.username.slice(0, 200) : '';
      const password = typeof params.password === 'string' ? params.password.slice(0, 1024) : '';
      if (!username || !password) {
        return sendPage(
          reply,
          400,
          renderConsent(
            validated.request,
            validated.clientName,
            'Enter your username and password.',
          ),
          formOrigins,
        );
      }
      const approved = await service.approve(validated.request, {
        username,
        password,
        ip: request.ip,
      });
      if (!approved.ok) {
        return sendPage(
          reply,
          401,
          renderConsent(validated.request, validated.clientName, approved.message),
          formOrigins,
        );
      }
      return reply.header('cache-control', 'no-store').redirect(approved.redirect, 302);
    });

    routes.post('/oauth/token', async (request, reply) => {
      reply.header('cache-control', 'no-store').header('pragma', 'no-cache');
      try {
        return await service.exchangeToken(requestParams(request));
      } catch (error) {
        return sendOAuthError(reply, error);
      }
    });

    routes.post('/oauth/revoke', async (request, reply) => {
      try {
        await service.revoke(requestParams(request));
        return reply.code(200).header('cache-control', 'no-store').send({});
      } catch (error) {
        return sendOAuthError(reply, error);
      }
    });

    routes.post('/mcp', async (request, reply) => {
      reply.header('cache-control', 'no-store');
      const origin = firstHeaderValue(request.headers.origin);
      if (origin !== undefined && origin !== publicOrigin) {
        return reply.code(403).send(jsonRpcError(null, -32000, 'Origin not allowed'));
      }

      const auth = await service.authenticateBearer(
        firstHeaderValue(request.headers.authorization),
      );
      if (!auth.ok) {
        return reply
          .code(401)
          .header(
            'www-authenticate',
            service.wwwAuthenticate(auth.hadToken ? 'invalid_token' : undefined),
          )
          .send(jsonRpcError(null, -32001, 'Authentication required'));
      }

      const protocolVersion = firstHeaderValue(request.headers['mcp-protocol-version']);
      if (protocolVersion !== undefined && !isSupportedProtocolVersion(protocolVersion)) {
        return reply.code(400).send(jsonRpcError(null, -32000, 'Unsupported MCP-Protocol-Version'));
      }

      if (request.body === PARSE_FAILURE || request.body === undefined) {
        return reply.code(400).send(jsonRpcError(null, JSON_RPC_PARSE_ERROR, 'Parse error'));
      }

      const response = await handleMcpBody(request.body, toolContext);
      if (response === null) return reply.code(202).send();
      return reply.header('content-type', 'application/json').send(response);
    });

    const methodNotAllowed = async (_request: FastifyRequest, reply: FastifyReply) =>
      reply
        .code(405)
        .header('allow', 'POST')
        .send(jsonRpcError(null, -32000, 'Method not allowed'));
    routes.get('/mcp', methodNotAllowed);
    routes.delete('/mcp', methodNotAllowed);
  });
}

/** Build the separate, stricter credential checker the consent page uses. */
export function createConnectorCredentialChecker(authService: AuthService): AuthService {
  return new AuthService({
    store: authService.store,
    loginMaxAttempts: 5,
    loginAccountMaxAttempts: 10,
  });
}
