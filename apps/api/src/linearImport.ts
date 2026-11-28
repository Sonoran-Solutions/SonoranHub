import { createHash } from 'node:crypto';

import {
  linearProjectOptionSchema,
  type LinearCommitRequest,
  type LinearProjectOption,
  type TicketPriority,
} from '@sonoran-hub/contracts';

import { containsUnsupportedText, ResourceError } from './resourceErrors.js';

interface LinearIssueReference {
  id: string;
  identifier?: string;
}

interface LinearComment {
  id: string;
  body: string;
  createdAt: string;
  user: { name: string } | null;
}

interface IssueConnections {
  labels: { name: string };
  comments: LinearComment;
  relations: { type: string; relatedIssue: LinearIssueReference };
  attachments: { title: string; url: string };
}

export interface LinearIssue extends LinearIssueReference {
  identifier: string;
  title: string;
  description: string | null;
  url: string | null;
  priority: number;
  state: { name: string; type: string };
  parent: LinearIssueReference | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  labels: { nodes: IssueConnections['labels'][] };
  comments: { nodes: IssueConnections['comments'][] };
  relations: { nodes: IssueConnections['relations'][] };
  attachments: { nodes: IssueConnections['attachments'][] };
}

export interface LinearProjectBundle {
  project: LinearProjectOption;
  issues: LinearIssue[];
}

export interface LinearApiClient {
  listProjects(apiKey: string): Promise<LinearProjectOption[]>;
  fetchProjectBundle(apiKey: string, linearProjectId: string): Promise<LinearProjectBundle>;
}

interface Page<T> {
  nodes: T[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
}

const projectFields = 'externalId: id name slugId description state url';
const pageInfo = 'pageInfo { hasNextPage endCursor }';
const issueConnectionFields = {
  labels: 'name',
  comments: 'id body createdAt user { name }',
  relations: 'type relatedIssue { id identifier }',
  attachments: 'title url',
};

type IssuePageNode = LinearIssue & { [K in keyof IssueConnections]: Page<IssueConnections[K]> };

function apiError(): ResourceError {
  return new ResourceError(502, 'linear_api_error', 'Linear API request failed');
}

function projectOption(project: Omit<LinearProjectOption, 'issueCount'>): LinearProjectOption {
  const option = linearProjectOptionSchema.parse({ ...project, issueCount: null });
  if (containsUnsupportedText(option)) throw apiError();
  return option;
}

async function collectPages<T>(
  fetchPage: (after: string | null) => Promise<Page<T>>,
  initialPage?: Page<T>,
): Promise<T[]> {
  const nodes: T[] = [];
  const cursors = new Set<string>();
  let page = initialPage ?? (await fetchPage(null));
  for (;;) {
    if (!Array.isArray(page.nodes) || typeof page.pageInfo.hasNextPage !== 'boolean') {
      throw apiError();
    }
    for (const node of page.nodes) nodes.push(node);
    if (!page.pageInfo.hasNextPage) return nodes;
    const cursor = page.pageInfo.endCursor;
    if (typeof cursor !== 'string' || !cursor || cursors.has(cursor)) throw apiError();
    cursors.add(cursor);
    page = await fetchPage(cursor);
  }
}

export class LinearGraphqlClient implements LinearApiClient {
  constructor(private readonly fetcher: typeof fetch = fetch) {}

