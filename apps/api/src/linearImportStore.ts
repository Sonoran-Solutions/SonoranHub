import type { Pool } from 'pg';

import {
  createProjectInputSchema,
  createTicketCommentInputSchema,
  createTicketInputSchema,
  type CreateProjectInput,
  type CreateTicketCommentInput,
  type CreateTicketInput,
  type ImportCommitResponse,
  type ImportPreviewItem,
  type ImportPreviewResponse,
  type LinearCommitRequest,
  type LinearStatusMappingEntry,
} from '@sonoran-hub/contracts';

import { linearTicketKey, type ImportBundle, type ImportReference } from './linearImport.js';
import { inTransaction } from './postgres.js';
import { InMemoryProjectStore, PostgresProjectStore, type ProjectStore } from './projectStore.js';
import { parseRequest, ResourceError } from './resourceErrors.js';
import { deriveProjectKeyPrefix, InMemoryTicketStore, PostgresTicketStore } from './ticketStore.js';

type ImportTarget = Pick<
  LinearCommitRequest,
  'targetProjectId' | 'targetProjectName' | 'targetProjectKeyPrefix' | 'statusMapping'
>;
type TargetProject = ImportPreviewResponse['targetProject'];
type ImportTicketStore = InMemoryTicketStore | PostgresTicketStore;
type ImportProjectStore = InMemoryProjectStore | PostgresProjectStore;

interface ImportPlan {
  preview: ImportPreviewResponse;
  projectToCreate?: CreateProjectInput;
  tickets: {
    ref: string;
    input: CreateTicketInput;
    preferredKey?: string;
    createdAt?: string;
    updatedAt?: string;
    completedAt?: string;
  }[];
  parents: Map<string, string>;
  comments: { ticket: string; input: CreateTicketCommentInput; createdAt?: string }[];
  duplicateComments: number;
  links: { source: string; target: string }[];
}

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 64)
    .replace(/^-|-$/g, '');
}

async function resolveProject(
  store: ImportProjectStore,
  bundle: ImportBundle,
  target: ImportTarget,
): Promise<{ project: TargetProject; projectToCreate?: CreateProjectInput }> {
  const existing = await store.findLinearImportProject(
    target.targetProjectId,
    bundle.project.externalId,
  );
  if (existing) {
    return {
      project: {
        mode: 'existing',
        id: existing.id,
        name: existing.name,
        keyPrefix: existing.keyPrefix ?? deriveProjectKeyPrefix(existing.id),
        externalId: existing.externalId ?? null,
        externalUrl: existing.externalUrl ?? null,
      },
    };
  }
  if (target.targetProjectId) {
    throw new ResourceError(404, 'project_not_found', 'Project was not found');
  }

  const projects = await store.listProjects({ configuredOnly: false });
  const existingIds = new Set(projects.map(({ id }) => id));
  const name = target.targetProjectName ?? bundle.project.name.trim();
  let baseId = slug(bundle.project.slugId) || slug(name);
  if (baseId.length < 2) baseId = 'linear-import';
  let id = baseId;
  for (let number = 2; existingIds.has(id); number += 1) {
    const suffix = `-${number}`;
    id = `${baseId.slice(0, 64 - suffix.length).replace(/-$/, '')}${suffix}`;
  }

  const prefixes = new Map<string, number>();
  for (const issue of bundle.issues) {
    const prefix = linearTicketKey(issue.externalKey)?.split('-')[0];
    if (prefix) prefixes.set(prefix, (prefixes.get(prefix) ?? 0) + 1);
  }
  const preferredPrefix = [...prefixes].sort(
    ([a, aCount], [b, bCount]) => bCount - aCount || a.localeCompare(b),
  )[0]?.[0];
  const keyPrefix = target.targetProjectKeyPrefix ?? preferredPrefix ?? deriveProjectKeyPrefix(id);
  const projectToCreate = parseRequest(
    createProjectInputSchema,
    {
      id,
      name,
      keyPrefix,
      description: bundle.project.description,
      status: 'active',
      repositories: [],
      externalSource: 'linear',
      externalId: bundle.project.externalId,
      externalUrl: bundle.project.url,
    },
    'invalid_body',
  );
  return {
    project: {
      mode: 'create',
      id,
      name,
      keyPrefix,
      externalId: bundle.project.externalId,
      externalUrl: bundle.project.url,
    },
    projectToCreate,
  };
}

