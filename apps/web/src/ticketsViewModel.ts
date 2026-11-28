import type {
  CreateTicketLinkInput,
  ProjectRepositoryConfig,
  ProjectStatus,
  ProjectSummary,
  TicketLinkSummary,
  TicketPriority,
  TicketStatus,
  TicketSummary,
} from '@sonoran-hub/contracts';

export const MOBILE_BREAKPOINT_PX = 768;

export type BoardViewMode = 'board' | 'list';

export function defaultBoardViewMode(viewportWidth?: number): BoardViewMode {
  if (viewportWidth !== undefined && viewportWidth < MOBILE_BREAKPOINT_PX) {
    return 'list';
  }
  return 'board';
}

export const PORTFOLIO_BOARD_STATUSES: readonly ProjectStatus[] = [
  'idea',
  'planned',
  'active',
  'shipped',
];

export const ALL_PROJECT_STATUSES: readonly ProjectStatus[] = [
  'idea',
  'planned',
  'active',
  'shipped',
  'archived',
];

export interface ProjectStatusMeta {
  readonly status: ProjectStatus;
  readonly label: string;
  readonly columnTitle: string;
  readonly className: string;
}

export function projectStatusMeta(status: ProjectStatus): ProjectStatusMeta {
  switch (status) {
    case 'idea':
      return {
        status,
        label: 'Idea',
        columnTitle: 'Ideas',
        className: 'project-status-pill project-status-idea',
      };
    case 'planned':
      return {
        status,
        label: 'Planned',
        columnTitle: 'Planned',
        className: 'project-status-pill project-status-planned',
      };
    case 'active':
      return {
        status,
        label: 'Active',
        columnTitle: 'Active',
        className: 'project-status-pill project-status-active',
      };
    case 'shipped':
      return {
        status,
        label: 'Shipped',
        columnTitle: 'Shipped',
        className: 'project-status-pill project-status-shipped',
      };
    case 'archived':
      return {
        status,
        label: 'Archived',
        columnTitle: 'Archived',
        className: 'project-status-pill project-status-archived',
      };
  }
}

export function compareProjects(a: ProjectSummary, b: ProjectSummary): number {
  return a.sortOrder - b.sortOrder || a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
}

export interface PortfolioColumnGroup {
  readonly status: ProjectStatus;
  readonly title: string;
  readonly projects: ProjectSummary[];
}

export function groupProjectsByStatus(
  projects: readonly ProjectSummary[],
  includeArchived = false,
): PortfolioColumnGroup[] {
  const statuses = includeArchived ? ALL_PROJECT_STATUSES : PORTFOLIO_BOARD_STATUSES;
  return statuses.map((status) => {
    const meta = projectStatusMeta(status);
    const matching = projects.filter((project) => project.status === status).sort(compareProjects);
    return {
      status,
      title: meta.columnTitle,
      projects: matching,
    };
  });
}

export interface PortfolioDashboardSummary {
  readonly idea: number;
  readonly planned: number;
  readonly active: number;
  readonly shipped: number;
  readonly archived: number;
  readonly totalProjects: number;
  readonly totalTickets: number;
  readonly openTickets: number;
  readonly doneTickets: number;
  readonly inProgressTickets: number;
  readonly blockedTickets: number;
}

export function summarizePortfolio(projects: readonly ProjectSummary[]): PortfolioDashboardSummary {
  let idea = 0;
  let planned = 0;
  let active = 0;
  let shipped = 0;
  let archived = 0;
  let totalTickets = 0;
  let openTickets = 0;
  let doneTickets = 0;
  let inProgressTickets = 0;
  let blockedTickets = 0;

  for (const project of projects) {
    switch (project.status) {
      case 'idea':
        idea += 1;
        break;
      case 'planned':
        planned += 1;
        break;
      case 'active':
        active += 1;
        break;
      case 'shipped':
        shipped += 1;
        break;
      case 'archived':
        archived += 1;
        break;
    }

    if (project.status !== 'archived') {
      const counts = project.ticketCounts;
      totalTickets += counts.total;
      doneTickets += counts.done;
      openTickets += Math.max(0, counts.total - counts.done);
      inProgressTickets += counts.inProgress;
      blockedTickets += counts.blocked;
    }
  }

  return {
    idea,
    planned,
    active,
    shipped,
    archived,
    totalProjects: projects.filter((p) => p.status !== 'archived').length,
    totalTickets,
    openTickets,
    doneTickets,
    inProgressTickets,
    blockedTickets,
  };
}