  private async query<T>(
    apiKey: string,
    signal: AbortSignal,
    query: string,
    variables: Record<string, string | null>,
  ): Promise<T> {
    const response = await this.fetcher('https://api.linear.app/graphql', {
      method: 'POST',
      headers: { authorization: apiKey.trim(), 'content-type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      body: JSON.stringify({ query, variables }),
    });
    if (!response.ok) throw apiError();
    const result = (await response.json()) as { data?: T; errors?: unknown[] };
    if (!result.data || result.errors?.length) throw apiError();
    return result.data;
  }

  async listProjects(apiKey: string): Promise<LinearProjectOption[]> {
    const signal = AbortSignal.timeout(90_000);
    try {
      const projects = await collectPages(async (after) => {
        const result = await this.query<{
          projects: Page<Omit<LinearProjectOption, 'issueCount'>>;
        }>(
          apiKey,
          signal,
          `query LinearImportProjects($after: String) {
            projects(first: 50, after: $after) { nodes { ${projectFields} } ${pageInfo} }
          }`,
          { after },
        );
        return result.projects;
      });
      return projects.map(projectOption);
    } catch {
      throw apiError();
    }
  }

  async fetchProjectBundle(apiKey: string, linearProjectId: string): Promise<LinearProjectBundle> {
    const signal = AbortSignal.timeout(90_000);
    try {
      let project: LinearProjectOption | undefined;
      const issuePages = await collectPages(async (after) => {
        const result = await this.query<{
          project: Omit<LinearProjectOption, 'issueCount'> & { issues: Page<IssuePageNode> };
        }>(
          apiKey,
          signal,
          `query LinearImportProject($id: String!, $after: String) {
            project(id: $id) {
              ${projectFields}
              issues(first: 20, after: $after, includeArchived: true) {
                nodes {
                  id identifier title description url priority state { name type }
                  parent { id identifier } createdAt updatedAt completedAt
                  ${Object.entries(issueConnectionFields)
                    .map(
                      ([field, selection]) =>
                        `${field}(first: 10) { nodes { ${selection} } ${pageInfo} }`,
                    )
                    .join('\n')}
                }
                ${pageInfo}
              }
            }
          }`,
          { id: linearProjectId, after },
        );
        const { issues, ...metadata } = result.project;
        project ??= projectOption(metadata);
        return issues;
      });
      if (!project) throw apiError();
      const issues: LinearIssue[] = [];
      for (const issue of issuePages) {
        const children = async <K extends keyof IssueConnections>(
          field: K,
          initialPage: Page<IssueConnections[K]>,
        ) => ({
          nodes: await collectPages<IssueConnections[K]>(async (after) => {
            const result = await this.query<{ issue: Record<K, Page<IssueConnections[K]>> }>(
              apiKey,
              signal,
              `query LinearImportIssuePage($id: String!, $after: String) {
                issue(id: $id) {
                  ${field}(first: 10, after: $after) {
                    nodes { ${issueConnectionFields[field]} } ${pageInfo}
                  }
                }
              }`,
              { id: issue.id, after },
            );
            return result.issue[field];
          }, initialPage),
        });
        issues.push({
          ...issue,
          labels: await children('labels', issue.labels),
          comments: await children('comments', issue.comments),
          relations: await children('relations', issue.relations),
          attachments: await children('attachments', issue.attachments),
        });
      }
      return { project: { ...project, issueCount: issues.length }, issues };
    } catch {
      throw apiError();
    }
  }
}

export interface ImportReference {
  externalId: string;
  externalKey: string | null;
}

export interface ImportIssue extends ImportReference {
  title: string;
  description: string;
  externalUrl: string | null;
  sourceState: string;
  stateType: string;
  priority: TicketPriority;
  labels: string[];
  parent: ImportReference | null;
  blocks: ImportReference[];
  comments: { id: string; authorLabel: string; body: string; createdAt?: string }[];
  createdAt?: string;
  updatedAt?: string;
  completedAt?: string;
}

export interface ImportBundle {
  source: LinearCommitRequest['source'];
  project: Pick<LinearProjectOption, 'externalId' | 'name' | 'slugId' | 'description' | 'url'>;
  issues: ImportIssue[];
  warnings: string[];
}

const ticketKeyPattern = /^[A-Z][A-Z0-9]{1,9}-[1-9][0-9]*$/;
const uuidPattern = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

export function linearTicketKey(externalKey: string | null): string | undefined {
  return externalKey && ticketKeyPattern.test(externalKey) ? externalKey : undefined;
}

function priority(value: string | number): TicketPriority {
  switch (String(value).trim().toLowerCase()) {
    case '1':
    case 'urgent':
      return 'urgent';
    case '2':
    case 'high':
      return 'high';
    case '3':
    case 'normal':
    case 'medium':
      return 'medium';
    case '4':
    case 'low':
      return 'low';
    default:
      return 'none';
  }
}

function date(value: string | null, warnings: Set<string>): string | undefined {
  if (!value) return undefined;
  const time = Date.parse(value);
  if (Number.isFinite(time)) return new Date(time).toISOString();
  warnings.add('Invalid source timestamps were omitted.');
  return undefined;
}

function safeUrl(value: string | null, warnings: Set<string>): string | null {
  if (!value) return null;
  const url = URL.parse(value);
  if (url && /^https?:$/.test(url.protocol)) return url.href;
  warnings.add('Unsafe or invalid source URLs were omitted.');
  return null;
}

function attachmentMarkdown(title: string, url: string): string {
  const label = (title.trim() || 'Attachment')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\\[\]`*_~<>!]/g, '\\$&');
  const destination = url.replace(/[<>\\]/g, (character) => encodeURIComponent(character));
  return `- [${label}](<${destination}>)`;
}

function apiReference(reference: LinearIssueReference): ImportReference {
  const id = sourceText(reference.id).trim();
  if (!id) throw apiError();
  return {
    externalId: uuidPattern.test(id) ? id.toLowerCase() : id,
    externalKey: reference.identifier == null ? null : sourceText(reference.identifier).trim(),
  };
}

function sourceText(value: unknown): string {
  if (typeof value !== 'string') throw apiError();
  return value;
}

export async function loadApiBundle(
  client: LinearApiClient,
  key: string,
  linearProjectId: string,
): Promise<ImportBundle> {
  try {
    const result = await client.fetchProjectBundle(key, linearProjectId);
    const project = linearProjectOptionSchema.parse(result.project);
    const warnings = new Set<string>();
    const issues = result.issues.map((issue): ImportIssue => {
      const attachments = issue.attachments.nodes.flatMap(({ title, url }) => {
        const safe = safeUrl(url, warnings);
        return safe ? [attachmentMarkdown(title, safe)] : [];
      });
      let description = sourceText(issue.description ?? '');
      if (attachments.length > 0) {
        description = [description, `## Attachments\n\n${attachments.join('\n')}`]
          .filter(Boolean)
          .join('\n\n');
        warnings.add('Linear attachments are listed as Markdown links in ticket descriptions.');
      }
      return {
        ...apiReference(issue),
        title: sourceText(issue.title),
        description,
        externalUrl: safeUrl(issue.url, warnings),
        sourceState: sourceText(issue.state.name),
        stateType: sourceText(issue.state.type),
        priority: priority(issue.priority),
        labels: issue.labels.nodes.map(({ name }) => sourceText(name)),
        parent: issue.parent ? apiReference(issue.parent) : null,
        blocks: issue.relations.nodes
          .filter(({ type }) => type === 'blocks')
          .map(({ relatedIssue }) => apiReference(relatedIssue)),
        comments: issue.comments.nodes.map((comment) => ({
          id: sourceText(comment.id),
          body: sourceText(comment.body),
          authorLabel: comment.user?.name.trim() || 'Linear user',
          createdAt: date(comment.createdAt, warnings),
        })),
        createdAt: date(issue.createdAt, warnings),
        updatedAt: date(issue.updatedAt, warnings),
        completedAt: date(issue.completedAt, warnings),
      };
    });
    const bundle: ImportBundle = {
      source: 'linear_api',
      project: { ...project, url: safeUrl(project.url, warnings) },
      issues,
      warnings: [...warnings],
    };
    if (containsUnsupportedText(bundle)) throw apiError();
    return bundle;
  } catch {
    throw apiError();
  }
}

