import {
  createProjectInputSchema,
  createTicketInputSchema,
  importCommitResponseSchema,
  importPreviewResponseSchema,
} from '@sonoran-hub/contracts';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildApp } from './app.js';
import {
  LinearGraphqlClient,
  parseLinearCsv,
  type LinearIssue,
  type LinearProjectBundle,
} from './linearImport.js';
import { LinearImportStore } from './linearImportStore.js';
import { InMemoryProjectStore } from './projectStore.js';
import { createAuthenticatedTestContext } from './testAuth.js';

const basePath = '/api/imports/linear';
const stamp = '2025-03-01T15:00:00.000Z';

function issue(id: string, number: number, fields: Partial<LinearIssue> = {}): LinearIssue {
  return {
    id,
    identifier: `DYL-${number}`,
    title: `Issue ${number}`,
    description: 'Original description',
    url: `https://linear.app/team/issue/DYL-${number}`,
    priority: 0,
    state: { name: 'Triage', type: 'triage' },
    parent: null,
    createdAt: stamp,
    updatedAt: stamp,
    completedAt: null,
    labels: { nodes: [] },
    comments: { nodes: [] },
    relations: { nodes: [] },
    attachments: { nodes: [] },
    ...fields,
  };
}

const project = {
  externalId: 'linear-project',
  name: 'Desert Yard',
  slugId: 'desert-yard',
  description: 'Source project',
  state: 'started',
  url: 'https://linear.app/team/project/desert-yard',
  issueCount: null,
};

function bundle(): LinearProjectBundle {
  return {
    project,
    issues: [
      issue('child', 13, {
        parent: { id: 'parent' },
        priority: 2,
        state: { name: 'In Review', type: 'started' },
        labels: { nodes: [{ name: 'blocked' }, { name: 'feature' }] },
      }),
      issue('parent', 12, {
        priority: 1,
        state: { name: 'Blocked', type: 'unstarted' },
        comments: {
          nodes: [{ id: 'remark', body: 'Linear note', createdAt: stamp, user: { name: 'Nora' } }],
        },
        relations: {
          nodes: [
            { type: 'blocks', relatedIssue: { id: 'child' } },
            { type: 'blocks', relatedIssue: { id: 'outside', identifier: 'DYL-77' } },
            { type: 'related', relatedIssue: { id: 'outside' } },
          ],
        },
        attachments: {
          nodes: [
            { title: 'Notes [draft]', url: 'https://example.test/file(1)' },
            { title: 'Unsafe', url: 'javascript:alert(1)' },
          ],
        },
      }),
      issue('closed', 14, { state: { name: 'Duplicate', type: 'canceled' } }),
      issue('custom', 15, { state: { name: 'Validation', type: 'started' }, priority: 4 }),
    ],
  };
}