const PROJECT_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PROJECT_KEY_PREFIX_PATTERN = /^[A-Z][A-Z0-9]{1,9}$/;
const GITHUB_OWNER_PATTERN = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/;
const GITHUB_REPO_PATTERN = /^[a-zA-Z0-9_.-]+$/;

export function slugifyProjectName(name: string): string {
  const normalized = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return normalized.slice(0, 64).replace(/-+$/g, '');
}

export function isValidProjectSlug(slug: string): boolean {
  return slug.length >= 2 && slug.length <= 64 && PROJECT_SLUG_PATTERN.test(slug);
}

export function normalizeKeyPrefix(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

export function parseOptionalKeyPrefix(raw: string): string | null {
  const trimmed = raw.trim().toUpperCase();
  return trimmed.length > 0 ? trimmed : null;
}

export function isValidKeyPrefix(prefix: string): boolean {
  return PROJECT_KEY_PREFIX_PATTERN.test(prefix);
}

export function suggestKeyPrefix(nameOrSlug: string): string {
  const words = nameOrSlug
    .trim()
    .split(/[^a-zA-Z0-9]+/)
    .filter((word) => word.length > 0);
  if (words.length === 0) {
    return '';
  }
  const raw =
    words.length === 1
      ? words[0]!.toUpperCase().slice(0, 6)
      : words
          .map((w) => w[0]!)
          .join('')
          .toUpperCase()
          .slice(0, 6);
  const prefixed = /^[A-Z]/.test(raw) ? raw : `P${raw}`;
  return prefixed.length >= 2 ? prefixed.slice(0, 6) : `${prefixed}X`;
}

export function validateProjectRepositories(
  repositories: readonly ProjectRepositoryConfig[],
): string | null {
  if (repositories.length === 0) {
    return null;
  }
  if (repositories.length > 10) {
    return 'Maximum 10 repositories are allowed per project.';
  }

  const seen = new Set<string>();
  for (const [index, repo] of repositories.entries()) {
    const owner = repo.owner.trim();
    const name = repo.name.trim();
    if (!owner || owner.length > 39 || !GITHUB_OWNER_PATTERN.test(owner)) {
      return `Repository #${index + 1}: owner must be a valid GitHub account or org name.`;
    }
    if (!name || name.length > 100 || !GITHUB_REPO_PATTERN.test(name)) {
      return `Repository #${index + 1}: repository name contains unsupported characters.`;
    }
    const key = `${owner.toLowerCase()}/${name.toLowerCase()}`;
    if (seen.has(key)) {
      return `Duplicate repository ${owner}/${name}.`;
    }
    seen.add(key);
  }

  const primaryCount = repositories.filter((repo) => repo.primary).length;
  if (primaryCount !== 1) {
    return 'Select one primary repository when linking GitHub repositories.';
  }

  return null;
}

export const TICKET_STATUS_ORDER: readonly TicketStatus[] = [
  'backlog',
  'ready',
  'in_progress',
  'review',
  'done',
];

export const TICKET_PRIORITY_ORDER: readonly TicketPriority[] = [
  'urgent',
  'high',
  'medium',
  'low',
  'none',
];

export interface TicketStatusMeta {
  readonly status: TicketStatus;
  readonly label: string;
  readonly className: string;
}

export function ticketStatusMeta(status: TicketStatus): TicketStatusMeta {
  switch (status) {
    case 'backlog':
      return { status, label: 'Backlog', className: 'ticket-status-pill ticket-status-backlog' };
    case 'ready':
      return { status, label: 'Ready', className: 'ticket-status-pill ticket-status-ready' };
    case 'in_progress':
      return {
        status,
        label: 'In Progress',
        className: 'ticket-status-pill ticket-status-in-progress',
      };
    case 'review':
      return { status, label: 'Review', className: 'ticket-status-pill ticket-status-review' };
    case 'done':
      return { status, label: 'Done', className: 'ticket-status-pill ticket-status-done' };
  }
}

export interface TicketPriorityMeta {
  readonly priority: TicketPriority;
  readonly label: string;
  readonly shortLabel: string;
  readonly symbol: string;
  readonly className: string;
  readonly dotClassName: string;
}

export function ticketPriorityMeta(priority: TicketPriority): TicketPriorityMeta {
  switch (priority) {
    case 'urgent':
      return {
        priority,
        label: 'Urgent',
        shortLabel: 'Urgent',
        symbol: '!',
        className: 'priority-badge priority-urgent',
        dotClassName: 'priority-dot priority-dot-urgent',
      };
    case 'high':
      return {
        priority,
        label: 'High',
        shortLabel: 'High',
        symbol: '↑',
        className: 'priority-badge priority-high',
        dotClassName: 'priority-dot priority-dot-high',
      };
    case 'medium':
      return {
        priority,
        label: 'Medium',
        shortLabel: 'Med',
        symbol: '•',
        className: 'priority-badge priority-medium',
        dotClassName: 'priority-dot priority-dot-medium',
      };
    case 'low':
      return {
        priority,
        label: 'Low',
        shortLabel: 'Low',
        symbol: '↓',
        className: 'priority-badge priority-low',
        dotClassName: 'priority-dot priority-dot-low',
      };
    case 'none':
      return {
        priority,
        label: 'No priority',
        shortLabel: 'None',
        symbol: '–',
        className: 'priority-badge priority-none',
        dotClassName: 'priority-dot priority-dot-none',
      };
  }
}

export function compareTickets(a: TicketSummary, b: TicketSummary): number {
  return (
    a.sortOrder - b.sortOrder || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)
  );
}

