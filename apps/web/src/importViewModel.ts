import {
  LINEAR_CSV_MAX_BYTES,
  type ImportPreviewItem,
  type ImportPreviewResponse,
  type LinearApiPreviewRequest,
  type LinearCommitRequest,
  type LinearCsvPreviewRequest,
  type LinearStatusMappingEntry,
  type TicketPriority,
} from '@sonoran-hub/contracts';

import {
  isSafeHttpUrl,
  isValidKeyPrefix,
  isValidProjectSlug,
  parseOptionalKeyPrefix,
  ticketPriorityMeta,
  ticketStatusMeta,
} from './ticketsViewModel.js';

export { LINEAR_CSV_MAX_BYTES };

export type ImportSourceMode = 'linear_api' | 'linear_csv';
export type ImportTargetMode = 'create' | 'existing';
export type ImportWizardStep = 1 | 2 | 3;
export type MappedTicketStatus = LinearStatusMappingEntry['targetStatus'];
export type StatusMappingOverrideRecord = NonNullable<LinearApiPreviewRequest['statusMapping']>;

export interface ImportStatusOption {
  readonly value: MappedTicketStatus;
  readonly label: string;
}

export const IMPORT_TARGET_STATUS_OPTIONS: readonly ImportStatusOption[] = [
  { value: 'backlog', label: 'Backlog' },
  { value: 'ready', label: 'Ready' },
  { value: 'in_progress', label: 'In Progress' },
  { value: 'review', label: 'Review' },
  { value: 'done', label: 'Done' },
  { value: 'skip', label: 'Skip' },
];

export interface MappedStatusMeta {
  readonly status: MappedTicketStatus;
  readonly label: string;
  readonly className: string;
}

export function mappedStatusMeta(status: MappedTicketStatus): MappedStatusMeta {
  if (status === 'skip') {
    return {
      status: 'skip',
      label: 'Skip',
      className: 'ticket-status-pill ticket-status-skip',
    };
  }
  return ticketStatusMeta(status);
}

export interface ImportActionMeta {
  readonly action: ImportPreviewItem['action'];
  readonly label: 'Create' | 'Skip duplicate' | 'Skip state';
  readonly className: string;
}

export function importActionMeta(action: ImportPreviewItem['action']): ImportActionMeta {
  switch (action) {
    case 'create':
      return {
        action,
        label: 'Create',
        className: 'import-action-pill import-action-create',
      };
    case 'skip_duplicate':
      return {
        action,
        label: 'Skip duplicate',
        className: 'import-action-pill import-action-duplicate',
      };
    case 'skip_state':
      return {
        action,
        label: 'Skip state',
        className: 'import-action-pill import-action-skip-state',
      };
  }
}

export interface LinearProjectStateBadge {
  readonly label: string;
  readonly className: string;
}

export function formatLinearProjectState(
  state: string | null | undefined,
): LinearProjectStateBadge {
  const normalized = state?.trim().toLowerCase() ?? '';
  if (!normalized) {
    return { label: 'Unspecified', className: 'project-status-pill project-status-archived' };
  }
  if (normalized === 'started' || normalized === 'in progress' || normalized === 'active') {
    return { label: 'Started', className: 'project-status-pill project-status-active' };
  }
  if (normalized === 'planned') {
    return { label: 'Planned', className: 'project-status-pill project-status-planned' };
  }
  if (normalized === 'backlog' || normalized === 'paused') {
    const label = normalized === 'paused' ? 'Paused' : 'Backlog';
    return { label, className: 'project-status-pill project-status-idea' };
  }
  if (normalized === 'completed' || normalized === 'done') {
    return { label: 'Completed', className: 'project-status-pill project-status-shipped' };
  }
  if (normalized === 'canceled' || normalized === 'cancelled') {
    return { label: 'Canceled', className: 'project-status-pill project-status-archived' };
  }
  const capitalized = `${normalized.charAt(0).toUpperCase()}${normalized.slice(1)}`;
  return { label: capitalized, className: 'project-status-pill project-status-planned' };
}

export interface StatusMappingRecordOptions {
  readonly baseline?: readonly LinearStatusMappingEntry[];
  readonly explicitBlockedStates?: ReadonlySet<string>;
}

