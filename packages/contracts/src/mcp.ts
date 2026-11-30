import { z } from 'zod';

import { createProjectInputSchema, projectIdSchema, updateProjectInputSchema } from './projects.js';
import { RUNS_LIST_MAX_LIMIT, runStatusSchema } from './runs.js';
import {
  createTicketInputSchema,
  ticketLinkKindSchema,
  ticketPrioritySchema,
  ticketStatusSchema,
  updateTicketInputSchema,
} from './tickets.js';

/**
 * Input schemas for the Sonoran Hub MCP connector tools.
 *
 * Tool arguments arrive as JSON values from an MCP client (booleans and numbers stay typed),
 * so these schemas differ from the HTTP query-string schemas while reusing the same field rules.
 */

export const MCP_TICKET_REFERENCE_PATTERN = /^[A-Z][A-Z0-9]{1,9}-[1-9][0-9]*$/;

export const mcpTicketReferenceSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .describe('Ticket UUID, or its ticket key such as HUB-12');

const projectIdField = projectIdSchema.describe('Project ID slug, such as sonoran-hub');

export const mcpToolInputSchemas = {
  list_projects: z.strictObject({
    includeArchived: z.boolean().optional().describe('Include archived projects (default false)'),
  }),
  get_project: z.strictObject({ projectId: projectIdField }),
  create_project: createProjectInputSchema,
  update_project: z.strictObject({
    projectId: projectIdField,
    changes: updateProjectInputSchema.describe('Only the fields to change'),
  }),
  list_tickets: z.strictObject({
    projectId: projectIdField,
    status: ticketStatusSchema.optional(),
    blocked: z.boolean().optional(),
    priority: ticketPrioritySchema.optional(),
    label: z.string().trim().min(1).max(100).optional(),
    query: z
      .string()
      .trim()
      .max(200)
      .optional()
      .describe('Text matched against ticket key, title and description'),
  }),
  get_ticket: z.strictObject({ ticket: mcpTicketReferenceSchema }),
  create_ticket: createTicketInputSchema.extend({ projectId: projectIdField }),
  update_ticket: z.strictObject({
    ticket: mcpTicketReferenceSchema,
    changes: updateTicketInputSchema.describe('Only the fields to change'),
  }),
  add_ticket_comment: z.strictObject({
    ticket: mcpTicketReferenceSchema,
    body: z
      .string()
      .max(50_000)
      .refine((value) => value.trim().length > 0, 'body must not be empty'),
  }),
  link_tickets: z.strictObject({
    ticket: mcpTicketReferenceSchema.describe('Source ticket UUID or key'),
    target: mcpTicketReferenceSchema.describe('Target ticket UUID or key'),
    kind: ticketLinkKindSchema.describe('blocks: the source blocks the target'),
  }),
  list_runs: z.strictObject({
    projectId: projectIdField.optional(),
    ticket: mcpTicketReferenceSchema.optional(),
    status: runStatusSchema.optional(),
    limit: z.int().min(1).max(RUNS_LIST_MAX_LIMIT).optional(),
  }),
  get_capacity: z.strictObject({}),
  list_machines: z.strictObject({}),
} as const;

export type McpToolName = keyof typeof mcpToolInputSchemas;
export type McpToolInputs = {
  [K in McpToolName]: z.output<(typeof mcpToolInputSchemas)[K]>;
};

export const mcpToolNames = Object.keys(mcpToolInputSchemas) as McpToolName[];

export function isMcpToolName(value: unknown): value is McpToolName {
  return typeof value === 'string' && Object.hasOwn(mcpToolInputSchemas, value);
}

/** JSON Schema (input side) for an MCP tool, suitable for `tools/list`. */
export function mcpToolInputJsonSchema(name: McpToolName): Record<string, unknown> {
  const schema = z.toJSONSchema(mcpToolInputSchemas[name], {
    io: 'input',
    unrepresentable: 'any',
  }) as Record<string, unknown>;
  delete schema.$schema;
  return schema;
}