export interface TicketBoardFilterState {
  readonly q?: string;
  readonly blockedOnly?: boolean;
  readonly priority?: TicketPriority | 'all';
  readonly label?: string;
  readonly status?: TicketStatus | 'all';
}

export function filterTickets(
  tickets: readonly TicketSummary[],
  filters: TicketBoardFilterState = {},
): TicketSummary[] {
  const normalizedQuery = filters.q?.trim().toLowerCase() ?? '';
  const normalizedLabel = filters.label?.trim() ?? '';

  return tickets
    .filter((ticket) => {
      if (filters.status && filters.status !== 'all' && ticket.status !== filters.status) {
        return false;
      }
      if (filters.blockedOnly && !ticket.blocked) {
        return false;
      }
      if (filters.priority && filters.priority !== 'all' && ticket.priority !== filters.priority) {
        return false;
      }
      if (normalizedLabel && !ticket.labels.includes(normalizedLabel)) {
        return false;
      }
      if (normalizedQuery) {
        const searchable = [
          ticket.ticketKey,
          ticket.title,
          ticket.description,
          ticket.externalKey ?? '',
          ...ticket.labels,
        ];
        const hit = searchable.some((field) => field.toLowerCase().includes(normalizedQuery));
        if (!hit) {
          return false;
        }
      }
      return true;
    })
    .sort(compareTickets);
}

export interface TicketColumnGroup {
  readonly status: TicketStatus;
  readonly label: string;
  readonly tickets: TicketSummary[];
}

export function groupTicketsByStatus(tickets: readonly TicketSummary[]): TicketColumnGroup[] {
  return TICKET_STATUS_ORDER.map((status) => ({
    status,
    label: ticketStatusMeta(status).label,
    tickets: tickets.filter((ticket) => ticket.status === status).sort(compareTickets),
  }));
}

export interface TicketStatusCounts {
  readonly all: number;
  readonly backlog: number;
  readonly ready: number;
  readonly in_progress: number;
  readonly review: number;
  readonly done: number;
  readonly blocked: number;
}

