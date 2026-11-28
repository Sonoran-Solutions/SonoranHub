import { describe, expect, it } from 'vitest';
import type { ProjectSummary, TicketLinkSummary, TicketSummary } from '@sonoran-hub/contracts';

import {
  classifyTicketLink,
  countTicketsByStatus,
  defaultBoardViewMode,
  filterTickets,
  groupProjectsByStatus,
  groupTicketsByStatus,
  isSafeHttpUrl,
  isValidKeyPrefix,
  isValidProjectSlug,
  normalizeBlockedReason,
  parseLabelsInput,
  parseOptionalKeyPrefix,
  parseSafeMarkdown,
  projectStatusMeta,
  resolveTicketLinkRequest,
  slugifyProjectName,
  suggestKeyPrefix,
  summarizePortfolio,
  ticketPriorityMeta,
  ticketStatusMeta,
  validateProjectRepositories,
} from './ticketsViewModel.js';

function makeProject(
  overrides: Partial<ProjectSummary> & { id: string; name: string },
): ProjectSummary {
  return {
    id: overrides.id,
    name: overrides.name,
    description: overrides.description ?? null,
    status: overrides.status ?? 'active',
    keyPrefix: overrides.keyPrefix ?? 'HUB',
    sortOrder: overrides.sortOrder ?? 0,
    ticketCounts: overrides.ticketCounts ?? {
      total: 0,
      backlog: 0,
      ready: 0,
      inProgress: 0,
      review: 0,
      done: 0,
      blocked: 0,
    },
    configured: overrides.configured ?? true,
    repositories: overrides.repositories ?? [],
    primaryRepository: overrides.primaryRepository ?? null,
    attention: overrides.attention ?? {
      failingCi: null,
      openPullRequests: null,
      attentionIssues: null,
      attentionIssuesHasMore: false,
    },
    freshness: overrides.freshness ?? 'unavailable',
    lastFetchedAt: overrides.lastFetchedAt ?? null,
  };
}

function makeTicket(
  overrides: Partial<TicketSummary> & { id: string; ticketKey: string; title: string },
): TicketSummary {
  return {
    id: overrides.id,
    projectId: overrides.projectId ?? 'sonoran-hub',
    ticketKey: overrides.ticketKey,
    title: overrides.title,
    description: overrides.description ?? '',
    status: overrides.status ?? 'backlog',
    blocked: overrides.blocked ?? false,
    blockedReason: overrides.blockedReason ?? null,
    priority: overrides.priority ?? 'medium',
    labels: overrides.labels ?? [],
    sortOrder: overrides.sortOrder ?? 0,
    parentTicketId: overrides.parentTicketId ?? null,
    externalSource: overrides.externalSource,
    externalId: overrides.externalId,
    externalKey: overrides.externalKey,
    externalUrl: overrides.externalUrl,
    createdAt: overrides.createdAt ?? '2026-11-28T00:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-11-28T00:00:00.000Z',
    completedAt: overrides.completedAt ?? null,
  };
}

