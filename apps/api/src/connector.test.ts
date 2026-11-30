import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { loadConfig } from '@sonoran-hub/config';
import { FakeGitHubProjectSource, GitHubAdapter } from '@sonoran-hub/github';

import { buildApp } from './app.js';
import {
  AUTHORIZATION_CODE_TTL_MS,
  ConnectorService,
  createConnectorCredentialChecker,
  normalizePublicUrl,
  parseConnectorEnvironment,
} from './connector.js';
import { InMemoryProjectStore } from './projectStore.js';
import { ProjectService } from './projects.js';
import { createAuthenticatedTestContext, type AuthenticatedTestContext } from './testAuth.js';

const PUBLIC_URL = 'https://hub.example.ts.net:8443';
const REDIRECT_URI = 'https://claude.ai/api/mcp/auth_callback';

function pkcePair() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

function form(values: Record<string, string>) {
  return {
    payload: new URLSearchParams(values).toString(),
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  };
}

describe('Claude connector', () => {
  let app: FastifyInstance;
  let auth: AuthenticatedTestContext;
  let connector: ConnectorService;
  let service: ProjectService;
  let nowMs: number;

  beforeEach(async () => {
    nowMs = Date.parse('2026-11-30T12:00:00Z');
    auth = await createAuthenticatedTestContext();
    connector = new ConnectorService(
      { publicUrl: PUBLIC_URL, now: () => new Date(nowMs) },
      createConnectorCredentialChecker(auth.authService),
    );
    service = new ProjectService({
      store: new InMemoryProjectStore(),
      projectConfig: { version: 1, projects: [] },
      adapter: new GitHubAdapter(new FakeGitHubProjectSource()),
      refreshIntervalMs: 0,
    });
    await service.start();
    const config = loadConfig({ LOG_LEVEL: 'error' }, { defaultServiceName: 'sonoran-hub-api' });
    app = buildApp(config, { projectService: service, authService: auth.authService, connector });
  });

  afterEach(async () => {
    service.stop();
    await app.close();
  });

  async function registerClient(redirectUris = [REDIRECT_URI]) {
    return app.inject({
      method: 'POST',
      url: '/oauth/register',
      payload: { client_name: 'Claude', redirect_uris: redirectUris },
    });
  }

  async function authorize(clientId: string, challenge: string, password = auth.password) {
    return app.inject({
      method: 'POST',
      url: '/oauth/authorize',
      ...form({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: 'state-123',
        resource: `${PUBLIC_URL}/mcp`,
        username: auth.username,
        password,
      }),
    });
  }

  async function connect() {
    const registered = await registerClient();
    expect(registered.statusCode, registered.body).toBe(201);
    const clientId = registered.json().client_id as string;
    const { verifier, challenge } = pkcePair();
    const approved = await authorize(clientId, challenge);
    expect(approved.statusCode, approved.body).toBe(302);
    const location = new URL(approved.headers.location as string);
    const code = location.searchParams.get('code')!;
    const token = await app.inject({
      method: 'POST',
      url: '/oauth/token',
      ...form({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
      }),
    });
    expect(token.statusCode, token.body).toBe(200);
    return {
      clientId,
      accessToken: token.json().access_token as string,
      refreshToken: token.json().refresh_token as string,
    };
  }

  let rpcId = 0;
  async function rpc(accessToken: string, method: string, params: unknown = {}) {
    rpcId += 1;
    return app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
      payload: { jsonrpc: '2.0', id: rpcId, method, params },
    });
  }

  async function callTool(accessToken: string, name: string, args: unknown = {}) {
    const response = await rpc(accessToken, 'tools/call', { name, arguments: args });
    expect(response.statusCode, response.body).toBe(200);
    return response.json().result as {
      isError?: boolean;
      content: { text: string }[];
      structuredContent?: Record<string, unknown>;
    };
  }

  function structured<T>(result: { structuredContent?: Record<string, unknown> }): T {
    return result.structuredContent as T;
  }

  it('publishes OAuth discovery metadata', async () => {
    const resource = await app.inject({ url: '/.well-known/oauth-protected-resource/mcp' });
    expect(resource.json()).toMatchObject({
      resource: `${PUBLIC_URL}/mcp`,
      authorization_servers: [PUBLIC_URL],
    });
    const server = await app.inject({ url: '/.well-known/oauth-authorization-server' });
    expect(server.json()).toMatchObject({
      issuer: PUBLIC_URL,
      token_endpoint: `${PUBLIC_URL}/oauth/token`,
      registration_endpoint: `${PUBLIC_URL}/oauth/register`,
      code_challenge_methods_supported: ['S256'],
    });
  });

  it('rejects unauthenticated MCP requests with a discovery hint', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/mcp',
      payload: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    });
    expect(response.statusCode).toBe(401);
    expect(response.headers['www-authenticate']).toBe(
      `Bearer resource_metadata="${PUBLIC_URL}/.well-known/oauth-protected-resource/mcp"`,
    );

    const badToken = await rpc('not-a-real-token', 'ping');
    expect(badToken.statusCode).toBe(401);
    expect(badToken.headers['www-authenticate']).toContain('error="invalid_token"');
  });

  it('only registers redirect URIs on the allowlist', async () => {
    const response = await registerClient(['https://evil.example/callback']);
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toBe('invalid_redirect_uri');
  });

  it('shows the consent page and refuses unknown clients without redirecting', async () => {
    const { challenge } = pkcePair();
    const unknown = await app.inject({
      url: `/oauth/authorize?response_type=code&client_id=nope&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&code_challenge=${challenge}&code_challenge_method=S256`,
    });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.headers.location).toBeUndefined();

    const clientId = (await registerClient()).json().client_id as string;
    const page = await app.inject({
      url: `/oauth/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&code_challenge=${challenge}&code_challenge_method=S256&state=xyz`,
    });
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(page.body).toContain('Connect Claude to Sonoran Hub');
    expect(page.body).toContain('value="xyz"');
  });

  it('rejects a wrong password and does not lock out the dashboard login', async () => {
    const clientId = (await registerClient()).json().client_id as string;
    const { challenge } = pkcePair();
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const response = await authorize(clientId, challenge, 'wrong-password-123');
      expect(response.statusCode).toBe(401);
    }
    const limited = await authorize(clientId, challenge, auth.password);
    expect(limited.statusCode).toBe(401);
    expect(limited.body).toContain('Too many failed attempts');

    const dashboard = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: auth.username, password: auth.password },
    });
    expect(dashboard.statusCode).toBe(200);
  });

  it('rejects a consent form posted from another origin', async () => {
    const clientId = (await registerClient()).json().client_id as string;
    const { challenge } = pkcePair();
    const response = await app.inject({
      method: 'POST',
      url: '/oauth/authorize',
      headers: {
        origin: 'https://evil.example',
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        username: auth.username,
        password: auth.password,
      }).toString(),
    });
    expect(response.statusCode).toBe(403);
  });

  it('issues tokens only for a matching PKCE verifier, once', async () => {
    const clientId = (await registerClient()).json().client_id as string;
    const { verifier, challenge } = pkcePair();
    const approved = await authorize(clientId, challenge);
    const location = new URL(approved.headers.location as string);
    expect(location.origin + location.pathname).toBe(REDIRECT_URI);
    expect(location.searchParams.get('state')).toBe('state-123');
    expect(location.searchParams.get('iss')).toBe(PUBLIC_URL);
    const code = location.searchParams.get('code')!;

    const exchange = (codeVerifier: string) =>
      app.inject({
        method: 'POST',
        url: '/oauth/token',
        ...form({
          grant_type: 'authorization_code',
          code,
          code_verifier: codeVerifier,
          client_id: clientId,
          redirect_uri: REDIRECT_URI,
        }),
      });

    const wrongVerifier = await exchange(pkcePair().verifier);
    expect(wrongVerifier.statusCode).toBe(400);
    expect(wrongVerifier.json().error).toBe('invalid_grant');
    // The failed attempt consumed the code.
    expect((await exchange(verifier)).statusCode).toBe(400);
  });

  it('expires authorization codes', async () => {
    const clientId = (await registerClient()).json().client_id as string;
    const { verifier, challenge } = pkcePair();
    const approved = await authorize(clientId, challenge);
    const code = new URL(approved.headers.location as string).searchParams.get('code')!;
    nowMs += AUTHORIZATION_CODE_TTL_MS + 1;
    const response = await app.inject({
      method: 'POST',
      url: '/oauth/token',
      ...form({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        client_id: clientId,
      }),
    });
    expect(response.json().error).toBe('invalid_grant');
  });

  it('speaks MCP and manages projects and tickets through tools', async () => {
    const { accessToken } = await connect();

    const init = await rpc(accessToken, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    });
    expect(init.json().result).toMatchObject({
      protocolVersion: '2025-06-18',
      serverInfo: { name: 'sonoran-hub' },
      capabilities: { tools: {} },
    });

    const notification = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${accessToken}` },
      payload: { jsonrpc: '2.0', method: 'notifications/initialized' },
    });
    expect(notification.statusCode).toBe(202);

    const tools = (await rpc(accessToken, 'tools/list')).json().result.tools as {
      name: string;
      annotations: { readOnlyHint: boolean; destructiveHint: boolean };
      inputSchema: { type: string };
    }[];
    const names = tools.map((tool) => tool.name);
    expect(names).toContain('create_ticket');
    expect(names.some((name) => name.startsWith('delete'))).toBe(false);
    for (const tool of tools) {
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.annotations.destructiveHint).toBe(false);
    }

    const created = await callTool(accessToken, 'create_project', {
      id: 'connector-demo',
      name: 'Connector demo',
      keyPrefix: 'CON',
    });
    expect(created.isError, created.content[0]?.text).toBeUndefined();

    const ticket = structured<{ ticket: { id: string; ticketKey: string } }>(
      await callTool(accessToken, 'create_ticket', {
        projectId: 'connector-demo',
        title: 'Wire up the connector',
        priority: 'high',
      }),
    ).ticket;
    expect(ticket.ticketKey).toBe('CON-1');

    const second = structured<{ ticket: { id: string } }>(
      await callTool(accessToken, 'create_ticket', {
        projectId: 'connector-demo',
        title: 'Write the docs',
      }),
    ).ticket;

    const updated = structured<{ ticket: { status: string } }>(
      await callTool(accessToken, 'update_ticket', {
        ticket: 'con-1',
        changes: { status: 'in_progress' },
      }),
    ).ticket;
    expect(updated.status).toBe('in_progress');

    const comment = structured<{ comment: { authorLabel: string } }>(
      await callTool(accessToken, 'add_ticket_comment', { ticket: 'CON-1', body: 'Started' }),
    ).comment;
    expect(comment.authorLabel).toBe('Claude');

    await callTool(accessToken, 'link_tickets', {
      ticket: 'CON-1',
      target: second.id,
      kind: 'blocks',
    });

    const detail = structured<{
      ticket: { comments: unknown[]; links: { targetTicketId: string }[] };
    }>(await callTool(accessToken, 'get_ticket', { ticket: ticket.id })).ticket;
    expect(detail.comments).toHaveLength(1);
    expect(detail.links[0]?.targetTicketId).toBe(second.id);

    const listed = structured<{ tickets: { ticketKey: string }[] }>(
      await callTool(accessToken, 'list_tickets', {
        projectId: 'connector-demo',
        status: 'in_progress',
      }),
    ).tickets;
    expect(listed.map((item) => item.ticketKey)).toEqual(['CON-1']);

    const projects = structured<{ projects: { id: string }[] }>(
      await callTool(accessToken, 'list_projects'),
    ).projects;
    expect(projects.map((project) => project.id)).toContain('connector-demo');

    const renamed = structured<{ project: { name: string } }>(
      await callTool(accessToken, 'update_project', {
        projectId: 'connector-demo',
        changes: { name: 'Renamed demo' },
      }),
    ).project;
    expect(renamed.name).toBe('Renamed demo');

    expect(structured(await callTool(accessToken, 'get_capacity'))).toHaveProperty('providers');
    expect(structured(await callTool(accessToken, 'list_machines'))).toHaveProperty('machines');
    expect(structured(await callTool(accessToken, 'list_runs', { limit: 5 }))).toHaveProperty(
      'runs',
    );
  });

  it('reports tool problems as tool errors and unknown tools as protocol errors', async () => {
    const { accessToken } = await connect();
    const invalid = await callTool(accessToken, 'create_ticket', { projectId: 'x' });
    expect(invalid.isError).toBe(true);

    const missing = await callTool(accessToken, 'get_ticket', { ticket: 'NOPE-9' });
    expect(missing.isError).toBe(true);
    expect(missing.content[0]?.text).toContain('ticket_not_found');

    const unknown = await rpc(accessToken, 'tools/call', { name: 'delete_project', arguments: {} });
    expect(unknown.json().error.code).toBe(-32602);

    const method = await rpc(accessToken, 'resources/list');
    expect(method.json().error.code).toBe(-32601);

    const parse = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
      payload: '{not json',
    });
    expect(parse.statusCode).toBe(400);
    expect(parse.json().error.code).toBe(-32700);
  });

  it('rejects browser origins other than its own and GET streams', async () => {
    const { accessToken } = await connect();
    const foreign = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${accessToken}`, origin: 'https://evil.example' },
      payload: { jsonrpc: '2.0', id: 1, method: 'ping' },
    });
    expect(foreign.statusCode).toBe(403);
    expect((await app.inject({ url: '/mcp' })).statusCode).toBe(405);
  });

  it('rotates refresh tokens and revokes the grant when an old one is replayed', async () => {
    const { clientId, accessToken, refreshToken } = await connect();
    const refresh = (token: string) =>
      app.inject({
        method: 'POST',
        url: '/oauth/token',
        ...form({ grant_type: 'refresh_token', refresh_token: token, client_id: clientId }),
      });

    const rotated = await refresh(refreshToken);
    expect(rotated.statusCode, rotated.body).toBe(200);
    const next = rotated.json() as { access_token: string; refresh_token: string };
    expect((await rpc(next.access_token, 'ping')).statusCode).toBe(200);
    // The access token issued before the rotation stops working once its pair is rotated.
    expect((await rpc(accessToken, 'ping')).statusCode).toBe(401);

    const replay = await refresh(refreshToken);
    expect(replay.json().error).toBe('invalid_grant');
    expect((await rpc(next.access_token, 'ping')).statusCode).toBe(401);
  });

  it('expires access tokens', async () => {
    const { accessToken } = await connect();
    nowMs += 60 * 60 * 1000 + 1;
    expect((await rpc(accessToken, 'ping')).statusCode).toBe(401);
  });

  it('lets the owner list and revoke connector access', async () => {
    const { accessToken } = await connect();
    const grants = await app.inject({
      url: '/api/connector/grants',
      headers: { cookie: auth.cookie },
    });
    expect(grants.json()).toMatchObject({ enabled: true, grants: [{ clientName: 'Claude' }] });

    const anonymous = await app.inject({ url: '/api/connector/grants' });
    expect(anonymous.statusCode).toBe(401);

    const revoked = await app.inject({
      method: 'POST',
      url: '/api/connector/revoke-all',
      headers: { cookie: auth.cookie },
    });
    expect(revoked.json()).toEqual({ ok: true, revokedTokens: 1 });
    expect((await rpc(accessToken, 'ping')).statusCode).toBe(401);
  });

  it('cuts off connector access when the owner changes their password', async () => {
    const { accessToken } = await connect();
    const changed = await app.inject({
      method: 'POST',
      url: '/api/auth/change-password',
      headers: { cookie: auth.cookie },
      payload: { currentPassword: auth.password, newPassword: 'a-brand-new-password-456' },
    });
    expect(changed.statusCode, changed.body).toBe(200);
    expect((await rpc(accessToken, 'ping')).statusCode).toBe(401);
  });

  it('revokes a grant through the revocation endpoint', async () => {
    const { accessToken, refreshToken } = await connect();
    const response = await app.inject({
      method: 'POST',
      url: '/oauth/revoke',
      ...form({ token: refreshToken }),
    });
    expect(response.statusCode).toBe(200);
    expect((await rpc(accessToken, 'ping')).statusCode).toBe(401);
  });
});