export function countTicketsByStatus(tickets: readonly TicketSummary[]): TicketStatusCounts {
  let backlog = 0;
  let ready = 0;
  let inProgress = 0;
  let review = 0;
  let done = 0;
  let blocked = 0;

  for (const ticket of tickets) {
    if (ticket.blocked) {
      blocked += 1;
    }
    switch (ticket.status) {
      case 'backlog':
        backlog += 1;
        break;
      case 'ready':
        ready += 1;
        break;
      case 'in_progress':
        inProgress += 1;
        break;
      case 'review':
        review += 1;
        break;
      case 'done':
        done += 1;
        break;
    }
  }

  return {
    all: tickets.length,
    backlog,
    ready,
    in_progress: inProgress,
    review,
    done,
    blocked,
  };
}

export function parseLabelsInput(raw: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim().slice(0, 100);
    if (!trimmed) continue;
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
    if (result.length >= 50) break;
  }
  return result;
}

export function normalizeBlockedReason(
  blocked: boolean,
  rawReason: string | null | undefined,
): string | null {
  if (!blocked || !rawReason) {
    return null;
  }
  const trimmed = rawReason.trim().slice(0, 2_000);
  return trimmed.length > 0 ? trimmed : null;
}

export type TicketUiRelation = 'blocks' | 'blocked_by' | 'relates_to';

export interface ClassifiedTicketLink {
  readonly id: string;
  readonly relation: TicketUiRelation;
  readonly label: string;
  readonly otherTicketId: string;
  readonly createdAt: string;
}

export function classifyTicketLink(
  link: TicketLinkSummary,
  currentTicketId: string,
): ClassifiedTicketLink {
  if (link.kind === 'blocks') {
    if (link.sourceTicketId === currentTicketId) {
      return {
        id: link.id,
        relation: 'blocks',
        label: 'Blocks',
        otherTicketId: link.targetTicketId,
        createdAt: link.createdAt,
      };
    }
    return {
      id: link.id,
      relation: 'blocked_by',
      label: 'Blocked by',
      otherTicketId: link.sourceTicketId,
      createdAt: link.createdAt,
    };
  }

  const otherTicketId =
    link.sourceTicketId === currentTicketId ? link.targetTicketId : link.sourceTicketId;
  return {
    id: link.id,
    relation: 'relates_to',
    label: 'Relates to',
    otherTicketId,
    createdAt: link.createdAt,
  };
}

export function resolveTicketLinkRequest(
  currentTicketId: string,
  otherTicketId: string,
  relation: TicketUiRelation,
): { readonly endpointTicketId: string; readonly input: CreateTicketLinkInput } {
  if (relation === 'blocked_by') {
    return {
      endpointTicketId: otherTicketId,
      input: { targetTicketId: currentTicketId, kind: 'blocks' },
    };
  }
  return {
    endpointTicketId: currentTicketId,
    input: {
      targetTicketId: otherTicketId,
      kind: relation === 'blocks' ? 'blocks' : 'relates_to',
    },
  };
}

