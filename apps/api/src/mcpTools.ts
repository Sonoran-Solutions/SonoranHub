import {
  MCP_TICKET_REFERENCE_PATTERN,
  isMcpToolName,
  mcpToolInputJsonSchema,
  mcpToolInputSchemas,
  mcpToolNames,
  projectDetailResponseSchema,
  projectsResponseSchema,
  ticketCommentSchema,
  ticketDetailResponseSchema,
  ticketIdSchema,
  ticketLinkSummarySchema,
  ticketsResponseSchema,
  type McpToolInputs,
  type McpToolName,
} from '@sonoran-hub/contracts';

import type { ProjectService } from './projects.js';
import { parseRequest, ResourceError } from './resourceErrors.js';
import type { RunListFilter } from './runStore.js';
import type { TicketStore } from './ticketStore.js';

/** Author label recorded on ticket comments written through the connector. */
export const MCP_COMMENT_AUTHOR_LABEL = 'Claude';

export interface McpToolContext {
  readonly projectService?: ProjectService;
  readonly ticketStore?: TicketStore;
  readonly listMachines: () => Promise<unknown>;
  readonly listRuns: (filter: RunListFilter) => Promise<unknown>;
  readonly loadCapacity: () => Promise<unknown>;
  readonly logError?: (error: unknown, toolName: McpToolName) => void;
}

export interface McpToolDescriptor {
  readonly name: McpToolName;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations: {
    readonly title: string;
    readonly readOnlyHint: boolean;
    readonly destructiveHint: boolean;
    readonly idempotentHint: boolean;
    readonly openWorldHint: boolean;
  };
}

export interface McpToolResult {
  readonly content: readonly { readonly type: 'text'; readonly text: string }[];
  readonly structuredContent?: Record<string, unknown>;
  readonly isError?: boolean;
}

interface ToolMetadata {
  readonly title: string;
  readonly description: string;
  readonly readOnly: boolean;
  readonly idempotent: boolean;
}

const toolMetadata: Record<McpToolName, ToolMetadata> = {
  list_projects: {
    title: 'List projects',
    description:
      'List Sonoran Hub projects with status, ticket counts and GitHub attention summaries. Archived projects are hidden unless includeArchived is true.',
    readOnly: true,
    idempotent: true,
  },
  get_project: {
    title: 'Get project',
    description: 'Get one Sonoran Hub project with its repositories and ticket counts.',
    readOnly: true,
    idempotent: true,
  },
  create_project: {
    title: 'Create project',
    description:
      'Create a Sonoran Hub project. The id is a lowercase slug such as my-game. Status defaults to active.',
    readOnly: false,
    idempotent: false,
  },
  update_project: {
    title: 'Update project',
    description:
      'Change fields on a Sonoran Hub project, such as its name, description, status or repositories. Send only the fields to change.',
    readOnly: false,
    idempotent: true,
  },
  list_tickets: {
    title: 'List tickets',
    description:
      'List tickets in a Sonoran Hub project, optionally filtered by status, priority, label, blocked state or a text query.',
    readOnly: true,
    idempotent: true,
  },
  get_ticket: {
    title: 'Get ticket',
    description:
      'Get one ticket by UUID or ticket key (such as HUB-12), with its comments, sub-tickets and links.',
    readOnly: true,
    idempotent: true,
  },
  create_ticket: {
    title: 'Create ticket',
    description:
      'Create a ticket in a Sonoran Hub project. Status defaults to backlog and priority to medium.',
    readOnly: false,
    idempotent: false,
  },
  update_ticket: {
    title: 'Update ticket',
    description:
      'Change fields on a ticket, such as status, priority, labels, blocked state or description. Send only the fields to change.',
    readOnly: false,
    idempotent: true,
  },
  add_ticket_comment: {
    title: 'Comment on ticket',
    description: `Add a comment to a ticket. The comment is labeled as written by ${MCP_COMMENT_AUTHOR_LABEL}.`,
    readOnly: false,
    idempotent: false,
  },
  link_tickets: {
    title: 'Link tickets',
    description:
      'Link two tickets. Use kind blocks when the first ticket blocks the target, or relates_to for a loose relation.',
    readOnly: false,
    idempotent: false,
  },
  list_runs: {
    title: 'List agent runs',
    description:
      'List recent AI agent runs reported by Sonoran Agents, optionally filtered by project, ticket or status.',
    readOnly: true,
    idempotent: true,
  },
  get_capacity: {
    title: 'Get AI capacity',
    description:
      'Get the latest AI provider capacity snapshots: remaining quota, balances, reset windows and provider health.',
    readOnly: true,
    idempotent: true,
  },
  list_machines: {
    title: 'List machines',
    description:
      'List development machines connected through Sonoran Agent with their connection status and telemetry. Read-only.',
    readOnly: true,
    idempotent: true,
  },
};