export function statusMappingsToOverrideRecord(
  entries: readonly LinearStatusMappingEntry[],
  options?: StatusMappingRecordOptions,
): StatusMappingOverrideRecord {
  const baselineByState = options?.baseline
    ? new Map(options.baseline.map((entry) => [entry.sourceState, entry]))
    : undefined;
  const explicitBlocked = options?.explicitBlockedStates;

  const record: StatusMappingOverrideRecord = {};
  for (const entry of entries) {
    const stateKey = entry.sourceState;
    if (!stateKey) continue;

    if (!baselineByState && !explicitBlocked) {
      record[stateKey] = {
        targetStatus: entry.targetStatus,
        markBlocked: entry.markBlocked,
      };
      continue;
    }

    const baseEntry = baselineByState?.get(stateKey);
    const shouldIncludeBlocked =
      Boolean(explicitBlocked?.has(stateKey)) ||
      (baseEntry !== undefined && entry.markBlocked !== baseEntry.markBlocked);

    record[stateKey] = shouldIncludeBlocked
      ? { targetStatus: entry.targetStatus, markBlocked: entry.markBlocked }
      : { targetStatus: entry.targetStatus };
  }

  return record;
}

export function hasStatusMappingChanges(
  baseline: readonly LinearStatusMappingEntry[],
  draft: readonly LinearStatusMappingEntry[],
): boolean {
  if (baseline.length !== draft.length) {
    return true;
  }
  for (let index = 0; index < baseline.length; index += 1) {
    const base = baseline[index]!;
    const current = draft[index]!;
    if (
      base.sourceState !== current.sourceState ||
      base.targetStatus !== current.targetStatus ||
      base.markBlocked !== current.markBlocked
    ) {
      return true;
    }
  }
  return false;
}

export function updateStatusMappingDraft(
  entries: readonly LinearStatusMappingEntry[],
  sourceState: string,
  patch: Partial<Pick<LinearStatusMappingEntry, 'targetStatus' | 'markBlocked'>>,
): LinearStatusMappingEntry[] {
  return entries.map((entry) =>
    entry.sourceState === sourceState ? { ...entry, ...patch } : entry,
  );
}

export interface PreviewActionSummary {
  readonly total: number;
  readonly create: number;
  readonly skipDuplicate: number;
  readonly skipState: number;
  readonly blocked: number;
  readonly withComments: number;
  readonly withBlockers: number;
}

export function summarizePreviewActions(items: readonly ImportPreviewItem[]): PreviewActionSummary {
  let create = 0;
  let skipDuplicate = 0;
  let skipState = 0;
  let blocked = 0;
  let withComments = 0;
  let withBlockers = 0;

  for (const item of items) {
    switch (item.action) {
      case 'create':
        create += 1;
        break;
      case 'skip_duplicate':
        skipDuplicate += 1;
        break;
      case 'skip_state':
        skipState += 1;
        break;
    }
    if (item.blocked) blocked += 1;
    if (item.commentCount > 0) withComments += 1;
    if (item.blockingCount > 0) withBlockers += 1;
  }

  return {
    total: items.length,
    create,
    skipDuplicate,
    skipState,
    blocked,
    withComments,
    withBlockers,
  };
}

export interface PreviewMetricDescriptor {
  readonly id:
    | 'totalSource'
    | 'toCreate'
    | 'toSkipDuplicate'
    | 'toSkipState'
    | 'commentsToCreate'
    | 'linksToCreate';
  readonly label: string;
  readonly value: number;
  readonly tone: 'default' | 'accent' | 'muted';
}

export function buildPreviewMetricTiles(
  counts: ImportPreviewResponse['counts'],
): PreviewMetricDescriptor[] {
  return [
    { id: 'totalSource', label: 'Total source', value: counts.totalSource, tone: 'default' },
    { id: 'toCreate', label: 'Will create', value: counts.toCreate, tone: 'accent' },
    {
      id: 'toSkipDuplicate',
      label: 'Skip duplicate',
      value: counts.toSkipDuplicate,
      tone: 'muted',
    },
    { id: 'toSkipState', label: 'Skip state', value: counts.toSkipState, tone: 'muted' },
    {
      id: 'commentsToCreate',
      label: 'Comments',
      value: counts.commentsToCreate,
      tone: 'default',
    },
    {
      id: 'linksToCreate',
      label: 'Blocking links',
      value: counts.linksToCreate,
      tone: 'default',
    },
  ];
}

export function measureUtf8Bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return '0 B';
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export type CsvValidationResult =
  | { readonly valid: true; readonly byteLength: number }
  | { readonly valid: false; readonly byteLength: number; readonly message: string };