function csvError(message: string): ResourceError {
  return new ResourceError(400, 'invalid_linear_csv', message);
}

// Store field spans instead of accumulating one copy per character. The only
// fields that need decoding are quoted fields containing a doubled quote.
function* csvRecords(text: string): Generator<string[]> {
  let row: string[] = [];
  let start = text.startsWith('\uFEFF') ? 1 : 0;
  let offset = start;
  while (offset < text.length) {
    let value: string;
    if (text[offset] === '"') {
      start = ++offset;
      for (;;) {
        const quote = text.indexOf('"', offset);
        if (quote < 0) throw csvError('CSV contains an unterminated quoted field');
        offset = quote + 1;
        if (text[offset] !== '"') {
          value = text.slice(start, quote).replaceAll('""', '"');
          break;
        }
        offset += 1;
      }
    } else {
      start = offset;
      while (offset < text.length && !',\r\n'.includes(text[offset]!)) {
        if (text[offset] === '"') throw csvError('CSV contains an unexpected quote');
        offset += 1;
      }
      value = text.slice(start, offset);
    }
    row.push(value);
    const separator = text[offset++];
    if (separator === ',') {
      if (offset === text.length) row.push('');
      continue;
    }
    if (separator !== undefined && separator !== '\n' && separator !== '\r') {
      throw csvError('CSV contains text after a closing quote');
    }
    if (separator === '\r' && text[offset] === '\n') offset += 1;
    yield row;
    row = [];
  }
  if (row.length > 0) yield row;
}

