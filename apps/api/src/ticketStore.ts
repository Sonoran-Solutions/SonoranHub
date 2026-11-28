import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

import {
  projectTicketCountsSchema,
  type CreateTicketCommentInput,
  type CreateTicketInput,
  type CreateTicketLinkInput,
  type ProjectTicketCounts,
  type TicketComment,
  type TicketDetail,
  type TicketFilters,
  type TicketLinkSummary,
  type TicketStatus,
  type TicketSummary,
  type UpdateTicketInput,
} from '@sonoran-hub/contracts';

import { inTransaction, isPostgresError } from './postgres.js';
import type { InMemoryProjectStore } from './projectStore.js';
import { ResourceError } from './resourceErrors.js';

export interface TicketStore {
  listTickets(projectId: string, filters?: TicketFilters): Promise<TicketSummary[] | null>;
  getTicket(ticketId: string): Promise<TicketDetail | null>;
  findTicketByKey?(
    ticketKey: string,
  ): Promise<Pick<TicketSummary, 'id' | 'projectId' | 'ticketKey'> | null>;
  createTicket(projectId: string, input: CreateTicketInput): Promise<TicketSummary | null>;
  updateTicket(ticketId: string, input: UpdateTicketInput): Promise<TicketDetail | null>;
  deleteTicket(ticketId: string): Promise<boolean>;
  createComment(ticketId: string, input: CreateTicketCommentInput): Promise<TicketComment>;
  deleteComment(ticketId: string, commentId: string): Promise<boolean>;
  createLink(ticketId: string, input: CreateTicketLinkInput): Promise<TicketLinkSummary>;
  deleteLink(ticketId: string, linkId: string): Promise<boolean>;
  getProjectTicketCounts(projectIds: readonly string[]): Promise<Map<string, ProjectTicketCounts>>;
}

export function deriveProjectKeyPrefix(projectId: string): string {
  const parts = projectId.split('-');
  const prefix = (
    parts.length === 1 ? projectId : parts.map((part) => part[0]).join('')
  ).toUpperCase();
  return (/^[A-Z]/.test(prefix) ? prefix : `P${prefix}`).slice(0, 6);
}

export function nextTicketNumberAfterKey(prefix: string, next: number, key: string): number {
  if (!key.startsWith(`${prefix}-`)) return next;
  const used = Number(key.slice(prefix.length + 1));
  if (used >= 2_147_483_647) {
    throw new ResourceError(
      409,
      'ticket_numbers_exhausted',
      'Ticket number exceeds project capacity',
    );
  }
  return Math.max(next, used + 1);
}

interface ImportedTicketOptions {
  readonly preferredKey?: string;
  readonly reservedKeys: ReadonlySet<string>;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly completedAt?: string;
}

interface LinearImportReferences {
  readonly projectId: string;
  readonly externalIds: string[];
  readonly externalKeys: string[];
  readonly commentIds: string[];
}

interface LinearImportState {
  readonly tickets: Pick<TicketSummary, 'id' | 'projectId' | 'externalId' | 'externalKey'>[];
  readonly links: Pick<TicketLinkSummary, 'sourceTicketId' | 'targetTicketId'>[];
  readonly commentIds: string[];
}

const statusCountField = {
  backlog: 'backlog',
  ready: 'ready',
  in_progress: 'inProgress',
  review: 'review',
  done: 'done',
} as const;

function checkParent(
  ticketId: string,
  projectId: string,
  parentTicketId: string,
  parent: { projectId: string } | undefined,
): void {
  if (parentTicketId === ticketId || parent?.projectId !== projectId) {
    throw new ResourceError(
      400,
      'invalid_parent_ticket',
      'Parent ticket must be a different ticket in the same project',
    );
  }
}

function ticketNotFound(): ResourceError {
  return new ResourceError(404, 'ticket_not_found', 'Ticket was not found');
}

function checkLinkTarget(ticketId: string, targetTicketId: string): void {
  if (ticketId === targetTicketId) {
    throw new ResourceError(400, 'invalid_ticket_link', 'A ticket cannot link to itself');
  }
}

