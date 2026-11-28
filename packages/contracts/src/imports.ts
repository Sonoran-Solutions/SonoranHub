import { z } from 'zod';

import { projectDisplayNameSchema, projectIdSchema, projectKeyPrefixSchema } from './projects.js';
import { ticketPrioritySchema, ticketStatusSchema } from './tickets.js';

export const LINEAR_CSV_MAX_BYTES = 5 * 1024 * 1024;

const count = z.int().nonnegative();
const mappedStatus = z.union([ticketStatusSchema, z.literal('skip')]);
const nullableText = z.string().nullable();
const apiKey = z.string().trim().max(2048).optional();

export const linearStatusMappingEntrySchema = z.strictObject({
  sourceState: z.string(),
  targetStatus: mappedStatus,
  markBlocked: z.boolean(),
  count,
});

export const linearProjectOptionSchema = z.strictObject({
  externalId: z.string(),
  name: z.string(),
  slugId: z.string(),
  description: nullableText,
  state: nullableText,
  url: nullableText,
  issueCount: count.nullable(),
});

export const linearProjectsListRequestSchema = z.strictObject({ apiKey });

export const linearProjectsListResponseSchema = z.strictObject({
  projects: z.array(linearProjectOptionSchema),
  hasServerApiKey: z.boolean(),
});

const targetFields = {
  targetProjectId: projectIdSchema.optional(),
  targetProjectName: projectDisplayNameSchema.trim().min(1).optional(),
  targetProjectKeyPrefix: projectKeyPrefixSchema.optional(),
  statusMapping: z
    .record(
      z.string().min(1),
      z.strictObject({ targetStatus: mappedStatus, markBlocked: z.boolean().optional() }),
    )
    .optional(),
};

export const linearApiPreviewRequestSchema = z.strictObject({
  ...targetFields,
  apiKey,
  linearProjectId: z.string().trim().min(1).max(255),
});

export const linearCsvPreviewRequestSchema = z.strictObject({
  ...targetFields,
  csvText: z
    .string()
    .max(LINEAR_CSV_MAX_BYTES)
    .refine(
      (value) => new TextEncoder().encode(value).byteLength <= LINEAR_CSV_MAX_BYTES,
      'CSV must be at most 5 MiB',
    ),
});

export const importPreviewItemSchema = z.strictObject({
  externalId: z.string(),
  externalKey: nullableText,
  externalUrl: nullableText,
  title: z.string(),
  sourceState: z.string(),
  mappedStatus,
  blocked: z.boolean(),
  priority: ticketPrioritySchema,
  labels: z.array(z.string()),
  parentExternalId: nullableText,
  commentCount: count,
  blockingCount: count,
  action: z.enum(['create', 'skip_duplicate', 'skip_state']),
});

export const importPreviewResponseSchema = z.strictObject({
  source: z.enum(['linear_api', 'linear_csv']),
  targetProject: z.strictObject({
    mode: z.enum(['create', 'existing']),
    id: projectIdSchema,
    name: projectDisplayNameSchema,
    keyPrefix: projectKeyPrefixSchema,
    externalId: nullableText,
    externalUrl: nullableText,
  }),
  statusMappings: z.array(linearStatusMappingEntrySchema),
  counts: z.strictObject({
    totalSource: count,
    toCreate: count,
    toSkipDuplicate: count,
    toSkipState: count,
    commentsToCreate: count,
    linksToCreate: count,
  }),
  warnings: z.array(z.string()),
  items: z.array(importPreviewItemSchema),
});

export const linearCommitRequestSchema = z.discriminatedUnion('source', [
  linearApiPreviewRequestSchema.extend({ source: z.literal('linear_api') }),
  linearCsvPreviewRequestSchema.extend({ source: z.literal('linear_csv') }),
]);

export const importCommitResponseSchema = z.strictObject({
  projectId: projectIdSchema,
  projectCreated: z.boolean(),
  createdTickets: count,
  skippedDuplicateTickets: count,
  skippedStateTickets: count,
  createdComments: count,
  skippedDuplicateComments: count,
  createdLinks: count,
  warnings: z.array(z.string()),
});

export type LinearStatusMappingEntry = z.infer<typeof linearStatusMappingEntrySchema>;
export type LinearProjectOption = z.infer<typeof linearProjectOptionSchema>;
export type LinearProjectsListRequest = z.infer<typeof linearProjectsListRequestSchema>;
export type LinearProjectsListResponse = z.infer<typeof linearProjectsListResponseSchema>;
export type LinearApiPreviewRequest = z.infer<typeof linearApiPreviewRequestSchema>;
export type LinearCsvPreviewRequest = z.infer<typeof linearCsvPreviewRequestSchema>;
export type ImportPreviewItem = z.infer<typeof importPreviewItemSchema>;
export type ImportPreviewResponse = z.infer<typeof importPreviewResponseSchema>;
export type LinearCommitRequest = z.infer<typeof linearCommitRequestSchema>;
export type ImportCommitResponse = z.infer<typeof importCommitResponseSchema>;