describe('Claude connector configuration', () => {
  it('is off unless a public URL is configured', async () => {
    expect(parseConnectorEnvironment({})).toBeUndefined();
    const auth = await createAuthenticatedTestContext();
    const config = loadConfig({ LOG_LEVEL: 'error' }, { defaultServiceName: 'sonoran-hub-api' });
    const app = buildApp(config, { authService: auth.authService });
    const responses: LightMyRequestResponse[] = [
      await app.inject({ method: 'POST', url: '/mcp', payload: {} }),
      await app.inject({ url: '/.well-known/oauth-authorization-server' }),
    ];
    for (const response of responses) expect(response.statusCode).toBe(404);
    await app.close();
  });

  it('accepts only an https origin as the public URL', () => {
    expect(normalizePublicUrl('https://hub.example.ts.net:8443/')).toBe(
      'https://hub.example.ts.net:8443',
    );
    expect(() => normalizePublicUrl('http://hub.example')).toThrow();
    expect(() => normalizePublicUrl('https://hub.example/mcp')).toThrow();
    expect(
      parseConnectorEnvironment({
        SONORAN_CONNECTOR_PUBLIC_URL: 'https://hub.example.ts.net:8443',
        SONORAN_CONNECTOR_REDIRECT_URIS: 'https://claude.ai/api/mcp/auth_callback',
      }),
    ).toEqual({
      publicUrl: 'https://hub.example.ts.net:8443',
      allowedRedirectUris: ['https://claude.ai/api/mcp/auth_callback'],
    });
  });
});
