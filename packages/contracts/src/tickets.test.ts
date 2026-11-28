import { describe, expect, it } from 'vitest';

import {
  createTicketCommentInputSchema,
  createTicketInputSchema,
  createTicketLinkInputSchema,
  ticketDetailResponseSchema,
  ticketFiltersSchema,
  updateTicketInputSchema,
} from './index.js';

const ticketId = 'fa018c96-9cb0-42b8-8236-497d752341c3';
const timestamp = '2026-11-28T12:00:00.000Z';

describe('Ticket contracts', () => {
  it('defaults creation fields and keeps patches partial', () => {
    expect(createTicketInputSchema.parse({ title: '  Ship it  ' })).toEqual({
      title: 'Ship it',
      description: '',
      status: 'backlog',
      blocked: false,
      blockedReason: null,
      priority: 'medium',
      labels: [],
      sortOrder: 0,
      parentTicketId: null,
    });
    expect(updateTicketInputSchema.parse({ blockedReason: null, sortOrder: 1.5 })).toEqual({
      blockedReason: null,
      sortOrder: 1.5,
    });
    expect(updateTicketInputSchema.parse({})).toEqual({});
    expect(updateTicketInputSchema.safeParse({ projectId: 'other' }).success).toBe(false);
    expect(createTicketInputSchema.safeParse({ title: '  ' }).success).toBe(false);
    expect(
      createTicketInputSchema.safeParse({ title: 'Task', parentTicketId: 'bad' }).success,
    ).toBe(false);
    expect(
      createTicketInputSchema.safeParse({ title: 'Task', externalUrl: 'javascript:alert(0)' })
        .success,
    ).toBe(false);
  });

  it('validates filters, comment bodies, and links', () => {
    expect(
      ticketFiltersSchema.parse({ status: 'in_progress', blocked: 'false', label: 'ops', q: '%_' }),
    ).toEqual({
      status: 'in_progress',
      blocked: false,
      label: 'ops',
      q: '%_',
    });
    expect(ticketFiltersSchema.safeParse({ blocked: '1' }).success).toBe(false);
    expect(ticketFiltersSchema.safeParse({ priority: 'unplanned' }).success).toBe(false);
    expect(
      createTicketCommentInputSchema.safeParse({ authorLabel: 'Owner', body: ' \n ' }).success,
    ).toBe(false);
    expect(
      createTicketLinkInputSchema.parse({ targetTicketId: ticketId.toUpperCase(), kind: 'blocks' }),
    ).toEqual({
      targetTicketId: ticketId,
      kind: 'blocks',
    });
    expect(
      createTicketLinkInputSchema.safeParse({ targetTicketId: ticketId, kind: 'blocked_by' })
        .success,
    ).toBe(false);
  });

  it('validates ticket detail and rejects invalid completion timestamps', () => {
    const ticket = {
      ...createTicketInputSchema.parse({ title: 'Ship it' }),
      id: ticketId,
      projectId: 'new-idea',
      ticketKey: 'NI-1',
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
      comments: [
        {
          id: ticketId,
          ticketId,
          authorLabel: 'Owner',
          body: 'Done',
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      ],
      subTickets: [],
      links: [],
    };
    expect(ticketDetailResponseSchema.parse({ ticket })).toEqual({ ticket });
    expect(
      ticketDetailResponseSchema.safeParse({ ticket: { ...ticket, completedAt: 'today' } }).success,
    ).toBe(false);
  });
});