describe('ticketsViewModel — responsive mode and portfolio helpers', () => {
  it('defaults board view mode to list on viewports < 768px and board on >= 768px', () => {
    expect(defaultBoardViewMode(360)).toBe('list');
    expect(defaultBoardViewMode(767)).toBe('list');
    expect(defaultBoardViewMode(768)).toBe('board');
    expect(defaultBoardViewMode(1280)).toBe('board');
    expect(defaultBoardViewMode(undefined)).toBe('board');
  });

  it('groups projects into portfolio columns and handles includeArchived', () => {
    const projects = [
      makeProject({ id: 'p-active-b', name: 'Beta', status: 'active', sortOrder: 2 }),
      makeProject({ id: 'p-active-a', name: 'Alpha', status: 'active', sortOrder: 1 }),
      makeProject({ id: 'p-idea', name: 'Desert Sketch', status: 'idea' }),
      makeProject({ id: 'p-archived', name: 'Legacy Tool', status: 'archived' }),
    ];

    const activeColumns = groupProjectsByStatus(projects, false);
    expect(activeColumns.map((col) => col.status)).toEqual([
      'idea',
      'planned',
      'active',
      'shipped',
    ]);
    expect(activeColumns.find((col) => col.status === 'idea')?.projects.map((p) => p.id)).toEqual([
      'p-idea',
    ]);
    expect(activeColumns.find((col) => col.status === 'active')?.projects.map((p) => p.id)).toEqual(
      ['p-active-a', 'p-active-b'],
    );

    const withArchived = groupProjectsByStatus(projects, true);
    expect(withArchived.map((col) => col.status)).toEqual([
      'idea',
      'planned',
      'active',
      'shipped',
      'archived',
    ]);
    expect(withArchived.find((col) => col.status === 'archived')?.projects).toHaveLength(1);
  });

  it('summarizes portfolio counts and open/blocked ticket totals across non-archived projects', () => {
    const projects = [
      makeProject({
        id: 'idea-1',
        name: 'Idea One',
        status: 'idea',
        ticketCounts: {
          total: 3,
          backlog: 2,
          ready: 1,
          inProgress: 0,
          review: 0,
          done: 0,
          blocked: 1,
        },
      }),
      makeProject({
        id: 'active-1',
        name: 'Active One',
        status: 'active',
        ticketCounts: {
          total: 10,
          backlog: 2,
          ready: 1,
          inProgress: 3,
          review: 1,
          done: 3,
          blocked: 2,
        },
      }),
      makeProject({
        id: 'shipped-1',
        name: 'Shipped One',
        status: 'shipped',
        ticketCounts: {
          total: 4,
          backlog: 0,
          ready: 0,
          inProgress: 0,
          review: 0,
          done: 4,
          blocked: 0,
        },
      }),
      makeProject({
        id: 'archived-1',
        name: 'Archived One',
        status: 'archived',
        ticketCounts: {
          total: 8,
          backlog: 5,
          ready: 0,
          inProgress: 0,
          review: 0,
          done: 3,
          blocked: 4,
        },
      }),
    ];

    expect(summarizePortfolio(projects)).toEqual({
      idea: 1,
      planned: 0,
      active: 1,
      shipped: 1,
      archived: 1,
      totalProjects: 3,
      totalTickets: 17,
      openTickets: 10,
      doneTickets: 7,
      inProgressTickets: 3,
      blockedTickets: 3,
    });
  });

  it('exposes status and priority display metadata', () => {
    expect(projectStatusMeta('idea').label).toBe('Idea');
    expect(projectStatusMeta('shipped').columnTitle).toBe('Shipped');
    expect(ticketStatusMeta('in_progress').label).toBe('In Progress');
    expect(ticketPriorityMeta('urgent').label).toBe('Urgent');
    expect(ticketPriorityMeta('none').shortLabel).toBe('None');
  });
});

