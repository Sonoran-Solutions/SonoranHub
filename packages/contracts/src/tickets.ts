import { z } from 'zod';

import { projectIdSchema } from './projects.js';

export const ticketIdSchema = z.uuid().transform((id) => id.toLowerCase());
export const ticketStatusSchema = z.enum(['backlog', 'ready', 'in_progress', 'review', 'done']);
export const ticketPrioritySchema = z.enum(['urgent', 'high', 'medium', 'low', 'none']);
export const ticketLinkKindSchema = z.enum(['blocks', 'relates_to']);

const labelSchema = z.string().trim().min(1).max(100);
const externalFields = {
  externalSource: z.string().trim().min(1).max(100),
  externalId: z.string().trim().min(1).max(255),
};
const ticketExternalFields = {
  ...externalFields,
  externalKey: z.string().trim().min(1).max(255),
  externalUrl: z.url({ protocol: /^https?$/ }).max(2048),
};
const ticketFields = {
  title: z.string().trim().min(1).max(300),
  description: z.string().max(50_000),
  status: ticketStatusSchema,
  blocked: z.boolean(),
  blockedReason: z.string().trim().min(1).max(2_000).nullable(),
  priority: ticketPrioritySchema,
  labels: z.array(labelSchema).max(50),
  sortOrder: z.number(),
  parentTicketId: ticketIdSchema.nullable(),
};
const ticketInputSchema = z.strictObject({
  ...ticketFields,
  externalSource: ticketExternalFields.externalSource.nullish(),
  externalId: ticketExternalFields.externalId.nullish(),
  externalKey: ticketExternalFields.externalKey.nullish(),
  externalUrl: ticketExternalFields.externalUrl.nullish(),
});

export const createTicketInputSchema = ticketInputSchema.extend({
  description: ticketFields.description.default(''),
  status: ticketStatusSchema.default('backlog'),
  blocked: ticketFields.blocked.default(false),
  blockedReason: ticketFields.blockedReason.default(null),
  priority: ticketPrioritySchema.default('medium'),
  labels: ticketFields.labels.default([]),
  sortOrder: ticketFields.sortOrder.default(0),
  parentTicketId: ticketFields.parentTicketId.default(null),
});

export const updateTicketInputSchema = ticketInputSchema.partial();

export const ticketSummarySchema = z.strictObject({
  ...ticketFields,
  id: ticketIdSchema,
  projectId: projectIdSchema,
  ticketKey: z.string().regex(/^[A-Z][A-Z0-9]{1,9}-[1-9][0-9]*$/),
  externalSource: ticketExternalFields.externalSource.optional(),
  externalId: ticketExternalFields.externalId.optional(),
  externalKey: ticketExternalFields.externalKey.optional(),
  externalUrl: ticketExternalFields.externalUrl.optional(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  completedAt: z.iso.datetime().nullable(),
});

const commentFields = {
  authorLabel: z.string().trim().min(1).max(100),
  body: z
    .string()
    .max(50_000)
    .refine((value) => value.trim().length > 0, 'body must not be empty'),
};

export const createTicketCommentInputSchema = z.strictObject({
  ...commentFields,
  externalSource: externalFields.externalSource.optional(),
  externalId: externalFields.externalId.optional(),
});

export const ticketCommentSchema = createTicketCommentInputSchema.extend({
  id: ticketIdSchema,
  ticketId: ticketIdSchema,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

export const createTicketLinkInputSchema = z.strictObject({
  targetTicketId: ticketIdSchema,
  kind: ticketLinkKindSchema,
});

export const ticketLinkSummarySchema = createTicketLinkInputSchema.extend({
  id: ticketIdSchema,
  sourceTicketId: ticketIdSchema,
  createdAt: z.iso.datetime(),
});

export const ticketDetailSchema = ticketSummarySchema.extend({
  comments: z.array(ticketCommentSchema),
  subTickets: z.array(ticketSummarySchema),
  links: z.array(ticketLinkSummarySchema),
});

export const ticketFiltersSchema = z.strictObject({
  status: ticketStatusSchema.optional(),
  blocked: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
  priority: ticketPrioritySchema.optional(),
  label: labelSchema.optional(),
  q: z.string().trim().max(200).optional(),
});

export const ticketsResponseSchema = z.strictObject({ tickets: z.array(ticketSummarySchema) });
export const ticketDetailResponseSchema = z.strictObject({ ticket: ticketDetailSchema });

export type TicketStatus = z.infer<typeof ticketStatusSchema>;
export type TicketPriority = z.infer<typeof ticketPrioritySchema>;
export type TicketLinkKind = z.infer<typeof ticketLinkKindSchema>;
export type TicketSummary = z.infer<typeof ticketSummarySchema>;
export type TicketComment = z.infer<typeof ticketCommentSchema>;
export type TicketLinkSummary = z.infer<typeof ticketLinkSummarySchema>;
export type TicketDetail = z.infer<typeof ticketDetailSchema>;
export type CreateTicketInput = z.infer<typeof createTicketInputSchema>;
export type UpdateTicketInput = z.infer<typeof updateTicketInputSchema>;
export type CreateTicketCommentInput = z.infer<typeof createTicketCommentInputSchema>;
export type CreateTicketLinkInput = z.infer<typeof createTicketLinkInputSchema>;
export type TicketFilters = z.infer<typeof ticketFiltersSchema>;
export type TicketsResponse = z.infer<typeof ticketsResponseSchema>;
export type TicketDetailResponse = z.infer<typeof ticketDetailResponseSchema>;