const defaultStatuses = new Map<string, LinearStatusMappingEntry['targetStatus']>([
  ['triage', 'backlog'],
  ['backlog', 'backlog'],
  ['todo', 'ready'],
  ['to do', 'ready'],
  ['unstarted', 'ready'],
  ['ready', 'ready'],
  ['in progress', 'in_progress'],
  ['started', 'in_progress'],
  ['in review', 'review'],
  ['review', 'review'],
  ['done', 'done'],
  ['completed', 'done'],
  ['canceled', 'skip'],
  ['cancelled', 'skip'],
  ['duplicate', 'skip'],
]);

function normalizedState(state: string): string {
  return state.trim().toLowerCase().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ');
}

function defaultStatus(name: string, type: string): LinearStatusMappingEntry['targetStatus'] {
  if (name.includes('blocked')) return 'in_progress';
  return defaultStatuses.get(name) ?? defaultStatuses.get(normalizedState(type)) ?? 'backlog';
}

function discardCyclicParents(parents: Map<string, string>): boolean {
  const visited = new Set<string>();
  let hasCycle = false;
  for (const start of parents.keys()) {
    const path = new Set<string>();
    let node: string | undefined = start;
    while (node !== undefined && !visited.has(node)) {
      if (path.has(node)) {
        parents.delete(node);
        hasCycle = true;
        break;
      }
      path.add(node);
      node = parents.get(node);
    }
    for (const ref of path) visited.add(ref);
  }
  return hasCycle;
}