export function listMcpTools(): McpToolDescriptor[] {
  return mcpToolNames.map((name) => {
    const meta = toolMetadata[name];
    return {
      name,
      title: meta.title,
      description: meta.description,
      inputSchema: mcpToolInputJsonSchema(name),
      annotations: {
        title: meta.title,
        readOnlyHint: meta.readOnly,
        destructiveHint: false,
        idempotentHint: meta.idempotent,
        openWorldHint: false,
      },
    };
  });
}

export class UnknownMcpToolError extends Error {
  constructor(readonly toolName: string) {
    super(`Unknown tool: ${toolName}`);
  }
}

export async function callMcpTool(
  name: unknown,
  args: unknown,
  context: McpToolContext,
): Promise<McpToolResult> {
  if (!isMcpToolName(name)) {
    throw new UnknownMcpToolError(typeof name === 'string' ? name.slice(0, 100) : String(name));
  }
  try {
    const result = await runTool(name, args ?? {}, context);
    const structured = isRecord(result) ? result : { result };
    return {
      content: [{ type: 'text', text: JSON.stringify(result) }],
      structuredContent: structured,
    };
  } catch (error) {
    if (error instanceof ResourceError) {
      return toolError(`${error.message} (${error.code})`);
    }
    context.logError?.(error, name);
    return toolError('Sonoran Hub could not complete that request. Try again shortly.');
  }
}

function toolError(message: string): McpToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function runTool<K extends McpToolName>(
  name: K,
  args: unknown,
  context: McpToolContext,
): Promise<unknown> {
  const input = parseRequest<unknown>(mcpToolInputSchemas[name], args, 'invalid_body');
  const handler = toolHandlers[name] as ToolHandler<K>;
  return handler(input as McpToolInputs[K], context);
}

type ToolHandler<K extends McpToolName> = (
  input: McpToolInputs[K],
  context: McpToolContext,
) => Promise<unknown>;