function csvReference(id: string, identifier?: string): ImportReference {
  if (uuidPattern.test(id)) {
    return { externalId: id.toLowerCase(), externalKey: identifier || null };
  }
  const externalKey = identifier || id;
  return { externalId: `csv:${id}`, externalKey };
}

export function parseLinearCsv(csvText: string, targetProjectId?: string): ImportBundle {
  const rows = csvRecords(csvText);
  const headers = rows.next().value?.map((value: string) => value.trim().toLowerCase());
  if (!headers || !['id', 'title', 'status'].every((name) => headers.includes(name))) {
    throw csvError('CSV requires ID, Title, and Status columns');
  }
  const columns = new Map<string, number>(
    headers.map((header: string, index: number) => [header, index]),
  );
  if (columns.size !== headers.length) throw csvError('CSV contains duplicate column names');
  const issues: ImportIssue[] = [];
  const projectIds = new Set<string>();
  const projectNames = new Set<string>();
  const teams = new Set<string>();
  const warnings = new Set([
    'Linear CSV exports do not include comments, blocking relations, or attachments.',
  ]);
  for (const row of rows) {
    if (row.length === 1 && row[0] === '') continue;
    if (row.length !== headers.length)
      throw csvError('CSV rows must match the header column count');
    const get = (column: string) => row[columns.get(column) ?? -1] ?? '';
    const id = get('id').trim();
    const title = get('title').trim();
    if (!id || !title) throw csvError('Every CSV issue requires an ID and title');
    const uuid = get('issue uuid').trim() || get('uuid').trim() || get('issue id').trim();
    const parent = get('parent issue').trim();
    const projectId = get('project id').trim();
    const projectName = get('project').trim();
    const team = get('team').trim();
    if (projectId)
      projectIds.add(uuidPattern.test(projectId) ? projectId.toLowerCase() : projectId);
    if (projectName) projectNames.add(projectName);
    if (team) teams.add(team);
    issues.push({
      ...csvReference(
        uuidPattern.test(uuid) ? uuid : id,
        get('identifier').trim() || (uuidPattern.test(uuid) ? id : undefined),
      ),
      title,
      description: get('description'),
      externalUrl: safeUrl(get('url').trim(), warnings),
      sourceState: get('status').trim() || 'Unknown',
      stateType: '',
      priority: priority(get('priority')),
      labels: get('labels')
        .split(',')
        .map((label) => label.trim())
        .filter(Boolean),
      parent: parent ? csvReference(parent) : null,
      blocks: [],
      comments: [],
      createdAt: date(get('created').trim(), warnings),
      updatedAt: date(get('updated').trim(), warnings),
      completedAt: date(get('completed').trim(), warnings),
    });
  }
  if (issues.length === 0) throw csvError('CSV contains no issues');
  if (!targetProjectId && (projectIds.size > 1 || projectNames.size > 1)) {
    throw csvError('A CSV with multiple Linear projects requires an existing target project');
  }

  const sourceName = projectNames.size === 1 ? [...projectNames][0]! : null;
  const name = sourceName ?? (teams.size === 1 ? [...teams][0]! : 'Linear CSV Import');
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify(
        sourceName
          ? [sourceName, [...teams].sort()]
          : [name, [...teams].sort(), issues.map((issue) => issue.externalId).sort()],
      ),
    )
    .digest('hex');
  return {
    source: 'linear_csv',
    project: {
      externalId: projectIds.size === 1 ? [...projectIds][0]! : `csv:${fingerprint}`,
      name,
      slugId: name,
      description: null,
      url: null,
    },
    issues,
    warnings: [...warnings],
  };
}