export function isSafeHttpUrl(url: string | null | undefined): boolean {
  if (!url || typeof url !== 'string') {
    return false;
  }
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

export type MarkdownInlineToken =
  | { readonly type: 'text'; readonly value: string }
  | { readonly type: 'code'; readonly value: string }
  | { readonly type: 'strong'; readonly value: string }
  | { readonly type: 'em'; readonly value: string }
  | { readonly type: 'link'; readonly label: string; readonly href: string };

export type MarkdownBlockToken =
  | {
      readonly type: 'heading';
      readonly level: 1 | 2 | 3 | 4 | 5 | 6;
      readonly children: readonly MarkdownInlineToken[];
    }
  | { readonly type: 'paragraph'; readonly children: readonly MarkdownInlineToken[] }
  | { readonly type: 'unordered_list'; readonly items: readonly (readonly MarkdownInlineToken[])[] }
  | { readonly type: 'ordered_list'; readonly items: readonly (readonly MarkdownInlineToken[])[] }
  | { readonly type: 'blockquote'; readonly children: readonly MarkdownInlineToken[] }
  | { readonly type: 'code_block'; readonly language?: string; readonly code: string };

const INLINE_MARKDOWN_PATTERN =
  /(`[^`\n]+`)|(\[([^\]]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\))|(\*\*([^*]+)\*\*)|(\*([^*\n]+)\*)/g;

export function parseInlineMarkdown(text: string): MarkdownInlineToken[] {
  const tokens: MarkdownInlineToken[] = [];
  let lastIndex = 0;

  for (const match of text.matchAll(INLINE_MARKDOWN_PATTERN)) {
    const matchIndex = match.index ?? 0;
    if (matchIndex > lastIndex) {
      tokens.push({ type: 'text', value: text.slice(lastIndex, matchIndex) });
    }

    if (match[1] !== undefined) {
      tokens.push({ type: 'code', value: match[1].slice(1, -1) });
    } else if (match[2] !== undefined) {
      const label = match[3] ?? '';
      const rawHref = match[4] ?? '';
      if (isSafeHttpUrl(rawHref)) {
        tokens.push({ type: 'link', label, href: rawHref.trim() });
      } else {
        tokens.push({ type: 'text', value: label });
      }
    } else if (match[5] !== undefined) {
      tokens.push({ type: 'strong', value: match[6] ?? '' });
    } else if (match[7] !== undefined) {
      tokens.push({ type: 'em', value: match[8] ?? '' });
    }

    lastIndex = matchIndex + match[0].length;
  }

  if (lastIndex < text.length) {
    tokens.push({ type: 'text', value: text.slice(lastIndex) });
  }

  return tokens.length > 0 ? tokens : [{ type: 'text', value: text }];
}

export function parseSafeMarkdown(markdown: string): MarkdownBlockToken[] {
  const normalized = markdown.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const blocks: MarkdownBlockToken[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    if (trimmed.startsWith('```')) {
      const language = trimmed.slice(3).trim() || undefined;
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.trim().startsWith('```')) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) {
        i += 1;
      }
      blocks.push({
        type: 'code_block',
        ...(language ? { language } : {}),
        code: codeLines.join('\n'),
      });
      continue;
    }

    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1]!.length as 1 | 2 | 3 | 4 | 5 | 6;
      blocks.push({
        type: 'heading',
        level,
        children: parseInlineMarkdown(headingMatch[2]!.trim()),
      });
      i += 1;
      continue;
    }

    if (/^[-*+]\s+/.test(trimmed)) {
      const items: MarkdownInlineToken[][] = [];
      while (i < lines.length) {
        const itemMatch = /^[-*+]\s+(.+)$/.exec(lines[i]!.trim());
        if (!itemMatch) break;
        items.push(parseInlineMarkdown(itemMatch[1]!));
        i += 1;
      }
      blocks.push({ type: 'unordered_list', items });
      continue;
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      const items: MarkdownInlineToken[][] = [];
      while (i < lines.length) {
        const itemMatch = /^\d+\.\s+(.+)$/.exec(lines[i]!.trim());
        if (!itemMatch) break;
        items.push(parseInlineMarkdown(itemMatch[1]!));
        i += 1;
      }
      blocks.push({ type: 'ordered_list', items });
      continue;
    }

    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const quoteMatch = /^>\s?(.*)$/.exec(lines[i]!.trim());
        if (!quoteMatch) break;
        quoteLines.push(quoteMatch[1]!);
        i += 1;
      }
      blocks.push({
        type: 'blockquote',
        children: parseInlineMarkdown(quoteLines.join(' ')),
      });
      continue;
    }

    const paragraphLines: string[] = [];
    while (i < lines.length) {
      const current = lines[i]!.trim();
      if (
        !current ||
        current.startsWith('```') ||
        /^(#{1,6})\s+/.test(current) ||
        /^[-*+]\s+/.test(current) ||
        /^\d+\.\s+/.test(current) ||
        /^>\s?/.test(current)
      ) {
        break;
      }
      paragraphLines.push(current);
      i += 1;
    }

    if (paragraphLines.length > 0) {
      blocks.push({
        type: 'paragraph',
        children: parseInlineMarkdown(paragraphLines.join(' ')),
      });
    }
  }

  return blocks;
}