function duplicateLink(): ResourceError {
  return new ResourceError(409, 'ticket_link_conflict', 'Ticket link already exists');
}

function externalConflict(): ResourceError {
  return new ResourceError(
    409,
    'ticket_external_conflict',
    'Ticket or comment external reference already exists',
  );
}

function patchExternalFields(existing: TicketSummary, input: UpdateTicketInput) {
  return {
    externalSource:
      input.externalSource === undefined
        ? existing.externalSource
        : (input.externalSource ?? undefined),
    externalId:
      input.externalId === undefined ? existing.externalId : (input.externalId ?? undefined),
    externalKey:
      input.externalKey === undefined ? existing.externalKey : (input.externalKey ?? undefined),
    externalUrl:
      input.externalUrl === undefined ? existing.externalUrl : (input.externalUrl ?? undefined),
  };
}

function byTicketOrder(a: TicketSummary, b: TicketSummary): number {
  return a.sortOrder - b.sortOrder || byCreationOrder(a, b);
}

function byCreationOrder(
  a: { createdAt: string; id: string },
  b: { createdAt: string; id: string },
): number {
  return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

function matchesFilters(ticket: TicketSummary, filters: TicketFilters): boolean {
  if (filters.status !== undefined && ticket.status !== filters.status) return false;
  if (filters.blocked !== undefined && ticket.blocked !== filters.blocked) return false;
  if (filters.priority !== undefined && ticket.priority !== filters.priority) return false;
  if (filters.label !== undefined && !ticket.labels.includes(filters.label)) return false;
  const query = filters.q?.toLowerCase();
  return (
    !query ||
    [ticket.ticketKey, ticket.title, ticket.description, ticket.externalKey].some((value) =>
      value?.toLowerCase().includes(query),
    )
  );
}

function checkExternalReference(
  records: Iterable<{ id: string; externalSource?: string; externalId?: string }>,
  id: string,
  source?: string | null,
  externalId?: string | null,
): void {
  if (source == null || externalId == null) return;
  for (const record of records) {
    if (record.id !== id && record.externalSource === source && record.externalId === externalId) {
      throw externalConflict();
    }
  }
}

export class InMemoryTicketStore implements TicketStore {
  private tickets = new Map<string, TicketSummary>();
  private ticketKeys = new Set<string>();
  private comments = new Map<string, TicketComment>();
  private links = new Map<string, TicketLinkSummary>();

  constructor(private readonly projects: InMemoryProjectStore) {}

  copyDataFrom(source: InMemoryTicketStore): void {
    this.tickets = new Map(source.tickets);
    this.ticketKeys = new Set(source.ticketKeys);
    this.comments = new Map(source.comments);
    this.links = new Map(source.links);
  }

  async listTickets(
    projectId: string,
    filters: TicketFilters = {},
  ): Promise<TicketSummary[] | null> {
    if (!this.projects.hasProject(projectId)) return null;
    return [...this.tickets.values()]
      .filter((ticket) => ticket.projectId === projectId && matchesFilters(ticket, filters))
      .sort(byTicketOrder);
  }

  async getTicket(ticketId: string): Promise<TicketDetail | null> {
    const ticket = this.tickets.get(ticketId);
    if (!ticket) return null;
    return {
      ...ticket,
      comments: [...this.comments.values()]
        .filter((comment) => comment.ticketId === ticketId)
        .sort(byCreationOrder),
      subTickets: [...this.tickets.values()]
        .filter((child) => child.parentTicketId === ticketId)
        .sort(byTicketOrder),
      links: [...this.links.values()]
        .filter((link) => this.hasEndpoint(link, ticketId))
        .sort(byCreationOrder),
    };
  }

  async findTicketByKey(
    ticketKey: string,
  ): Promise<Pick<TicketSummary, 'id' | 'projectId' | 'ticketKey'> | null> {
    for (const ticket of this.tickets.values()) {
      if (ticket.ticketKey === ticketKey) {
        return { id: ticket.id, projectId: ticket.projectId, ticketKey: ticket.ticketKey };
      }
    }
    for (const ticket of this.tickets.values()) {
      if (ticket.externalKey === ticketKey) {
        return { id: ticket.id, projectId: ticket.projectId, ticketKey: ticket.ticketKey };
      }
    }
    return null;
  }

  async createTicket(
    projectId: string,
    input: CreateTicketInput,
    imported?: ImportedTicketOptions,
  ): Promise<TicketSummary | null> {
    if (!this.projects.hasProject(projectId)) return null;
    const id = randomUUID();
    if (input.parentTicketId) {
      checkParent(id, projectId, input.parentTicketId, this.tickets.get(input.parentTicketId));
    }
    checkExternalReference(this.tickets.values(), id, input.externalSource, input.externalId);
    const preferred = imported?.preferredKey;
    const ticketKey = this.projects.allocateTicketKey(
      projectId,
      (key) => this.ticketKeys.has(key) || (imported?.reservedKeys.has(key) ?? false),
      preferred && !this.ticketKeys.has(preferred) ? preferred : undefined,
    );
    if (!ticketKey) return null;
    const now = new Date().toISOString();
    const ticket: TicketSummary = {
      ...input,
      id,
      projectId,
      ticketKey,
      externalSource: input.externalSource ?? undefined,
      externalId: input.externalId ?? undefined,
      externalKey: input.externalKey ?? undefined,
      externalUrl: input.externalUrl ?? undefined,
      createdAt: imported?.createdAt ?? now,
      updatedAt: imported?.updatedAt ?? imported?.createdAt ?? now,
      completedAt: input.status === 'done' ? (imported?.completedAt ?? now) : null,
    };
    this.tickets.set(id, ticket);
    this.ticketKeys.add(ticketKey);
    return ticket;
  }

  async updateTicket(ticketId: string, input: UpdateTicketInput): Promise<TicketDetail | null> {
    const existing = this.tickets.get(ticketId);
    if (!existing) return null;
    if (input.parentTicketId) {
      checkParent(
        ticketId,
        existing.projectId,
        input.parentTicketId,
        this.tickets.get(input.parentTicketId),
      );
    }
    const now = new Date().toISOString();
    const status = input.status ?? existing.status;
    const ticket: TicketSummary = {
      ...existing,
      ...input,
      ...patchExternalFields(existing, input),
      updatedAt: now,
      completedAt: status === 'done' ? (existing.completedAt ?? now) : null,
    };
    checkExternalReference(
      this.tickets.values(),
      ticketId,
      ticket.externalSource,
      ticket.externalId,
    );
    this.tickets.set(ticketId, ticket);
    this.projects.recordMutation();
    return this.getTicket(ticketId);
  }

  async deleteTicket(ticketId: string): Promise<boolean> {
    return this.removeTicket(ticketId);
  }

  deleteProjectTickets(projectId: string): void {
    for (const ticket of this.tickets.values()) {
      if (ticket.projectId === projectId) this.removeTicket(ticket.id);
    }
  }

  private removeTicket(ticketId: string): boolean {
    const ticket = this.tickets.get(ticketId);
    if (!ticket) return false;
    this.tickets.delete(ticketId);
    this.projects.recordMutation();
    this.ticketKeys.delete(ticket.ticketKey);
    for (const child of this.tickets.values()) {
      if (child.parentTicketId === ticketId) {
        this.tickets.set(child.id, { ...child, parentTicketId: null });
      }
    }
    for (const comment of this.comments.values()) {
      if (comment.ticketId === ticketId) this.comments.delete(comment.id);
    }
    for (const link of this.links.values()) {
      if (this.hasEndpoint(link, ticketId)) this.links.delete(link.id);
    }
    return true;
  }

  async createComment(
    ticketId: string,
    input: CreateTicketCommentInput,
    createdAt = new Date().toISOString(),
  ): Promise<TicketComment> {
    if (!this.tickets.has(ticketId)) throw ticketNotFound();
    const id = randomUUID();
    checkExternalReference(this.comments.values(), id, input.externalSource, input.externalId);
    const comment = { ...input, id, ticketId, createdAt, updatedAt: createdAt };
    this.comments.set(id, comment);
    this.projects.recordMutation();
    return comment;
  }

  async deleteComment(ticketId: string, commentId: string): Promise<boolean> {
    if (this.comments.get(commentId)?.ticketId !== ticketId) return false;
    this.comments.delete(commentId);
    this.projects.recordMutation();
    return true;
  }

  async createLink(ticketId: string, input: CreateTicketLinkInput): Promise<TicketLinkSummary> {
    checkLinkTarget(ticketId, input.targetTicketId);
    if (!this.tickets.has(ticketId) || !this.tickets.has(input.targetTicketId))
      throw ticketNotFound();
    for (const link of this.links.values()) {
      if (
        link.sourceTicketId === ticketId &&
        link.targetTicketId === input.targetTicketId &&
        link.kind === input.kind
      ) {
        throw duplicateLink();
      }
    }
    const link = {
      ...input,
      id: randomUUID(),
      sourceTicketId: ticketId,
      createdAt: new Date().toISOString(),
    };
    this.links.set(link.id, link);
    this.projects.recordMutation();
    return link;
  }

  async deleteLink(ticketId: string, linkId: string): Promise<boolean> {
    const link = this.links.get(linkId);
    if (!link || !this.hasEndpoint(link, ticketId)) return false;
    this.links.delete(linkId);
    this.projects.recordMutation();
    return true;
  }

  async getProjectTicketCounts(
    projectIds: readonly string[],
  ): Promise<Map<string, ProjectTicketCounts>> {
    const wanted = new Set(projectIds);
    const counts = new Map<string, ProjectTicketCounts>();
    for (const ticket of this.tickets.values()) {
      if (!wanted.has(ticket.projectId)) continue;
      const projectCounts = counts.get(ticket.projectId) ?? projectTicketCountsSchema.parse({});
      projectCounts.total += 1;
      projectCounts[statusCountField[ticket.status]] += 1;
      if (ticket.blocked) projectCounts.blocked += 1;
      counts.set(ticket.projectId, projectCounts);
    }
    return counts;
  }

  async readLinearImportState(input: LinearImportReferences): Promise<LinearImportState> {
    const externalIds = new Set(input.externalIds);
    const externalKeys = new Set(input.externalKeys);
    const commentIds = new Set(input.commentIds);
    const tickets = [...this.tickets.values()].filter(
      (ticket) =>
        ticket.externalSource === 'linear' &&
        ((ticket.externalId !== undefined && externalIds.has(ticket.externalId)) ||
          (ticket.projectId === input.projectId &&
            ticket.externalKey !== undefined &&
            externalKeys.has(ticket.externalKey))),
    );
    const localIds = new Set(
      tickets.filter((ticket) => ticket.projectId === input.projectId).map(({ id }) => id),
    );
    return {
      tickets,
      links: [...this.links.values()].filter(
        (link) =>
          link.kind === 'blocks' &&
          localIds.has(link.sourceTicketId) &&
          localIds.has(link.targetTicketId),
      ),
      commentIds: [...this.comments.values()].flatMap((comment) =>
        comment.externalSource === 'linear' &&
        comment.externalId &&
        commentIds.has(comment.externalId)
          ? [comment.externalId]
          : [],
      ),
    };
  }

  async setImportedParent(ticketId: string, parentTicketId: string): Promise<void> {
    const ticket = this.tickets.get(ticketId);
    if (!ticket) throw ticketNotFound();
    checkParent(ticketId, ticket.projectId, parentTicketId, this.tickets.get(parentTicketId));
    this.tickets.set(ticketId, { ...ticket, parentTicketId });
    this.projects.recordMutation();
  }

  async importComment(
    ticketId: string,
    input: CreateTicketCommentInput,
    createdAt?: string,
  ): Promise<boolean> {
    await this.createComment(ticketId, input, createdAt);
    return true;
  }

  async importBlockingLink(sourceTicketId: string, targetTicketId: string): Promise<boolean> {
    await this.createLink(sourceTicketId, { targetTicketId, kind: 'blocks' });
    return true;
  }

  private hasEndpoint(link: TicketLinkSummary, ticketId: string): boolean {
    return link.sourceTicketId === ticketId || link.targetTicketId === ticketId;
  }
}

interface TicketRow {
  id: string;
  project_id: string;
  ticket_key: string;
  title: string;
  description: string;
  status: TicketSummary['status'];
  blocked: boolean;
  blocked_reason: string | null;
  priority: TicketSummary['priority'];
  labels: string[];
  sort_order: number;
  parent_ticket_id: string | null;
  external_source: string | null;
  external_id: string | null;
  external_key: string | null;
  external_url: string | null;
  created_at: Date;
  updated_at: Date;
  completed_at: Date | null;
}

interface CommentRow {
  id: string;
  ticket_id: string;
  author_label: string;
  body: string;
  external_source: string | null;
  external_id: string | null;
  created_at: Date;
  updated_at: Date;
}

interface LinkRow {
  id: string;
  source_ticket_id: string;
  target_ticket_id: string;
  kind: TicketLinkSummary['kind'];
  created_at: Date;
}

function readTicket(row: TicketRow): TicketSummary {
  return {
    id: row.id,
    projectId: row.project_id,
    ticketKey: row.ticket_key,
    title: row.title,
    description: row.description,
    status: row.status,
    blocked: row.blocked,
    blockedReason: row.blocked_reason,
    priority: row.priority,
    labels: row.labels,
    sortOrder: row.sort_order,
    parentTicketId: row.parent_ticket_id,
    externalSource: row.external_source ?? undefined,
    externalId: row.external_id ?? undefined,
    externalKey: row.external_key ?? undefined,
    externalUrl: row.external_url ?? undefined,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    completedAt: row.completed_at?.toISOString() ?? null,
  };
}

function readComment(row: CommentRow): TicketComment {
  return {
    id: row.id,
    ticketId: row.ticket_id,
    authorLabel: row.author_label,
    body: row.body,
    externalSource: row.external_source ?? undefined,
    externalId: row.external_id ?? undefined,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function readLink(row: LinkRow): TicketLinkSummary {
  return {
    id: row.id,
    sourceTicketId: row.source_ticket_id,
    targetTicketId: row.target_ticket_id,
    kind: row.kind,
    createdAt: row.created_at.toISOString(),
  };
}

function ticketValues(ticket: CreateTicketInput | TicketSummary): unknown[] {
  return [
    ticket.title,
    ticket.description,
    ticket.status,
    ticket.blocked,
    ticket.blockedReason,
    ticket.priority,
    JSON.stringify(ticket.labels),
    ticket.sortOrder,
    ticket.parentTicketId,
    ticket.externalSource ?? null,
    ticket.externalId ?? null,
    ticket.externalKey ?? null,
    ticket.externalUrl ?? null,
  ];
}

async function validatePostgresParent(
  client: PoolClient,
  ticketId: string,
  projectId: string,
  parentTicketId: string | null | undefined,
): Promise<void> {
  if (!parentTicketId) return;
  const result = await client.query<{ projectId: string }>(
    'SELECT project_id AS "projectId" FROM tickets WHERE id = $1 AND project_id = $2 FOR KEY SHARE',
    [parentTicketId, projectId],
  );
  checkParent(ticketId, projectId, parentTicketId, result.rows[0]);
}

export class PostgresTicketStore implements TicketStore {
  constructor(
    private readonly pool: Pool,
    private readonly transactionClient?: PoolClient,
    private readonly lockImportMatches = false,
  ) {}

  async listTickets(
    projectId: string,
    filters: TicketFilters = {},
  ): Promise<TicketSummary[] | null> {
    const result = await this.pool.query<TicketRow | { id: null }>(
      `SELECT t.* FROM projects p LEFT JOIN tickets t ON t.project_id = p.id
         AND ($2::text IS NULL OR t.status = $2)
         AND ($3::boolean IS NULL OR t.blocked = $3)
         AND ($4::text IS NULL OR t.priority = $4)
         AND ($5::text IS NULL OR t.labels ? $5)
         AND ($6::text IS NULL OR strpos(lower(t.ticket_key), lower($6)) > 0
              OR strpos(lower(t.title), lower($6)) > 0
              OR strpos(lower(t.description), lower($6)) > 0
              OR strpos(lower(t.external_key), lower($6)) > 0)
       WHERE p.id = $1
       ORDER BY t.sort_order, t.created_at, t.id`,
      [
        projectId,
        filters.status,
        filters.blocked,
        filters.priority,
        filters.label,
        filters.q || null,
      ],
    );
    if (result.rows.length === 0) return null;
    return result.rows.flatMap((row) => (row.id === null ? [] : [readTicket(row)]));
  }

  async getTicket(ticketId: string): Promise<TicketDetail | null> {
    return inTransaction(
      this.pool,
      async (client) => {
        const {
          rows: [ticket],
        } = await client.query<TicketRow>('SELECT * FROM tickets WHERE id = $1', [ticketId]);
        if (!ticket) return null;
        return this.readDetail(client, ticket);
      },
      'REPEATABLE READ READ ONLY',
    );
  }

  async findTicketByKey(
    ticketKey: string,
  ): Promise<Pick<TicketSummary, 'id' | 'projectId' | 'ticketKey'> | null> {
    const result = await this.pool.query<{ id: string; project_id: string; ticket_key: string }>(
      `SELECT id, project_id, ticket_key
       FROM tickets
       WHERE ticket_key = $1 OR external_key = $1
       ORDER BY (ticket_key = $1) DESC
       LIMIT 1`,
      [ticketKey],
    );
    const row = result.rows[0];
    return row ? { id: row.id, projectId: row.project_id, ticketKey: row.ticket_key } : null;
  }

  private async readDetail(client: PoolClient, ticket: TicketRow): Promise<TicketDetail> {
    const ticketId = ticket.id;
    const comments = await client.query<CommentRow>(
      'SELECT * FROM ticket_comments WHERE ticket_id = $1 ORDER BY created_at, id',
      [ticketId],
    );
    const children = await client.query<TicketRow>(
      'SELECT * FROM tickets WHERE parent_ticket_id = $1 ORDER BY sort_order, created_at, id',
      [ticketId],
    );
    const links = await client.query<LinkRow>(
      'SELECT * FROM ticket_links WHERE source_ticket_id = $1 OR target_ticket_id = $1 ORDER BY created_at, id',
      [ticketId],
    );
    return {
      ...readTicket(ticket),
      comments: comments.rows.map(readComment),
      subTickets: children.rows.map(readTicket),
      links: links.rows.map(readLink),
    };
  }

  async createTicket(
    projectId: string,
    input: CreateTicketInput,
    imported?: ImportedTicketOptions,
  ): Promise<TicketSummary | null> {
    try {
      const create = async (client: PoolClient) => {
        const {
          rows: [project],
        } = await client.query<{ key_prefix: string | null; next_ticket_number: number }>(
          'SELECT key_prefix, next_ticket_number FROM projects WHERE id = $1 FOR NO KEY UPDATE',
          [projectId],
        );
        if (!project) return null;
        const prefix = project.key_prefix ?? deriveProjectKeyPrefix(projectId);
        const id = randomUUID();
        await validatePostgresParent(client, id, projectId, input.parentTicketId);

        // Prefixes can overlap across projects. Claim the first free key and commit the counter with it.
        let number = project.next_ticket_number;
        let key = imported?.preferredKey;
        for (;;) {
          if (!key) {
            while (number < 2_147_483_647 && imported?.reservedKeys.has(`${prefix}-${number}`))
              number += 1;
            key = `${prefix}-${number}`;
            if (number >= 2_147_483_647) nextTicketNumberAfterKey(prefix, number, key);
            number += 1;
          }
          const {
            rows: [ticket],
          } = await client.query<TicketRow>(
            `INSERT INTO tickets (
               id, project_id, ticket_key, title, description, status, blocked, blocked_reason,
               priority, labels, sort_order, parent_ticket_id, external_source, external_id,
               external_key, external_url, created_at, updated_at, completed_at
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13, $14, $15, $16,
                     COALESCE($17, now()), COALESCE($18, $17, now()),
                     CASE WHEN $6 = 'done' THEN COALESCE($19, now()) END)
             ON CONFLICT (ticket_key) DO NOTHING RETURNING *`,
            [
              id,
              projectId,
              key,
              ...ticketValues(input),
              imported?.createdAt,
              imported?.updatedAt,
              imported?.completedAt,
            ],
          );
          if (ticket) {
            await client.query(
              'UPDATE projects SET key_prefix = $2, next_ticket_number = $3 WHERE id = $1',
              [projectId, prefix, nextTicketNumberAfterKey(prefix, number, key)],
            );
            return readTicket(ticket);
          }
          key = undefined;
        }
      };
      return await (this.transactionClient
        ? create(this.transactionClient)
        : inTransaction(this.pool, create));
    } catch (error) {
      if (isPostgresError(error, '23505', 'tickets_external_unique_idx')) throw externalConflict();
      throw error;
    }
  }

  async updateTicket(ticketId: string, input: UpdateTicketInput): Promise<TicketDetail | null> {
    try {
      return await inTransaction(this.pool, async (client) => {
        const {
          rows: [existing],
        } = await client.query<TicketRow>('SELECT * FROM tickets WHERE id = $1 FOR NO KEY UPDATE', [
          ticketId,
        ]);
        if (!existing) return null;
        await validatePostgresParent(client, ticketId, existing.project_id, input.parentTicketId);
        const ticket = readTicket(existing);
        const {
          rows: [updated],
        } = await client.query<TicketRow>(
          `UPDATE tickets SET title = $2, description = $3, status = $4, blocked = $5,
             blocked_reason = $6, priority = $7, labels = $8::jsonb, sort_order = $9,
             parent_ticket_id = $10, external_source = $11, external_id = $12, external_key = $13,
             external_url = $14, updated_at = clock_timestamp(),
             completed_at = CASE WHEN $4 = 'done' THEN COALESCE(completed_at, clock_timestamp()) END
           WHERE id = $1 RETURNING *`,
          [
            ticketId,
            ...ticketValues({ ...ticket, ...input, ...patchExternalFields(ticket, input) }),
          ],
        );
        return this.readDetail(client, updated!);
      });
    } catch (error) {
      if (isPostgresError(error, '23505', 'tickets_external_unique_idx')) throw externalConflict();
      throw error;
    }
  }

  async deleteTicket(ticketId: string): Promise<boolean> {
    const result = await this.pool.query('DELETE FROM tickets WHERE id = $1', [ticketId]);
    return Boolean(result.rowCount);
  }

  async createComment(ticketId: string, input: CreateTicketCommentInput): Promise<TicketComment> {
    try {
      const {
        rows: [comment],
      } = await this.pool.query<CommentRow>(
        `INSERT INTO ticket_comments (id, ticket_id, author_label, body, external_source, external_id)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
        [
          randomUUID(),
          ticketId,
          input.authorLabel,
          input.body,
          input.externalSource ?? null,
          input.externalId ?? null,
        ],
      );
      return readComment(comment!);
    } catch (error) {
      if (isPostgresError(error, '23503')) throw ticketNotFound();
      if (isPostgresError(error, '23505', 'ticket_comments_external_unique_idx'))
        throw externalConflict();
      throw error;
    }
  }

  async importComment(
    ticketId: string,
    input: CreateTicketCommentInput,
    createdAt?: string,
  ): Promise<boolean> {
    const result = await (this.transactionClient ?? this.pool).query(
      `INSERT INTO ticket_comments (id, ticket_id, author_label, body, external_source, external_id,
                                   created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, now()), COALESCE($7, now()))
       ON CONFLICT (external_source, external_id)
         WHERE external_source IS NOT NULL AND external_id IS NOT NULL DO NOTHING`,
      [
        randomUUID(),
        ticketId,
        input.authorLabel,
        input.body,
        input.externalSource,
        input.externalId,
        createdAt,
      ],
    );
    return Boolean(result.rowCount);
  }

  async importBlockingLink(sourceTicketId: string, targetTicketId: string): Promise<boolean> {
    const result = await (this.transactionClient ?? this.pool).query(
      `INSERT INTO ticket_links (id, source_ticket_id, target_ticket_id, kind)
       VALUES ($1, $2, $3, 'blocks')
       ON CONFLICT (source_ticket_id, target_ticket_id, kind) DO NOTHING`,
      [randomUUID(), sourceTicketId, targetTicketId],
    );
    return Boolean(result.rowCount);
  }

  async setImportedParent(ticketId: string, parentTicketId: string): Promise<void> {
    await (this.transactionClient ?? this.pool).query(
      'UPDATE tickets SET parent_ticket_id = $2 WHERE id = $1',
      [ticketId, parentTicketId],
    );
  }

  async readLinearImportState(input: LinearImportReferences): Promise<LinearImportState> {
    const db = this.transactionClient ?? this.pool;
    const { rows: tickets } = await db.query<LinearImportState['tickets'][number]>(
      `SELECT id, project_id AS "projectId", external_id AS "externalId", external_key AS "externalKey"
       FROM tickets
       WHERE external_source = 'linear'
         AND (external_id = ANY($2::text[]) OR (project_id = $1 AND external_key = ANY($3::text[])))
       ORDER BY id ${this.lockImportMatches ? 'FOR SHARE' : ''}`,
      [input.projectId, input.externalIds, input.externalKeys],
    );
    const localIds = tickets
      .filter((ticket) => ticket.projectId === input.projectId)
      .map(({ id }) => id);
    const { rows: links } = await db.query<LinearImportState['links'][number]>(
      `SELECT source_ticket_id AS "sourceTicketId", target_ticket_id AS "targetTicketId"
       FROM ticket_links WHERE kind = 'blocks' AND source_ticket_id = ANY($1::uuid[])
         AND target_ticket_id = ANY($1::uuid[])`,
      [localIds],
    );
    const { rows: comments } = await db.query<{ external_id: string }>(
      "SELECT external_id FROM ticket_comments WHERE external_source = 'linear' AND external_id = ANY($1::text[])",
      [input.commentIds],
    );
    return { tickets, links, commentIds: comments.map(({ external_id }) => external_id) };
  }

  async deleteComment(ticketId: string, commentId: string): Promise<boolean> {
    const result = await this.pool.query(
      'DELETE FROM ticket_comments WHERE ticket_id = $1 AND id = $2',
      [ticketId, commentId],
    );
    return Boolean(result.rowCount);
  }

  async createLink(ticketId: string, input: CreateTicketLinkInput): Promise<TicketLinkSummary> {
    checkLinkTarget(ticketId, input.targetTicketId);
    try {
      const {
        rows: [link],
      } = await this.pool.query<LinkRow>(
        `INSERT INTO ticket_links (id, source_ticket_id, target_ticket_id, kind)
         VALUES ($1, $2, $3, $4) RETURNING *`,
        [randomUUID(), ticketId, input.targetTicketId, input.kind],
      );
      return readLink(link!);
    } catch (error) {
      if (isPostgresError(error, '23503')) throw ticketNotFound();
      if (
        isPostgresError(error, '23505', 'ticket_links_source_ticket_id_target_ticket_id_kind_key')
      ) {
        throw duplicateLink();
      }
      throw error;
    }
  }

  async deleteLink(ticketId: string, linkId: string): Promise<boolean> {
    const result = await this.pool.query(
      'DELETE FROM ticket_links WHERE id = $2 AND (source_ticket_id = $1 OR target_ticket_id = $1)',
      [ticketId, linkId],
    );
    return Boolean(result.rowCount);
  }

  async getProjectTicketCounts(
    projectIds: readonly string[],
  ): Promise<Map<string, ProjectTicketCounts>> {
    const counts = new Map<string, ProjectTicketCounts>();
    if (projectIds.length === 0) return counts;

    const result = await this.pool.query<{
      project_id: string;
      status: TicketStatus;
      total: string;
      blocked: string;
    }>(
      `SELECT project_id, status, count(*) AS total, count(*) FILTER (WHERE blocked) AS blocked
       FROM tickets WHERE project_id = ANY($1::text[])
       GROUP BY project_id, status`,
      [projectIds],
    );
    for (const row of result.rows) {
      const projectCounts = counts.get(row.project_id) ?? projectTicketCountsSchema.parse({});
      projectCounts[statusCountField[row.status]] = Number(row.total);
      projectCounts.total += Number(row.total);
      projectCounts.blocked += Number(row.blocked);
      counts.set(row.project_id, projectCounts);
    }
    return counts;
  }
}