describe('Linear GraphQL transport', () => {
  it('uses raw authorization and exhausts project, issue, and nested pages with queries', async () => {
    const page = <T>(nodes: T[], endCursor: string | null = null) => ({
      nodes,
      pageInfo: { hasNextPage: Boolean(endCursor), endCursor },
    });
    const firstIssue = {
      ...issue('first', 1),
      labels: page([{ name: 'one' }], 'more-labels'),
      comments: page([], 'more-comments'),
      relations: page([], 'more-relations'),
      attachments: page([], 'more-attachments'),
    };
    const secondIssue = {
      ...issue('second', 2),
      labels: page([]),
      comments: page([]),
      relations: page([]),
      attachments: page([]),
    };
    const calls: string[] = [];
    const fetcher: typeof fetch = async (url, init) => {
      expect(url).toBe('https://api.linear.app/graphql');
      expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer literal-value');
      const { query, variables } = JSON.parse(String(init?.body)) as {
        query: string;
        variables: { id?: string; after: string | null };
      };
      expect(query).toMatch(/^query /);
      expect(query).not.toContain('literal-value');
      calls.push(variables.after ?? (variables.id ? 'initial-issues' : 'initial-projects'));
      if (query.includes('LinearImportProjects')) {
        return Response.json({
          data: {
            projects: variables.after
              ? page([{ ...project, externalId: 'second-project' }])
              : page([project], 'more-projects'),
          },
        });
      }
      if (query.includes('LinearImportProject(')) {
        expect(variables.id).toBe('linear-project');
        return Response.json({
          data: {
            project: {
              ...project,
              issues: variables.after ? page([secondIssue]) : page([firstIssue], 'more-issues'),
            },
          },
        });
      }
      expect(variables.id).toBe('first');
      switch (variables.after) {
        case 'more-labels':
          return Response.json({ data: { issue: { labels: page([{ name: 'two' }]) } } });
        case 'more-comments':
          return Response.json({ data: { issue: { comments: page([{ id: 'comment' }]) } } });
        case 'more-relations':
          return Response.json({
            data: {
              issue: { relations: page([{ type: 'blocks', relatedIssue: { id: 'second' } }]) },
            },
          });
        case 'more-attachments':
          return Response.json({
            data: {
              issue: { attachments: page([{ title: 'file', url: 'https://example.test/file' }]) },
            },
          });
        default:
          throw new Error('unexpected GraphQL request');
      }
    };
    const client = new LinearGraphqlClient(fetcher);
    expect((await client.listProjects('  Bearer literal-value ')).map((p) => p.externalId)).toEqual(
      ['linear-project', 'second-project'],
    );
    const result = await client.fetchProjectBundle('Bearer literal-value', 'linear-project');
    expect(result.project.issueCount).toBe(2);
    expect(result.issues[0]).toMatchObject({
      labels: { nodes: [{ name: 'one' }, { name: 'two' }] },
      comments: { nodes: [{ id: 'comment' }] },
      relations: { nodes: [{ type: 'blocks', relatedIssue: { id: 'second' } }] },
      attachments: { nodes: [{ title: 'file' }] },
    });
    expect(calls).toEqual([
      'initial-projects',
      'more-projects',
      'initial-issues',
      'more-issues',
      'more-labels',
      'more-comments',
      'more-relations',
      'more-attachments',
    ]);
  });

  it('rejects partial GraphQL errors and repeating cursors with a redacted error', async () => {
    const errors = new LinearGraphqlClient(async () =>
      Response.json({
        data: { projects: { nodes: [], pageInfo: { hasNextPage: false } } },
        errors: [{ message: 'private upstream details' }],
      }),
    );
    await expect(errors.listProjects('secret')).rejects.toMatchObject({
      code: 'linear_api_error',
      message: 'Linear API request failed',
    });
    const cursor = new LinearGraphqlClient(async () =>
      Response.json({
        data: { projects: { nodes: [], pageInfo: { hasNextPage: true, endCursor: 'same' } } },
      }),
    );
    await expect(cursor.listProjects('secret')).rejects.toMatchObject({ code: 'linear_api_error' });
  });
});

describe('Linear CSV parsing', () => {
  const csv = [
    '\uFEFFID,Team,Title,Description,Status,Priority,Labels,Parent issue,Project,Created,Updated,Completed,URL',
    'DYL-22,Engineering,"Check ""quotes"", too","First line\r\nSecond line",To Do,High,"Blocked,feature",DYL-21,Desert Yard,2025-03-01T15:00:00Z,,,https://linear.app/team/issue/DYL-22',
    'DYL-21,Engineering,Parent,,Done,3,,,Desert Yard,,,2025-03-01T15:00:00Z,',
  ].join('\r\n');

  it('handles BOM, CRLF, escaped quotes, commas, empty final columns, and embedded newlines', () => {
    const result = parseLinearCsv(csv);
    expect(result.issues).toMatchObject([
      {
        externalId: 'csv:DYL-22',
        externalKey: 'DYL-22',
        title: 'Check "quotes", too',
        description: 'First line\r\nSecond line',
        priority: 'high',
        labels: ['Blocked', 'feature'],
        parent: { externalId: 'csv:DYL-21' },
        externalUrl: 'https://linear.app/team/issue/DYL-22',
        createdAt: stamp,
      },
      { externalId: 'csv:DYL-21', externalUrl: null, completedAt: stamp, priority: 'medium' },
    ]);
    expect(result.warnings).toEqual([
      'Linear CSV exports do not include comments, blocking relations, or attachments.',
    ]);
    expect(parseLinearCsv('ID,Title,Status\nDYL-9,"""quoted""",Todo').issues[0]?.title).toBe(
      '"quoted"',
    );
  });

  it.each([
    'ID,Title,Status\nDYL-1,"broken,Todo',
    'ID,Title,Status\nDYL-1,"broken""',
    'ID,Title,Status\nDYL-1,"wrong"suffix,Todo',
    'ID,Title,Status\nDYL-1,un"quoted,Todo',
    'ID,Title,Status\nDYL-1,Missing',
  ])('rejects malformed rows', (input) => {
    expect(() => parseLinearCsv(input)).toThrow(
      expect.objectContaining({ code: 'invalid_linear_csv' }),
    );
  });
});

