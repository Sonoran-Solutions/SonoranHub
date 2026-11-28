import { randomUUID } from 'node:crypto';
import type { FastifyInstance, InjectOptions } from 'fastify';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import {
  projectDetailResponseSchema,
  projectsResponseSchema,
  ticketCommentSchema,
  ticketDetailResponseSchema,
  ticketLinkSummarySchema,
  ticketsResponseSchema,
  type CreateProjectInput,
  type CreateTicketInput,
  type ProjectsConfigFile,
  type UpdateTicketInput,
} from '@sonoran-hub/contracts';
import { loadConfig } from '@sonoran-hub/config';
import { FakeGitHubProjectSource, GitHubAdapter } from '@sonoran-hub/github';

import { buildApp } from './app.js';
import type { ProjectStore } from './projectStore.js';
import { ProjectService } from './projects.js';
import { createAuthenticatedTestContext } from './testAuth.js';
import type { TicketStore } from './ticketStore.js';

export function ticketApiTestSuite(
  createStores: () => { store: ProjectStore; ticketStore?: TicketStore },
  cleanup?: (projectIds: string[]) => Promise<void>,
): void {
  const suffix = randomUUID().slice(0, 8);
  const projectIds: string[] = [];
  const fixtureId = (name: string) => {
    const id = `${name}-${suffix}`;
    projectIds.push(id);
    return id;
  };
  const seededId = fixtureId('seeded');
  const deletedSeedId = fixtureId('removed');
  const seed: ProjectsConfigFile = {
    version: 1,
    projects: [
      {
        id: seededId,
        name: 'Seeded project',
        attentionLabels: ['bug'],
        repositories: [{ owner: 'Sonoran-Solutions', name: 'SonoranHub', primary: true }],
      },
      { id: deletedSeedId, name: 'Removed seed', attentionLabels: [], repositories: [] },
    ],
  };

  let app: FastifyInstance | undefined;
  let service: ProjectService | undefined;
  let auth: Awaited<ReturnType<typeof createAuthenticatedTestContext>>;
  const source = new FakeGitHubProjectSource();
  source.setRepository({
    owner: 'Sonoran-Solutions',
    name: 'SonoranHub',
    defaultBranch: 'main',
    isPrivate: true,
    isArchived: false,
    description: null,
    primaryLanguage: null,
    updatedAt: '2026-11-28T00:00:00Z',
    pushedAt: null,
    url: 'https://github.com/Sonoran-Solutions/SonoranHub',
  });
  const adapter = new GitHubAdapter(source);

  async function start(projectConfig = seed) {
    service?.stop();
    await app?.close();
    service = new ProjectService({
      ...createStores(),
      projectConfig,
      adapter,
      refreshIntervalMs: 0,
    });
    await service.start();
    const config = loadConfig({ LOG_LEVEL: 'error' }, { defaultServiceName: 'sonoran-hub-api' });
    app = buildApp(config, { projectService: service, authService: auth.authService });
  }

  async function request(options: InjectOptions, status: number, authenticated = true) {
    const response = await app!.inject({
      ...options,
      headers: authenticated ? { cookie: auth.cookie, ...options.headers } : options.headers,
    });
    expect(response.statusCode, response.body).toBe(status);
    return response;
  }

  async function createProject(id: string, fields: Partial<CreateProjectInput> = {}) {
    const { body } = await request(
      {
        method: 'POST',
        url: '/api/projects',
        payload: { id, name: 'Ticket workspace', ...fields },
      },
      201,
    );
    return projectDetailResponseSchema.parse(JSON.parse(body)).project;
  }

  async function createTicket(
    projectId: string,
    ticket: { title: string } & Partial<CreateTicketInput>,
  ) {
    const response = await request(
      {
        method: 'POST',
        url: `/api/projects/${projectId}/tickets`,
        payload: ticket,
      },
      201,
    );
    return ticketDetailResponseSchema.parse(response.json()).ticket;
  }

  async function updateTicket(id: string, fields: UpdateTicketInput) {
    const response = await request(
      { method: 'PATCH', url: `/api/tickets/${id}`, payload: fields },
      200,
    );
    return ticketDetailResponseSchema.parse(response.json()).ticket;
  }

  async function detail(id: string) {
    const response = await request({ method: 'GET', url: `/api/tickets/${id}` }, 200);
    return ticketDetailResponseSchema.parse(response.json()).ticket;
  }

  beforeAll(async () => {
    auth = await createAuthenticatedTestContext();
    await start();
  });

  afterAll(async () => {
    service?.stop();
    await app?.close();
    await cleanup?.(projectIds);
  });

  it('edits, archives, and deletes projects and preserves database ownership across startup', async () => {
    const ideaId = fixtureId('new-idea');
    const ideaUrl = `/api/projects/${ideaId}`;
    const seededUrl = `/api/projects/${seededId}`;
    const seedDetail = projectDetailResponseSchema.parse(
      (await request({ method: 'GET', url: seededUrl }, 200)).json(),
    );
    expect(seedDetail.project.keyPrefix).toMatch(/^[A-Z][A-Z0-9]{1,5}$/);
    expect(seedDetail.project.primaryRepository?.snapshot?.name).toBe('SonoranHub');
    expect(
      await createProject(ideaId, {
        status: 'idea',
        sortOrder: -10,
        externalSource: 'linear',
        externalId: ideaId,
      }),
    ).toMatchObject({
      status: 'idea',
      configured: true,
      keyPrefix: null,
      repositories: [],
      primaryRepository: null,
      freshness: 'unavailable',
      sortOrder: -10,
      ticketCounts: { total: 0 },
      externalId: ideaId,
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
    });
    await request(
      { method: 'POST', url: '/api/projects', payload: { id: ideaId, name: 'Duplicate' } },
      409,
    );
    await request({ method: 'PATCH', url: ideaUrl, payload: { keyPrefix: 'lowercase' } }, 400);
    await request(
      { method: 'PATCH', url: ideaUrl, payload: { externalId: null, status: 'archived' } },
      200,
    );
    await request(
      {
        method: 'PATCH',
        url: seededUrl,
        payload: {
          name: 'Edited in Hub',
          repositories: [],
          attentionLabels: [],
          keyPrefix: 'EDIT',
        },
      },
      200,
    );
    await request({ method: 'DELETE', url: `/api/projects/${deletedSeedId}` }, 204);

    const collectRepository = vi.spyOn(adapter, 'collectRepository');
    await start({ version: 1, projects: [] });
    await start(seed);
    expect(collectRepository).not.toHaveBeenCalled();
    collectRepository.mockRestore();
    const project = projectDetailResponseSchema.parse(
      (await request({ method: 'GET', url: seededUrl }, 200)).json(),
    ).project;
    expect(project).toMatchObject({
      name: 'Edited in Hub',
      keyPrefix: 'EDIT',
      repositories: [],
      primaryRepository: null,
      attentionLabels: [],
      freshness: 'unavailable',
      lastFetchedAt: null,
      openPullRequests: [],
      latestCi: null,
    });
    await request({ method: 'GET', url: `/api/projects/${deletedSeedId}` }, 404);
    const active = await request({ method: 'GET', url: '/api/projects' }, 200);
    expect(projectsResponseSchema.parse(active.json()).projects.map(({ id }) => id)).not.toContain(
      ideaId,
    );
    const all = await request({ method: 'GET', url: '/api/projects?includeArchived=true' }, 200);
    const projects = projectsResponseSchema.parse(all.json()).projects;
    const archived = projects.find(({ id }) => id === ideaId);
    expect(projects.indexOf(archived!)).toBeLessThan(
      projects.findIndex(({ id }) => id === seededId),
    );
    expect(archived).toMatchObject({ status: 'archived', configured: true });
    expect(archived?.externalId).toBeUndefined();
    await request({ method: 'GET', url: '/api/projects?includeArchived=1' }, 400);
    await request({ method: 'DELETE', url: ideaUrl }, 204);
    await request({ method: 'GET', url: ideaUrl }, 404);
  });

  it('allocates monotonic keys under concurrent writes and tracks completion and counts', async () => {
    const projectId = fixtureId('key-project');
    await createProject(projectId);
    const tickets = await Promise.all(
      Array.from({ length: 8 }, (_, index) => createTicket(projectId, { title: `Task ${index}` })),
    );
    const prefix = `KP${suffix[0]!.toUpperCase()}`;
    expect(tickets.map(({ ticketKey }) => ticketKey).sort()).toEqual(
      Array.from({ length: 8 }, (_, index) => `${prefix}-${index + 1}`),
    );
    const last = tickets.find(({ ticketKey }) => ticketKey === `${prefix}-8`)!;
    await request({ method: 'DELETE', url: `/api/tickets/${last.id}` }, 204);
    await request({ method: 'GET', url: `/api/tickets/${last.id}` }, 404);
    const next = await createTicket(projectId, { title: 'Next', status: 'done' });
    expect(next).toMatchObject({ ticketKey: `${prefix}-9`, completedAt: expect.any(String) });
    const otherId = fixtureId('prefix-collision');
    await createProject(otherId, { keyPrefix: prefix });
    expect((await createTicket(otherId, { title: 'Overlapping prefix' })).ticketKey).toBe(
      `${prefix}-8`,
    );

    const reopened = await updateTicket(next.id, {
      title: 'Reopened',
      status: 'in_progress',
      blocked: true,
      blockedReason: 'Waiting for review',
    });
    expect(reopened).toMatchObject({
      status: 'in_progress',
      blocked: true,
      blockedReason: 'Waiting for review',
      completedAt: null,
    });
    const done = await updateTicket(next.id, {
      status: 'done',
      blocked: false,
      blockedReason: null,
    });
    expect(done.completedAt).toEqual(expect.any(String));
    expect((await updateTicket(next.id, { title: 'Done and checked' })).completedAt).toBe(
      done.completedAt,
    );
    expect(await detail(next.id)).toMatchObject({
      title: 'Done and checked',
      blocked: false,
      blockedReason: null,
    });
    await updateTicket(tickets.find(({ id }) => id !== last.id)!.id, {
      status: 'in_progress',
      blocked: true,
    });
    const response = await request({ method: 'GET', url: '/api/projects' }, 200);
    expect(
      projectsResponseSchema.parse(response.json()).projects.find(({ id }) => id === projectId),
    ).toMatchObject({
      keyPrefix: prefix,
      ticketCounts: {
        total: 8,
        blocked: 1,
        backlog: 6,
        ready: 0,
        inProgress: 1,
        review: 0,
        done: 1,
      },
    });

    await start();
    expect((await detail(next.id)).ticketKey).toBe(`${prefix}-9`);
    expect((await createTicket(projectId, { title: 'After restart' })).ticketKey).toBe(
      `${prefix}-10`,
    );
  });

  it('filters by status, blocked, priority, and label and searches literal text in all search fields', async () => {
    const projectId = fixtureId('filtered');
    await createProject(projectId);
    const ticket = await createTicket(projectId, {
      title: 'Deploy Backend',
      description: 'Run %_ migration',
      status: 'review',
      blocked: true,
      priority: 'urgent',
      labels: ['release'],
      externalSource: 'linear',
      externalId: projectId,
      externalKey: 'OPS-41',
      sortOrder: 2.5,
    });
    const other = await createTicket(projectId, {
      title: 'Deploy Web',
      description: 'Run ordinary migration',
      status: 'ready',
      priority: 'high',
      labels: ['release', 'frontend'],
      sortOrder: -0.5,
    });
    const listUrl = `/api/projects/${projectId}/tickets`;
    const list = async (query = '') => {
      const response = await request({ method: 'GET', url: `${listUrl}${query}` }, 200);
      return ticketsResponseSchema.parse(response.json()).tickets.map(({ id }) => id);
    };
    expect(await list()).toEqual([other.id, ticket.id]);
    expect(
      await list('?status=review&blocked=true&priority=urgent&label=release&q=BACKEND'),
    ).toEqual([ticket.id]);
    expect(await list('?blocked=false&label=frontend')).toEqual([other.id]);
    expect(await list('?status=ready&priority=urgent')).toEqual([]);
    expect(await list('?label=Release')).toEqual([]);
    for (const q of [ticket.ticketKey.toLowerCase(), 'OPS-41'.toLowerCase(), '%_']) {
      expect(await list(`?q=${encodeURIComponent(q)}`)).toEqual([ticket.id]);
    }
    await request({ method: 'GET', url: `${listUrl}?blocked=yes` }, 400);
    await request(
      {
        method: 'POST',
        url: listUrl,
        payload: { title: 'Duplicate import', externalSource: 'linear', externalId: projectId },
      },
      409,
    );
    await request(
      { method: 'POST', url: listUrl, payload: { title: 'Invalid text', description: '\u0000' } },
      400,
    );
    expect((await createTicket(projectId, { title: 'After failed writes' })).ticketKey).toBe(
      ticket.ticketKey.replace(/-1$/, '-3'),
    );
    await request({ method: 'GET', url: '/api/projects/missing-project/tickets' }, 404);
  });

  it('scopes comments, validates parent and blocking links, and applies deletion cascades', async () => {
    const projectId = fixtureId('details');
    const otherId = fixtureId('details-other');
    await createProject(projectId);
    await createProject(otherId);
    const parent = await createTicket(projectId, { title: 'Parent' });
    const child = await createTicket(projectId, { title: 'Child', parentTicketId: parent.id });
    const outsider = await createTicket(otherId, { title: 'Other project' });
    const parentUrl = `/api/tickets/${parent.id}`;
    const childUrl = `/api/tickets/${child.id}`;
    const otherUrl = `/api/tickets/${outsider.id}`;

    await request(
      {
        method: 'POST',
        url: `/api/projects/${projectId}/tickets`,
        payload: { title: 'Bad parent', parentTicketId: outsider.id },
      },
      400,
    );
    await request(
      { method: 'PATCH', url: childUrl, payload: { parentTicketId: outsider.id } },
      400,
    );
    await request(
      { method: 'PATCH', url: childUrl, payload: { parentTicketId: child.id.toUpperCase() } },
      400,
    );
    await request(
      { method: 'PATCH', url: childUrl, payload: { parentTicketId: randomUUID() } },
      400,
    );
    expect((await detail(parent.id)).subTickets.map(({ id }) => id)).toEqual([child.id]);
    expect((await updateTicket(child.id, { parentTicketId: null })).parentTicketId).toBeNull();
    expect((await detail(parent.id)).subTickets).toEqual([]);
    await updateTicket(child.id, { parentTicketId: parent.id });

    const commentResponse = await request(
      {
        method: 'POST',
        url: `${parentUrl}/comments`,
        payload: { authorLabel: 'Owner', body: 'Ready for review' },
      },
      201,
    );
    const comment = ticketCommentSchema.parse(commentResponse.json().comment);
    expect((await detail(parent.id)).comments).toEqual([comment]);
    await request({ method: 'DELETE', url: `${childUrl}/comments/${comment.id}` }, 404);
    await request({ method: 'DELETE', url: `${parentUrl}/comments/${comment.id}` }, 204);
    expect((await detail(parent.id)).comments).toEqual([]);
    await request(
      {
        method: 'POST',
        url: `/api/tickets/${randomUUID()}/comments`,
        payload: { authorLabel: 'Owner', body: 'Missing ticket' },
      },
      404,
    );

    const linkInput = { targetTicketId: child.id, kind: 'blocks' };
    const linkResponse = await request(
      { method: 'POST', url: `${parentUrl}/links`, payload: linkInput },
      201,
    );
    const link = ticketLinkSummarySchema.parse(linkResponse.json().link);
    expect(link).toMatchObject({
      sourceTicketId: parent.id,
      targetTicketId: child.id,
      kind: 'blocks',
    });
    expect((await detail(parent.id)).links).toEqual([link]);
    expect((await detail(child.id)).links).toEqual([link]);
    await request({ method: 'POST', url: `${parentUrl}/links`, payload: linkInput }, 409);
    await request(
      {
        method: 'POST',
        url: `${parentUrl}/links`,
        payload: { ...linkInput, targetTicketId: parent.id },
      },
      400,
    );
    await request(
      {
        method: 'POST',
        url: `${parentUrl}/links`,
        payload: { ...linkInput, targetTicketId: randomUUID() },
      },
      404,
    );
    await request({ method: 'DELETE', url: `${otherUrl}/links/${link.id}` }, 404);
    await request({ method: 'DELETE', url: `${childUrl}/links/${link.id}` }, 204);
    expect((await detail(parent.id)).links).toEqual([]);

    await request({ method: 'POST', url: `${parentUrl}/links`, payload: linkInput }, 201);
    await request({ method: 'DELETE', url: parentUrl }, 204);
    expect(await detail(child.id)).toMatchObject({ parentTicketId: null, links: [] });
    await request(
      {
        method: 'POST',
        url: `${childUrl}/links`,
        payload: { kind: 'relates_to', targetTicketId: outsider.id },
      },
      201,
    );
    await request({ method: 'DELETE', url: `/api/projects/${projectId}` }, 204);
    await request({ method: 'GET', url: childUrl }, 404);
    expect((await detail(outsider.id)).links).toEqual([]);
  });

  it('requires an authenticated session for every project and ticket route', async () => {
    const ticketId = randomUUID();
    const childId = randomUUID();
    const projectUrl = `/api/projects/${seededId}`;
    const ticketUrl = `/api/tickets/${ticketId}`;
    const requests: InjectOptions[] = [
      { method: 'GET', url: '/api/projects' },
      { method: 'POST', url: '/api/projects', payload: { id: 'auth', name: 'Auth' } },
      { method: 'GET', url: projectUrl },
      { method: 'PATCH', url: projectUrl, payload: { name: 'Changed' } },
      { method: 'DELETE', url: projectUrl },
      { method: 'GET', url: `${projectUrl}/tickets` },
      { method: 'POST', url: `${projectUrl}/tickets`, payload: { title: 'Auth' } },
      { method: 'GET', url: ticketUrl },
      { method: 'PATCH', url: ticketUrl, payload: { title: 'Changed' } },
      { method: 'DELETE', url: ticketUrl },
      {
        method: 'POST',
        url: `${ticketUrl}/comments`,
        payload: { body: 'Auth', authorLabel: 'Owner' },
      },
      { method: 'DELETE', url: `${ticketUrl}/comments/${childId}` },
      {
        method: 'POST',
        url: `${ticketUrl}/links`,
        payload: { targetTicketId: childId, kind: 'blocks' },
      },
      { method: 'DELETE', url: `${ticketUrl}/links/${childId}` },
    ];
    for (const options of requests) {
      const response = await request(options, 401, false);
      expect(response.json().error.code).toBe('unauthorized');
    }
    await request({ method: 'GET', url: '/api/tickets/bad-id' }, 400);
  });
}