export function validateCsvFileSize(sizeBytes: number): CsvValidationResult {
  if (!Number.isFinite(sizeBytes) || sizeBytes < 0) {
    return {
      valid: false,
      byteLength: 0,
      message: 'CSV file size could not be read.',
    };
  }
  if (sizeBytes === 0) {
    return {
      valid: false,
      byteLength: 0,
      message: 'Selected CSV file is empty.',
    };
  }
  if (sizeBytes > LINEAR_CSV_MAX_BYTES) {
    return {
      valid: false,
      byteLength: sizeBytes,
      message: `CSV file (${formatByteSize(sizeBytes)}) exceeds the 5 MiB limit.`,
    };
  }
  return { valid: true, byteLength: sizeBytes };
}

export function validateCsvText(csvText: string): CsvValidationResult {
  const byteLength = measureUtf8Bytes(csvText);
  if (csvText.trim().length === 0) {
    return {
      valid: false,
      byteLength,
      message: 'Upload a Linear CSV file or paste CSV rows before previewing.',
    };
  }
  if (csvText.length > LINEAR_CSV_MAX_BYTES || byteLength > LINEAR_CSV_MAX_BYTES) {
    return {
      valid: false,
      byteLength,
      message: `CSV content (${formatByteSize(byteLength)}) must be at most 5 MiB.`,
    };
  }
  return { valid: true, byteLength };
}

export interface FormattedImportPreviewRow {
  readonly externalId: string;
  readonly keyLabel: string;
  readonly safeExternalUrl: string | null;
  readonly title: string;
  readonly sourceState: string;
  readonly mappedStatus: MappedTicketStatus;
  readonly mappedStatusLabel: string;
  readonly mappedStatusClassName: string;
  readonly blocked: boolean;
  readonly priority: TicketPriority;
  readonly priorityLabel: string;
  readonly priorityShortLabel: string;
  readonly priorityClassName: string;
  readonly priorityDotClassName: string;
  readonly commentCount: number;
  readonly blockingCount: number;
  readonly hasParent: boolean;
  readonly labels: readonly string[];
  readonly action: ImportPreviewItem['action'];
  readonly actionLabel: 'Create' | 'Skip duplicate' | 'Skip state';
  readonly actionClassName: string;
}

export function formatPreviewItemRow(item: ImportPreviewItem): FormattedImportPreviewRow {
  const statusMeta = mappedStatusMeta(item.mappedStatus);
  const priorityMeta = ticketPriorityMeta(item.priority);
  const actionMeta = importActionMeta(item.action);
  const normalizedTitle = item.title.replace(/\s+/g, ' ').trim() || '(Untitled issue)';
  const keyLabel = item.externalKey?.trim() || item.externalId;
  const safeExternalUrl = isSafeHttpUrl(item.externalUrl) ? item.externalUrl!.trim() : null;

  return {
    externalId: item.externalId,
    keyLabel,
    safeExternalUrl,
    title: normalizedTitle,
    sourceState: item.sourceState,
    mappedStatus: item.mappedStatus,
    mappedStatusLabel: statusMeta.label,
    mappedStatusClassName: statusMeta.className,
    blocked: item.blocked,
    priority: item.priority,
    priorityLabel: priorityMeta.label,
    priorityShortLabel: priorityMeta.shortLabel,
    priorityClassName: priorityMeta.className,
    priorityDotClassName: priorityMeta.dotClassName,
    commentCount: item.commentCount,
    blockingCount: item.blockingCount,
    hasParent: Boolean(item.parentExternalId),
    labels: item.labels,
    action: item.action,
    actionLabel: actionMeta.label,
    actionClassName: actionMeta.className,
  };
}

export function formatPreviewRows(
  items: readonly ImportPreviewItem[],
): FormattedImportPreviewRow[] {
  return items.map(formatPreviewItemRow);
}

export interface ImportTargetDraft {
  readonly mode: ImportTargetMode;
  readonly existingProjectId: string;
  readonly newProjectName: string;
  readonly newProjectKeyPrefix: string;
}

export interface ImportTargetFieldsPayload {
  readonly targetProjectId?: string;
  readonly targetProjectName?: string;
  readonly targetProjectKeyPrefix?: string;
}

export type BuildTargetPayloadResult =
  | { readonly ok: true; readonly fields: ImportTargetFieldsPayload }
  | { readonly ok: false; readonly message: string };