describe('Authenticated Linear import routes', () => {
  let app: FastifyInstance;
  let projects: InMemoryProjectStore;
  let cookie: string;
  const client = {
    listProjects: vi.fn(async () => [project]),
    fetchProjectBundle: vi.fn(async () => bundle()),
  };

  beforeEach(async () => {
    client.listProjects.mockClear();
    client.fetchProjectBundle.mockClear();
    projects = new InMemoryProjectStore();
    const auth = await createAuthenticatedTestContext();
    cookie = auth.cookie;
    app = buildApp(undefined, {
      authService: auth.authService,
      ticketStore: projects.ticketStore,
      linearApiClient: client,
      linearApiKey: '  server-key  ',
      linearImportStore: new LinearImportStore(projects),
    });
  });

  afterEach(async () => {
    await app.close();
  });

  const post = (path: string, payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: basePath + path, headers: { cookie }, payload });

  it('enforces session, CSRF, and no-store for import routes', async () => {
    for (const [method, path] of [
      ['GET', '/status'],
      ['POST', '/projects'],
      ['POST', '/preview'],
      ['POST', '/csv/preview'],
      ['POST', '/commit'],
    ] as const) {
      const response = await app.inject({ method, url: basePath + path });
      expect(response.statusCode).toBe(401);
      expect(response.headers['cache-control']).toBe('no-store');
    }
    const wrongOrigin = await app.inject({
      method: 'POST',
      url: basePath + '/projects',
      headers: { cookie, origin: 'https://other.example' },
      payload: {},
    });
    expect(wrongOrigin.statusCode).toBe(403);
    expect(client.listProjects).not.toHaveBeenCalled();
  });

  it('lists projects with the fallback key or a trimmed request key and redacts upstream failures', async () => {
    const status = await app.inject({ url: basePath + '/status', headers: { cookie } });
    expect(status.json()).toEqual({ hasServerApiKey: true });
    const listing = await post('/projects', {});
    expect(listing.statusCode).toBe(200);
    expect(listing.json()).toEqual({ hasServerApiKey: true, projects: [project] });
    expect(client.listProjects).toHaveBeenLastCalledWith('server-key');
    await post('/projects', { apiKey: '   personal-key   ' });
    expect(client.listProjects).toHaveBeenLastCalledWith('personal-key');
    client.fetchProjectBundle.mockRejectedValueOnce(new Error('personal-key and server-key'));
    const failure = await post('/preview', {
      linearProjectId: project.externalId,
      apiKey: 'personal-key',
    });
    expect(failure.statusCode).toBe(502);
    expect(failure.json()).toEqual({
      error: { code: 'linear_api_error', message: 'Linear API request failed' },
    });
  });

  it('reports missing credentials without calling Linear', async () => {
    const auth = await createAuthenticatedTestContext();
    const offline = buildApp(undefined, {
      authService: auth.authService,
      linearApiClient: client,
      linearApiKey: ' ',
    });
    try {
      const status = await offline.inject({
        url: basePath + '/status',
        headers: { cookie: auth.cookie },
      });
      expect(status.json()).toEqual({ hasServerApiKey: false });
      const missing = await offline.inject({
        method: 'POST',
        url: basePath + '/projects',
        headers: { cookie: auth.cookie },
        payload: {},
      });
      expect(missing.statusCode).toBe(400);
      expect(missing.json()).toMatchObject({ error: { code: 'linear_api_key_required' } });
      expect(client.listProjects).not.toHaveBeenCalled();
    } finally {
      await offline.close();
    }
  });

  it('previews mappings, commits full API data, and skips duplicates without overwriting local edits', async () => {
    const input = {
      linearProjectId: project.externalId,
      targetProjectName: 'New project',
      statusMapping: {
        'In Review': { targetStatus: 'ready', markBlocked: false },
        Validation: { targetStatus: 'done' },
      },
    };
    const response = await post('/preview', input);
    expect(response.statusCode).toBe(200);
    const preview = importPreviewResponseSchema.parse(response.json());
    expect(preview.targetProject).toMatchObject({
      mode: 'create',
      id: 'desert-yard',
      keyPrefix: 'DYL',
      name: 'New project',
    });
    expect(preview.counts).toEqual({
      totalSource: 4,
      toCreate: 3,
      toSkipDuplicate: 0,
      toSkipState: 1,
      commentsToCreate: 1,
      linksToCreate: 1,
    });
    expect(preview.items).toMatchObject([
      {
        externalKey: 'DYL-13',
        mappedStatus: 'ready',
        blocked: false,
        priority: 'high',
        parentExternalId: 'parent',
      },
      { externalKey: 'DYL-12', mappedStatus: 'in_progress', blocked: true, priority: 'urgent' },
      { mappedStatus: 'skip', action: 'skip_state' },
      { mappedStatus: 'done', priority: 'low' },
    ]);
    expect(await projects.listProjects()).toEqual([]);

    const committed = await post('/commit', { source: 'linear_api', ...input });
    expect(committed.statusCode).toBe(200);
    const first = importCommitResponseSchema.parse(committed.json());
    expect(first).toMatchObject({
      projectId: 'desert-yard',
      projectCreated: true,
      createdTickets: 3,
      skippedStateTickets: 1,
      createdComments: 1,
      createdLinks: 1,
    });
    expect(first.warnings).toContain(
      'Linear attachments are listed as Markdown links in ticket descriptions.',
    );
    expect(await projects.getProject(first.projectId)).toMatchObject({
      repositories: [],
      status: 'active',
      externalSource: 'linear',
      externalId: project.externalId,
      externalUrl: project.url,
    });
    const tickets = (await projects.ticketStore.listTickets(first.projectId))!;
    const parent = tickets.find((ticket) => ticket.externalId === 'parent')!;
    const child = tickets.find((ticket) => ticket.externalId === 'child')!;
    expect(parent).toMatchObject({
      ticketKey: 'DYL-12',
      externalKey: 'DYL-12',
      externalUrl: 'https://linear.app/team/issue/DYL-12',
      createdAt: stamp,
    });
    expect(parent.description).toContain(
      '## Attachments\n\n- [Notes \\[draft\\]](<https://example.test/file(1)>)',
    );
    expect(parent.description).not.toContain('javascript:');
    expect(child).toMatchObject({ ticketKey: 'DYL-13', parentTicketId: parent.id });
    expect(await projects.ticketStore.getTicket(parent.id)).toMatchObject({
      comments: [
        { externalId: 'remark', body: 'Linear note', authorLabel: 'Nora', createdAt: stamp },
      ],
      links: [{ kind: 'blocks', sourceTicketId: parent.id, targetTicketId: child.id }],
    });
    expect(
      await projects.ticketStore.createTicket(
        first.projectId,
        createTicketInputSchema.parse({ title: 'Manual' }),
      ),
    ).toMatchObject({ ticketKey: 'DYL-16' });
    await projects.ticketStore.updateTicket(parent.id, { title: 'Local edit' });

    const repeated = await post('/commit', { source: 'linear_api', ...input });
    expect(repeated.statusCode).toBe(200);
    expect(importCommitResponseSchema.parse(repeated.json())).toMatchObject({
      projectCreated: false,
      createdTickets: 0,
      skippedDuplicateTickets: 3,
      createdComments: 0,
      skippedDuplicateComments: 1,
      createdLinks: 0,
    });
    expect(await projects.ticketStore.getTicket(parent.id)).toMatchObject({ title: 'Local edit' });
  });

  it('uses a CSV Project ID to match API issues and preserves a later imported ticket key', async () => {
    await projects.createProject(
      createProjectInputSchema.parse({ id: 'other-project', name: 'Other', keyPrefix: 'DYL' }),
    );
    for (let number = 1; number <= 12; number += 1) {
      await projects.ticketStore.createTicket(
        'other-project',
        createTicketInputSchema.parse({ title: `Manual ${number}` }),
      );
    }
    const csvText = [
      'ID,Title,Status,Project ID,Project',
      'DYL-12,"CSV title\nwith newline",Blocked,linear-project,Desert Yard',
      'DYL-13,CSV child,In Review,linear-project,Desert Yard',
    ].join('\n');
    const preview = await post('/csv/preview', { csvText });
    expect(preview.statusCode).toBe(200);
    expect(importPreviewResponseSchema.parse(preview.json())).toMatchObject({
      source: 'linear_csv',
      counts: { toCreate: 2 },
      items: [{ title: 'CSV title\nwith newline' }, { title: 'CSV child' }],
      warnings: ['Linear CSV exports do not include comments, blocking relations, or attachments.'],
    });
    const csvCommit = await post('/commit', { source: 'linear_csv', csvText });
    expect(csvCommit.statusCode).toBe(200);
    const result = importCommitResponseSchema.parse(csvCommit.json());
    const csvAgain = await post('/commit', { source: 'linear_csv', csvText });
    expect(importCommitResponseSchema.parse(csvAgain.json())).toMatchObject({
      projectId: result.projectId,
      projectCreated: false,
      createdTickets: 0,
      skippedDuplicateTickets: 2,
    });
    const apiCommit = await post('/commit', {
      source: 'linear_api',
      linearProjectId: project.externalId,
    });
    expect(apiCommit.statusCode).toBe(200);
    expect(importCommitResponseSchema.parse(apiCommit.json())).toMatchObject({
      projectId: result.projectId,
      projectCreated: false,
      createdTickets: 1,
      skippedDuplicateTickets: 2,
      createdComments: 1,
      createdLinks: 1,
    });
    expect(await projects.ticketStore.listTickets(result.projectId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ticketKey: 'DYL-14',
          externalId: 'csv:DYL-12',
          externalKey: 'DYL-12',
          title: 'CSV title\nwith newline',
        }),
        expect.objectContaining({ ticketKey: 'DYL-13', externalId: 'csv:DYL-13' }),
      ]),
    );
  });
});