describe('ticketsViewModel — project slug, keyPrefix, and repository validation', () => {
  it('generates clean slugs and validates project IDs and key prefixes', () => {
    expect(slugifyProjectName('  Sonoran Hub v2!  ')).toBe('sonoran-hub-v2');
    expect(slugifyProjectName('---Hello___World---')).toBe('hello-world');
    expect(slugifyProjectName('a'.repeat(80))).toHaveLength(64);

    expect(isValidProjectSlug('sonoran-hub')).toBe(true);
    expect(isValidProjectSlug('a')).toBe(false);
    expect(isValidProjectSlug('Bad-Slug')).toBe(false);
    expect(isValidProjectSlug('bad--slug')).toBe(false);

    expect(parseOptionalKeyPrefix('   ')).toBeNull();
    expect(parseOptionalKeyPrefix(' hub ')).toBe('HUB');
    expect(isValidKeyPrefix('HUB')).toBe(true);
    expect(isValidKeyPrefix('DYL2')).toBe(true);
    expect(isValidKeyPrefix('A')).toBe(false);
    expect(isValidKeyPrefix('1HUB')).toBe(false);
    expect(suggestKeyPrefix('Sonoran Hub')).toBe('SH');
    expect(suggestKeyPrefix('99 Bottles')).toBe('P9B');
  });

  it('explicitly allows 0 repositories for Ideas and enforces primary/uniqueness when repos exist', () => {
    expect(validateProjectRepositories([])).toBeNull();
    expect(
      validateProjectRepositories([
        { owner: 'Sonoran-Solutions', name: 'SonoranHub', primary: true },
      ]),
    ).toBeNull();
    expect(
      validateProjectRepositories([
        { owner: 'Sonoran-Solutions', name: 'SonoranHub', primary: false },
      ]),
    ).toMatch(/primary/i);
    expect(
      validateProjectRepositories([
        { owner: 'Sonoran-Solutions', name: 'SonoranHub', primary: true },
        { owner: 'sonoran-solutions', name: 'sonoranhub', primary: false },
      ]),
    ).toMatch(/duplicate/i);
    expect(
      validateProjectRepositories([{ owner: '-bad-owner', name: 'repo', primary: true }]),
    ).toMatch(/owner/i);
  });
});

describe('ticketsViewModel — ticket filtering, grouping, labels, and links', () => {
  const tickets: TicketSummary[] = [
    makeTicket({
      id: 't1',
      ticketKey: 'HUB-1',
      title: 'Design portfolio kanban',
      description: 'Add Ideas and Planned columns',
      status: 'in_progress',
      priority: 'high',
      blocked: false,
      labels: ['ui', 'm2'],
      sortOrder: 2,
    }),
    makeTicket({
      id: 't2',
      ticketKey: 'HUB-2',
      title: 'Import Linear workspace',
      description: 'Map external keys cleanly',
      status: 'ready',
      priority: 'urgent',
      blocked: true,
      blockedReason: 'Waiting on API token',
      labels: ['linear', 'backend'],
      externalKey: 'DYL-42',
      sortOrder: 1,
    }),
    makeTicket({
      id: 't3',
      ticketKey: 'HUB-3',
      title: 'Polish mobile sheet',
      status: 'done',
      priority: 'low',
      blocked: false,
      labels: ['mobile', 'ui'],
      sortOrder: 0,
    }),
  ];

  it('filters tickets by search query, blocked flag, priority, label, and status', () => {
    expect(filterTickets(tickets, { blockedOnly: true }).map((t) => t.id)).toEqual(['t2']);
    expect(filterTickets(tickets, { priority: 'high' }).map((t) => t.id)).toEqual(['t1']);
    expect(filterTickets(tickets, { label: 'ui' }).map((t) => t.id)).toEqual(['t3', 't1']);
    expect(filterTickets(tickets, { q: 'dyl-42' }).map((t) => t.id)).toEqual(['t2']);
    expect(filterTickets(tickets, { q: 'ideas' }).map((t) => t.id)).toEqual(['t1']);
    expect(filterTickets(tickets, { status: 'done' }).map((t) => t.id)).toEqual(['t3']);
  });

  it('groups tickets across all 5 Kanban statuses and counts statuses accurately', () => {
    const columns = groupTicketsByStatus(tickets);
    expect(columns.map((c) => c.status)).toEqual([
      'backlog',
      'ready',
      'in_progress',
      'review',
      'done',
    ]);
    expect(columns.find((c) => c.status === 'ready')?.tickets.map((t) => t.id)).toEqual(['t2']);
    expect(countTicketsByStatus(tickets)).toEqual({
      all: 3,
      backlog: 0,
      ready: 1,
      in_progress: 1,
      review: 0,
      done: 1,
      blocked: 1,
    });
  });

  it('parses labels and normalizes blockedReason safely against min(1) contract', () => {
    expect(parseLabelsInput(' ui, backend , ui,  , mobile ')).toEqual(['ui', 'backend', 'mobile']);
    expect(normalizeBlockedReason(false, 'Waiting on token')).toBeNull();
    expect(normalizeBlockedReason(true, '   ')).toBeNull();
    expect(normalizeBlockedReason(true, ' Waiting on token ')).toBe('Waiting on token');
  });

  it('classifies blocks / blocked_by / relates_to links and resolves creation payloads', () => {
    const linkBlocks: TicketLinkSummary = {
      id: 'l1',
      sourceTicketId: 'a',
      targetTicketId: 'b',
      kind: 'blocks',
      createdAt: '2026-11-28T00:00:00.000Z',
    };
    expect(classifyTicketLink(linkBlocks, 'a')).toMatchObject({
      relation: 'blocks',
      label: 'Blocks',
      otherTicketId: 'b',
    });
    expect(classifyTicketLink(linkBlocks, 'b')).toMatchObject({
      relation: 'blocked_by',
      label: 'Blocked by',
      otherTicketId: 'a',
    });

    const linkRelates: TicketLinkSummary = {
      id: 'l2',
      sourceTicketId: 'x',
      targetTicketId: 'a',
      kind: 'relates_to',
      createdAt: '2026-11-28T00:00:00.000Z',
    };
    expect(classifyTicketLink(linkRelates, 'a')).toMatchObject({
      relation: 'relates_to',
      otherTicketId: 'x',
    });

    expect(resolveTicketLinkRequest('a', 'b', 'blocks')).toEqual({
      endpointTicketId: 'a',
      input: { targetTicketId: 'b', kind: 'blocks' },
    });
    expect(resolveTicketLinkRequest('a', 'b', 'blocked_by')).toEqual({
      endpointTicketId: 'b',
      input: { targetTicketId: 'a', kind: 'blocks' },
    });
    expect(resolveTicketLinkRequest('a', 'b', 'relates_to')).toEqual({
      endpointTicketId: 'a',
      input: { targetTicketId: 'b', kind: 'relates_to' },
    });
  });
});