const toolHandlers: { [K in McpToolName]: ToolHandler<K> } = {
  async list_projects(input, context) {
    const service = context.projectService;
    return projectsResponseSchema.parse(
      service
        ? await service.list(input.includeArchived ?? false, ticketStoreOf(context))
        : {
            projects: [],
            sourceHealth: { configured: false, available: false },
            generatedAt: new Date().toISOString(),
          },
    );
  },

  async get_project(input, context) {
    const response = await context.projectService?.get(input.projectId, ticketStoreOf(context));
    if (!response) throw projectNotFound();
    return projectDetailResponseSchema.parse(response);
  },

  async create_project(input, context) {
    const service = context.projectService;
    if (!service) throw projectsUnavailable();
    return projectDetailResponseSchema.parse(
      await service.createProject(input, ticketStoreOf(context)),
    );
  },

  async update_project(input, context) {
    const response = await context.projectService?.updateProject(
      input.projectId,
      input.changes,
      ticketStoreOf(context),
    );
    if (!response) throw projectNotFound();
    return projectDetailResponseSchema.parse(response);
  },

  async list_tickets(input, context) {
    const tickets = await ticketStoreOf(context)?.listTickets(input.projectId, {
      status: input.status,
      blocked: input.blocked,
      priority: input.priority,
      label: input.label,
      q: input.query || undefined,
    });
    if (!tickets) throw projectNotFound();
    return ticketsResponseSchema.parse({ tickets });
  },

  async get_ticket(input, context) {
    const store = requireTicketStore(context);
    const ticket = await store.getTicket(await resolveTicketId(input.ticket, context));
    if (!ticket) throw ticketNotFound();
    return ticketDetailResponseSchema.parse({ ticket });
  },

  async create_ticket(input, context) {
    const { projectId, ...ticketInput } = input;
    const ticket = await ticketStoreOf(context)?.createTicket(projectId, ticketInput);
    if (!ticket) throw projectNotFound();
    return ticketDetailResponseSchema.parse({
      ticket: { ...ticket, comments: [], subTickets: [], links: [] },
    });
  },

  async update_ticket(input, context) {
    const store = requireTicketStore(context);
    const ticket = await store.updateTicket(
      await resolveTicketId(input.ticket, context),
      input.changes,
    );
    if (!ticket) throw ticketNotFound();
    return ticketDetailResponseSchema.parse({ ticket });
  },

  async add_ticket_comment(input, context) {
    const store = requireTicketStore(context);
    const comment = await store.createComment(await resolveTicketId(input.ticket, context), {
      authorLabel: MCP_COMMENT_AUTHOR_LABEL,
      body: input.body,
    });
    return { comment: ticketCommentSchema.parse(comment) };
  },

  async link_tickets(input, context) {
    const store = requireTicketStore(context);
    const sourceTicketId = await resolveTicketId(input.ticket, context);
    const targetTicketId = await resolveTicketId(input.target, context);
    const link = await store.createLink(sourceTicketId, { targetTicketId, kind: input.kind });
    return { link: ticketLinkSummarySchema.parse(link) };
  },

  async list_runs(input, context) {
    const filter: RunListFilter = {
      projectId: input.projectId,
      ticketId: input.ticket ? await resolveTicketId(input.ticket, context) : undefined,
      status: input.status,
      limit: input.limit,
    };
    return context.listRuns(filter);
  },

  async get_capacity(_input, context) {
    return context.loadCapacity();
  },

  async list_machines(_input, context) {
    return context.listMachines();
  },
};

function ticketStoreOf(context: McpToolContext): TicketStore | undefined {
  return context.ticketStore ?? context.projectService?.ticketStore;
}

function requireTicketStore(context: McpToolContext): TicketStore {
  const store = ticketStoreOf(context);
  if (!store) throw ticketNotFound();
  return store;
}

/**
 * Resolve a ticket UUID or ticket key (such as HUB-12) to the ticket UUID.
 * Keys are looked up project by project, starting with projects whose key prefix matches.
 */
export async function resolveTicketId(reference: string, context: McpToolContext): Promise<string> {
  const asId = ticketIdSchema.safeParse(reference);
  if (asId.success) return asId.data;

  const key = reference.trim().toUpperCase();
  if (!MCP_TICKET_REFERENCE_PATTERN.test(key)) {
    throw new ResourceError(
      400,
      'invalid_ticket_reference',
      'Ticket must be a UUID or a ticket key such as HUB-12',
    );
  }
  const store = ticketStoreOf(context);
  const projectStore = context.projectService?.store;
  if (!store || !projectStore) throw ticketNotFound();

  const prefix = key.slice(0, key.lastIndexOf('-'));
  const projects = [...(await projectStore.listProjects({ configuredOnly: false }))].sort(
    (left, right) => Number(right.keyPrefix === prefix) - Number(left.keyPrefix === prefix),
  );
  for (const project of projects) {
    const tickets = await store.listTickets(project.id, { q: key });
    const match = tickets?.find((ticket) => ticket.ticketKey === key);
    if (match) return match.id;
  }
  throw ticketNotFound();
}

function projectNotFound(): ResourceError {
  return new ResourceError(404, 'project_not_found', 'Project was not found');
}

function ticketNotFound(): ResourceError {
  return new ResourceError(404, 'ticket_not_found', 'Ticket was not found');
}

function projectsUnavailable(): ResourceError {
  return new ResourceError(503, 'projects_unavailable', 'Project data is unavailable');
}