export function buildImportTargetFields(target: ImportTargetDraft): BuildTargetPayloadResult {
  if (target.mode === 'existing') {
    const projectId = target.existingProjectId.trim();
    if (!projectId || !isValidProjectSlug(projectId)) {
      return { ok: false, message: 'Select an existing Hub project to merge into.' };
    }
    return { ok: true, fields: { targetProjectId: projectId } };
  }

  const trimmedName = target.newProjectName.trim();
  if (trimmedName.length > 100) {
    return { ok: false, message: 'Custom Hub project name must be 100 characters or fewer.' };
  }

  const normalizedPrefix = parseOptionalKeyPrefix(target.newProjectKeyPrefix);
  if (normalizedPrefix !== null && !isValidKeyPrefix(normalizedPrefix)) {
    return {
      ok: false,
      message:
        'Ticket key prefix must be 2–10 uppercase alphanumeric characters starting with a letter (e.g. DYL).',
    };
  }

  return {
    ok: true,
    fields: {
      ...(trimmedName ? { targetProjectName: trimmedName } : {}),
      ...(normalizedPrefix ? { targetProjectKeyPrefix: normalizedPrefix } : {}),
    },
  };
}

export interface BuildImportRequestInput {
  readonly sourceMode: ImportSourceMode;
  readonly hasServerApiKey: boolean;
  readonly personalApiKey: string;
  readonly linearProjectId: string;
  readonly csvText: string;
  readonly target: ImportTargetDraft;
  readonly statusMapping?: StatusMappingOverrideRecord;
}

export type BuiltPreviewRequest =
  | { readonly sourceMode: 'linear_api'; readonly request: LinearApiPreviewRequest }
  | { readonly sourceMode: 'linear_csv'; readonly request: LinearCsvPreviewRequest };

export type BuildPreviewRequestResult =
  | { readonly ok: true; readonly value: BuiltPreviewRequest }
  | { readonly ok: false; readonly message: string };

export function buildPreviewRequest(input: BuildImportRequestInput): BuildPreviewRequestResult {
  const targetResult = buildImportTargetFields(input.target);
  if (!targetResult.ok) {
    return targetResult;
  }

  const hasMappingEntries =
    input.statusMapping !== undefined && Object.keys(input.statusMapping).length > 0;
  const mappingSpread = hasMappingEntries ? { statusMapping: input.statusMapping } : {};

  if (input.sourceMode === 'linear_api') {
    const trimmedKey = input.personalApiKey.trim();
    if (trimmedKey.length > 2048) {
      return { ok: false, message: 'Personal Linear API key must be 2,048 characters or fewer.' };
    }
    if (!input.hasServerApiKey && !trimmedKey) {
      return {
        ok: false,
        message:
          'Enter a one-time personal Linear API key (no server LINEAR_API_KEY is configured).',
      };
    }
    const linearProjectId = input.linearProjectId.trim();
    if (!linearProjectId) {
      return {
        ok: false,
        message: 'Load your Linear workspace and select a Linear project to preview.',
      };
    }
    if (linearProjectId.length > 255) {
      return { ok: false, message: 'Selected Linear project ID is invalid.' };
    }

    return {
      ok: true,
      value: {
        sourceMode: 'linear_api',
        request: {
          ...targetResult.fields,
          ...mappingSpread,
          ...(trimmedKey ? { apiKey: trimmedKey } : {}),
          linearProjectId,
        },
      },
    };
  }

  const csvValidation = validateCsvText(input.csvText);
  if (!csvValidation.valid) {
    return { ok: false, message: csvValidation.message };
  }

  return {
    ok: true,
    value: {
      sourceMode: 'linear_csv',
      request: {
        ...targetResult.fields,
        ...mappingSpread,
        csvText: input.csvText,
      },
    },
  };
}

export type BuildCommitRequestResult =
  | { readonly ok: true; readonly request: LinearCommitRequest }
  | { readonly ok: false; readonly message: string };

export function buildCommitRequest(input: BuildImportRequestInput): BuildCommitRequestResult {
  const previewBuilt = buildPreviewRequest(input);
  if (!previewBuilt.ok) {
    return previewBuilt;
  }
  if (previewBuilt.value.sourceMode === 'linear_api') {
    return {
      ok: true,
      request: {
        source: 'linear_api',
        ...previewBuilt.value.request,
      },
    };
  }
  return {
    ok: true,
    request: {
      source: 'linear_csv',
      ...previewBuilt.value.request,
    },
  };
}