describe('ticketsViewModel — safe URL validation and Markdown AST parser', () => {
  it('accepts only valid http/https URLs and rejects unsafe schemes', () => {
    expect(isSafeHttpUrl('https://linear.app/sonoran/issue/DYL-42')).toBe(true);
    expect(isSafeHttpUrl('http://localhost:3000/test')).toBe(true);
    expect(isSafeHttpUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeHttpUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(isSafeHttpUrl('/relative/path')).toBe(false);
    expect(isSafeHttpUrl('')).toBe(false);
    expect(isSafeHttpUrl(null)).toBe(false);
  });

  it('parses headings, lists, code blocks, inline code, and strips unsafe links', () => {
    const md = [
      '# Overview',
      '',
      'Check `pnpm test` and **ship** [Linear](https://linear.app/issue/1) or [XSS](javascript:alert(1)).',
      '',
      '- First item',
      '- Second *italic* item',
      '',
      '```ts',
      'const x = 1;',
      '```',
    ].join('\n');

    const blocks = parseSafeMarkdown(md);
    expect(blocks).toHaveLength(4);
    expect(blocks[0]).toEqual({
      type: 'heading',
      level: 1,
      children: [{ type: 'text', value: 'Overview' }],
    });
    expect(blocks[1]).toEqual({
      type: 'paragraph',
      children: [
        { type: 'text', value: 'Check ' },
        { type: 'code', value: 'pnpm test' },
        { type: 'text', value: ' and ' },
        { type: 'strong', value: 'ship' },
        { type: 'text', value: ' ' },
        { type: 'link', label: 'Linear', href: 'https://linear.app/issue/1' },
        { type: 'text', value: ' or ' },
        { type: 'text', value: 'XSS' },
        { type: 'text', value: '.' },
      ],
    });
    expect(blocks[2]?.type).toBe('unordered_list');
    expect(blocks[3]).toEqual({
      type: 'code_block',
      language: 'ts',
      code: 'const x = 1;',
    });
  });
});