async function planImport(
  projects: ImportProjectStore,
  store: ImportTicketStore,
  bundle: ImportBundle,
  target: ImportTarget,
): Promise<ImportPlan> {
  const { project, projectToCreate } = await resolveProject(projects, bundle, target);
  const externalIds = new Set<string>();
  const externalKeys = new Set<string>();
  const commentIds = new Set<string>();
  function collectReference(ref: ImportReference) {
    externalIds.add(ref.externalId);
    if (ref.externalKey) externalKeys.add(ref.externalKey);
  }
  for (const issue of bundle.issues) {
    collectReference(issue);
    if (issue.parent) collectReference(issue.parent);
    for (const related of issue.blocks) collectReference(related);
    for (const comment of issue.comments) commentIds.add(comment.id);
  }
  const existing = await store.readLinearImportState({
    projectId: project.id,
    externalIds: [...externalIds],
    externalKeys: [...externalKeys],
    commentIds: [...commentIds],
  });

  const globalIds = new Set<string>();
  const localIds = new Map<string, string>();
  const localKeys = new Map<string, string>();
  for (const ticket of existing.tickets) {
    if (ticket.externalId) globalIds.add(ticket.externalId);
    if (ticket.projectId !== project.id) continue;
    if (ticket.externalId) localIds.set(ticket.externalId, ticket.id);
    if (ticket.externalKey) localKeys.set(ticket.externalKey, ticket.id);
  }
  const local = (ref: ImportReference) =>
    localIds.get(ref.externalId) ??
    (!globalIds.has(ref.externalId) && ref.externalKey
      ? localKeys.get(ref.externalKey)
      : undefined);

  const statusMappings = new Map<string, LinearStatusMappingEntry>();
  const items: ImportPreviewItem[] = [];
  const warnings = new Set(bundle.warnings);
  const tickets: ImportPlan['tickets'] = [];
  const parents = new Map<string, string>();
  const comments: ImportPlan['comments'] = [];
  const links: ImportPlan['links'] = [];
  let duplicateComments = 0;
  let toSkipState = 0;
  let toSkipDuplicate = 0;

  for (const [index, issue] of bundle.issues.entries()) {
    const sourceState = issue.sourceState;
    const state = normalizedState(sourceState);
    const override =
      target.statusMapping && Object.hasOwn(target.statusMapping, sourceState)
        ? target.statusMapping[sourceState]
        : undefined;
    const mapping = statusMappings.get(sourceState) ?? {
      sourceState,
      targetStatus: override?.targetStatus ?? defaultStatus(state, issue.stateType),
      markBlocked: false,
      count: 0,
    };
    const mappedStatus = mapping.targetStatus;
    const blocked =
      override?.markBlocked ??
      (state.includes('blocked') || issue.labels.some((label) => /^blocked$/i.test(label.trim())));
    mapping.count += 1;
    mapping.markBlocked ||= blocked;
    statusMappings.set(sourceState, mapping);

    const found = local(issue);
    let action: ImportPreviewItem['action'];
    if (mappedStatus === 'skip') {
      action = 'skip_state';
      toSkipState += 1;
    } else if (found || globalIds.has(issue.externalId)) {
      action = 'skip_duplicate';
      toSkipDuplicate += 1;
      if (found) localIds.set(issue.externalId, found);
    } else {
      action = 'create';
      const ref = `import:${index}`;
      localIds.set(issue.externalId, ref);
      if (issue.externalKey) localKeys.set(issue.externalKey, ref);
      tickets.push({
        ref,
        preferredKey: linearTicketKey(issue.externalKey),
        createdAt: issue.createdAt,
        updatedAt: issue.updatedAt,
        completedAt: issue.completedAt,
        input: parseRequest(
          createTicketInputSchema,
          {
            externalSource: 'linear',
            externalId: issue.externalId,
            externalKey: issue.externalKey,
            externalUrl: issue.externalUrl,
            title: issue.title,
            description: issue.description,
            labels: [...new Set(issue.labels)],
            status: mappedStatus,
            blocked,
            priority: issue.priority,
          },
          'invalid_body',
        ),
      });
    }
    items.push({
      externalId: issue.externalId,
      externalKey: issue.externalKey,
      externalUrl: issue.externalUrl,
      title: issue.title,
      sourceState,
      mappedStatus,
      blocked,
      priority: issue.priority,
      labels: issue.labels,
      parentExternalId: issue.parent?.externalId ?? null,
      commentCount: issue.comments.length,
      blockingCount: issue.blocks.length,
      action,
    });
  }

  const knownComments = new Set(existing.commentIds);
  const pairKey = (source: string, target: string) => `${source}|${target}`;
  const knownLinks = new Set(
    existing.links.map((link) => pairKey(link.sourceTicketId, link.targetTicketId)),
  );
  for (const [index, issue] of bundle.issues.entries()) {
    const action = items[index]!.action;
    const ticket = local(issue);
    if (action === 'skip_state' || !ticket) continue;
    if (action === 'create' && issue.parent) {
      const parent = local(issue.parent);
      if (parent && parent !== ticket) parents.set(ticket, parent);
      else warnings.add('Some parent issues could not be linked in the target project.');
    }
    for (const comment of issue.comments) {
      if (knownComments.has(comment.id)) {
        duplicateComments += 1;
        continue;
      }
      knownComments.add(comment.id);
      comments.push({
        ticket,
        createdAt: comment.createdAt,
        input: parseRequest(
          createTicketCommentInputSchema,
          {
            authorLabel: comment.authorLabel,
            body: comment.body,
            externalSource: 'linear',
            externalId: comment.id,
          },
          'invalid_body',
        ),
      });
    }
    for (const related of issue.blocks) {
      const blockedTicket = local(related);
      if (!blockedTicket || blockedTicket === ticket) {
        warnings.add('Some blocking relations could not be linked in the target project.');
        continue;
      }
      const key = pairKey(ticket, blockedTicket);
      if (knownLinks.has(key)) continue;
      knownLinks.add(key);
      links.push({ source: ticket, target: blockedTicket });
    }
  }
  if (discardCyclicParents(parents)) warnings.add('Cyclic parent relationships were omitted.');

  return {
    preview: {
      source: bundle.source,
      targetProject: project,
      statusMappings: [...statusMappings.values()],
      counts: {
        totalSource: items.length,
        toCreate: tickets.length,
        toSkipDuplicate,
        toSkipState,
        commentsToCreate: comments.length,
        linksToCreate: links.length,
      },
      warnings: [...warnings],
      items,
    },
    projectToCreate,
    tickets,
    parents,
    comments,
    duplicateComments,
    links,
  };
}

