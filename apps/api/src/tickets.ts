import {
  createTicketCommentInputSchema,
  createTicketInputSchema,
  createTicketLinkInputSchema,
  projectIdSchema,
  ticketCommentSchema,
  ticketDetailResponseSchema,
  ticketFiltersSchema,
  ticketIdSchema,
  ticketLinkSummarySchema,
  ticketsResponseSchema,
  updateTicketInputSchema,
} from '@sonoran-hub/contracts';
import type { FastifyInstance } from 'fastify';

import { parseRequest, ResourceError } from './resourceErrors.js';
import type { TicketStore } from './ticketStore.js';

type ProjectParams = { Params: { projectId: string } };
type TicketParams = { Params: { ticketId: string } };

function projectNotFound(): ResourceError {
  return new ResourceError(404, 'project_not_found', 'Project was not found');
}

function ticketNotFound(): ResourceError {
  return new ResourceError(404, 'ticket_not_found', 'Ticket was not found');
}

function readTicketId(value: string): string {
  return parseRequest(ticketIdSchema, value, 'invalid_id');
}

export function registerTicketRoutes(app: FastifyInstance, store?: TicketStore): void {
  app.get<ProjectParams>('/api/projects/:projectId/tickets', async (request) => {
    const projectId = parseRequest(projectIdSchema, request.params.projectId, 'invalid_id');
    const filters = parseRequest(ticketFiltersSchema, request.query, 'invalid_query');
    const tickets = await store?.listTickets(projectId, filters);
    if (!tickets) throw projectNotFound();
    return ticketsResponseSchema.parse({ tickets });
  });

  app.post<ProjectParams>('/api/projects/:projectId/tickets', async (request, reply) => {
    const projectId = parseRequest(projectIdSchema, request.params.projectId, 'invalid_id');
    const input = parseRequest(createTicketInputSchema, request.body, 'invalid_body');
    const ticket = await store?.createTicket(projectId, input);
    if (!ticket) throw projectNotFound();
    return reply.code(201).send(
      ticketDetailResponseSchema.parse({
        ticket: { ...ticket, comments: [], subTickets: [], links: [] },
      }),
    );
  });

  app.get<TicketParams>('/api/tickets/:ticketId', async (request) => {
    const ticket = await store?.getTicket(readTicketId(request.params.ticketId));
    if (!ticket) throw ticketNotFound();
    return ticketDetailResponseSchema.parse({ ticket });
  });

  app.patch<TicketParams>('/api/tickets/:ticketId', async (request) => {
    const ticketId = readTicketId(request.params.ticketId);
    const input = parseRequest(updateTicketInputSchema, request.body, 'invalid_body');
    const ticket = await store?.updateTicket(ticketId, input);
    if (!ticket) throw ticketNotFound();
    return ticketDetailResponseSchema.parse({ ticket });
  });

  app.delete<TicketParams>('/api/tickets/:ticketId', async (request, reply) => {
    const ticketId = readTicketId(request.params.ticketId);
    if (!(await store?.deleteTicket(ticketId))) throw ticketNotFound();
    return reply.code(204).send();
  });

  app.post<TicketParams>('/api/tickets/:ticketId/comments', async (request, reply) => {
    const ticketId = readTicketId(request.params.ticketId);
    const input = parseRequest(createTicketCommentInputSchema, request.body, 'invalid_body');
    if (!store) throw ticketNotFound();
    const comment = await store.createComment(ticketId, input);
    return reply.code(201).send({ comment: ticketCommentSchema.parse(comment) });
  });

  app.delete<{ Params: { ticketId: string; commentId: string } }>(
    '/api/tickets/:ticketId/comments/:commentId',
    async (request, reply) => {
      const ticketId = readTicketId(request.params.ticketId);
      const commentId = readTicketId(request.params.commentId);
      if (!(await store?.deleteComment(ticketId, commentId))) {
        throw new ResourceError(404, 'ticket_comment_not_found', 'Ticket comment was not found');
      }
      return reply.code(204).send();
    },
  );

  app.post<TicketParams>('/api/tickets/:ticketId/links', async (request, reply) => {
    const ticketId = readTicketId(request.params.ticketId);
    const input = parseRequest(createTicketLinkInputSchema, request.body, 'invalid_body');
    if (!store) throw ticketNotFound();
    const link = await store.createLink(ticketId, input);
    return reply.code(201).send({ link: ticketLinkSummarySchema.parse(link) });
  });

  app.delete<{ Params: { ticketId: string; linkId: string } }>(
    '/api/tickets/:ticketId/links/:linkId',
    async (request, reply) => {
      const ticketId = readTicketId(request.params.ticketId);
      const linkId = readTicketId(request.params.linkId);
      if (!(await store?.deleteLink(ticketId, linkId))) {
        throw new ResourceError(404, 'ticket_link_not_found', 'Ticket link was not found');
      }
      return reply.code(204).send();
    },
  );
}