async function executePlan(
  plan: ImportPlan,
  projects: ProjectStore,
  store: ImportTicketStore,
): Promise<ImportCommitResponse> {
  const projectId = plan.preview.targetProject.id;
  if (plan.projectToCreate) await projects.createProject(plan.projectToCreate);
  const reservedKeys = new Set(
    plan.tickets.flatMap(({ preferredKey }) => (preferredKey ? [preferredKey] : [])),
  );
  const created = new Map<string, string>();
  const ticketId = (ref: string) => created.get(ref) ?? ref;

  for (const { ref, input, ...options } of plan.tickets) {
    const ticket = await store.createTicket(projectId, input, { ...options, reservedKeys });
    if (!ticket) throw new ResourceError(404, 'project_not_found', 'Project was not found');
    created.set(ref, ticket.id);
  }
  for (const [child, parent] of plan.parents) {
    await store.setImportedParent(ticketId(child), ticketId(parent));
  }

  let createdComments = 0;
  let createdLinks = 0;
  for (const comment of plan.comments) {
    if (await store.importComment(ticketId(comment.ticket), comment.input, comment.createdAt)) {
      createdComments += 1;
    }
  }
  for (const link of plan.links) {
    if (await store.importBlockingLink(ticketId(link.source), ticketId(link.target))) {
      createdLinks += 1;
    }
  }
  return {
    projectId,
    projectCreated: Boolean(plan.projectToCreate),
    createdTickets: plan.tickets.length,
    skippedDuplicateTickets: plan.preview.counts.toSkipDuplicate,
    skippedStateTickets: plan.preview.counts.toSkipState,
    createdComments,
    skippedDuplicateComments: plan.duplicateComments + plan.comments.length - createdComments,
    createdLinks,
    warnings: plan.preview.warnings,
  };
}

export class LinearImportStore {
  constructor(private readonly backend: Pool | InMemoryProjectStore) {}

  async preview(bundle: ImportBundle, target: ImportTarget): Promise<ImportPreviewResponse> {
    const backend = this.backend;
    const plan =
      backend instanceof InMemoryProjectStore
        ? await planImport(backend, backend.ticketStore, bundle, target)
        : await inTransaction(
            backend,
            (client) =>
              planImport(
                new PostgresProjectStore(backend, client),
                new PostgresTicketStore(backend, client),
                bundle,
                target,
              ),
            'REPEATABLE READ READ ONLY',
          );
    return plan.preview;
  }

  async commit(bundle: ImportBundle, target: ImportTarget): Promise<ImportCommitResponse> {
    const backend = this.backend;
    if (backend instanceof InMemoryProjectStore) {
      return backend.runImport(async (projects) => {
        const plan = await planImport(projects, projects.ticketStore, bundle, target);
        return executePlan(plan, projects, projects.ticketStore);
      });
    }
    return inTransaction(backend, async (client) => {
      // Project selection and global Linear IDs must agree across concurrent imports.
      await client.query('SELECT pg_advisory_xact_lock(709, 1)');
      const projects = new PostgresProjectStore(backend, client, true);
      const tickets = new PostgresTicketStore(backend, client, true);
      const plan = await planImport(projects, tickets, bundle, target);
      return executePlan(plan, projects, tickets);
    });
  }
}
