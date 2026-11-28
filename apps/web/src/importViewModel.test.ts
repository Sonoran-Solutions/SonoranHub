import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  LINEAR_CSV_MAX_BYTES,
  linearApiPreviewRequestSchema,
  linearCommitRequestSchema,
  linearCsvPreviewRequestSchema,
  type ImportPreviewItem,
  type LinearStatusMappingEntry,
} from '@sonoran-hub/contracts';
import { describe, expect, it } from 'vitest';

import { AppShell } from './components/AppShell.js';
import {
  IMPORT_TARGET_STATUS_OPTIONS,
  buildCommitRequest,
  buildImportTargetFields,
  buildPreviewMetricTiles,
  buildPreviewRequest,
  formatByteSize,
  formatLinearProjectState,
  formatPreviewItemRow,
  formatPreviewRows,
  hasStatusMappingChanges,
  importActionMeta,
  mappedStatusMeta,
  statusMappingsToOverrideRecord,
  summarizePreviewActions,
  updateStatusMappingDraft,
  validateCsvFileSize,
  validateCsvText,
} from './importViewModel.js';
import { ImportPage } from './pages/ImportPage.js';

function makePreviewItem(
  overrides: Partial<ImportPreviewItem> & { externalId: string; title: string },
): ImportPreviewItem {
  return {
    externalId: overrides.externalId,
    externalKey: 'externalKey' in overrides ? (overrides.externalKey ?? null) : 'DYL-10',
    externalUrl:
      'externalUrl' in overrides
        ? (overrides.externalUrl ?? null)
        : 'https://linear.app/team/issue/DYL-10',
    title: overrides.title,
    sourceState: overrides.sourceState ?? 'In Progress',
    mappedStatus: overrides.mappedStatus ?? 'in_progress',
    blocked: overrides.blocked ?? false,
    priority: overrides.priority ?? 'medium',
    labels: overrides.labels ?? [],
    parentExternalId: 'parentExternalId' in overrides ? (overrides.parentExternalId ?? null) : null,
    commentCount: overrides.commentCount ?? 0,
    blockingCount: overrides.blockingCount ?? 0,
    action: overrides.action ?? 'create',
  };
}

describe('importViewModel — status mappings conversion and dirty tracking', () => {
  const sampleMappings: LinearStatusMappingEntry[] = [
    { sourceState: 'Triage', targetStatus: 'backlog', markBlocked: false, count: 4 },
    { sourceState: 'In Review', targetStatus: 'review', markBlocked: true, count: 2 },
    { sourceState: 'Canceled', targetStatus: 'skip', markBlocked: false, count: 1 },
  ];

  it('exposes all 6 target status options including Skip', () => {
    expect(IMPORT_TARGET_STATUS_OPTIONS.map((opt) => opt.value)).toEqual([
      'backlog',
      'ready',
      'in_progress',
      'review',
      'done',
      'skip',
    ]);
    expect(mappedStatusMeta('skip')).toEqual({
      status: 'skip',
      label: 'Skip',
      className: 'ticket-status-pill ticket-status-skip',
    });
    expect(mappedStatusMeta('in_progress').label).toBe('In Progress');
  });

  it('converts status mappings array to contract override record cleanly', () => {
    expect(statusMappingsToOverrideRecord(sampleMappings)).toEqual({
      Triage: { targetStatus: 'backlog', markBlocked: false },
      'In Review': { targetStatus: 'review', markBlocked: true },
      Canceled: { targetStatus: 'skip', markBlocked: false },
    });
  });

  it('omits untouched markBlocked overrides when baseline is supplied so mixed-label states stay per-issue', () => {
    const edited = updateStatusMappingDraft(sampleMappings, 'In Review', {
      targetStatus: 'ready',
    });
    const editedWithBlockedToggle = updateStatusMappingDraft(edited, 'Triage', {
      markBlocked: true,
    });

    expect(
      statusMappingsToOverrideRecord(editedWithBlockedToggle, {
        baseline: sampleMappings,
        explicitBlockedStates: new Set(['Triage']),
      }),
    ).toEqual({
      Triage: { targetStatus: 'backlog', markBlocked: true },
      'In Review': { targetStatus: 'ready' },
      Canceled: { targetStatus: 'skip' },
    });
  });

  it('detects status mapping edits accurately', () => {
    expect(hasStatusMappingChanges(sampleMappings, [...sampleMappings])).toBe(false);

    const statusEdited = updateStatusMappingDraft(sampleMappings, 'Canceled', {
      targetStatus: 'done',
    });
    expect(hasStatusMappingChanges(sampleMappings, statusEdited)).toBe(true);

    const blockedEdited = updateStatusMappingDraft(sampleMappings, 'Triage', {
      markBlocked: true,
    });
    expect(hasStatusMappingChanges(sampleMappings, blockedEdited)).toBe(true);
  });
});

describe('importViewModel — action count summaries and metric strip', () => {
  it('summarizes create, skip_duplicate, skip_state, blocked, comments, and blockers', () => {
    const items: ImportPreviewItem[] = [
      makePreviewItem({
        externalId: '1',
        title: 'Build import client',
        action: 'create',
        blocked: true,
        commentCount: 3,
        blockingCount: 1,
      }),
      makePreviewItem({
        externalId: '2',
        title: 'Already imported',
        action: 'skip_duplicate',
        commentCount: 1,
      }),
      makePreviewItem({
        externalId: '3',
        title: 'Dropped duplicate',
        mappedStatus: 'skip',
        action: 'skip_state',
      }),
    ];

    expect(summarizePreviewActions(items)).toEqual({
      total: 3,
      create: 1,
      skipDuplicate: 1,
      skipState: 1,
      blocked: 1,
      withComments: 2,
      withBlockers: 1,
    });

    const tiles = buildPreviewMetricTiles({
      totalSource: 10,
      toCreate: 7,
      toSkipDuplicate: 2,
      toSkipState: 1,
      commentsToCreate: 5,
      linksToCreate: 3,
    });
    expect(tiles.map((t) => [t.label, t.value])).toEqual([
      ['Total source', 10],
      ['Will create', 7],
      ['Skip duplicate', 2],
      ['Skip state', 1],
      ['Comments', 5],
      ['Blocking links', 3],
    ]);
  });
});

describe('importViewModel — CSV size and UTF-8 byte validation (< 5 MiB)', () => {
  it('validates file byte sizes against empty and 5 MiB limits', () => {
    expect(validateCsvFileSize(0)).toMatchObject({ valid: false });
    expect(validateCsvFileSize(-5)).toMatchObject({ valid: false });
    expect(validateCsvFileSize(1024)).toEqual({ valid: true, byteLength: 1024 });
    expect(validateCsvFileSize(LINEAR_CSV_MAX_BYTES)).toEqual({
      valid: true,
      byteLength: LINEAR_CSV_MAX_BYTES,
    });
    expect(validateCsvFileSize(LINEAR_CSV_MAX_BYTES + 1)).toMatchObject({
      valid: false,
      message: expect.stringMatching(/5 MiB/),
    });
  });

  it('validates CSV text for emptiness and multi-byte UTF-8 size overflow', () => {
    expect(validateCsvText('   \n  ')).toMatchObject({ valid: false });
    expect(validateCsvText('ID,Title,Status\nDYL-1,Hello,Todo')).toMatchObject({ valid: true });

    // Multi-byte UTF-8 characters (3 bytes per char) that exceed 5 MiB in bytes while < 5M code units
    const multiByteCsv = '€'.repeat(Math.floor(LINEAR_CSV_MAX_BYTES / 3) + 10);
    expect(multiByteCsv.length).toBeLessThan(LINEAR_CSV_MAX_BYTES);
    expect(validateCsvText(multiByteCsv)).toMatchObject({
      valid: false,
      message: expect.stringMatching(/5 MiB/),
    });
  });

  it('formats byte sizes legibly', () => {
    expect(formatByteSize(512)).toBe('512 B');
    expect(formatByteSize(2048)).toBe('2.0 KiB');
    expect(formatByteSize(LINEAR_CSV_MAX_BYTES)).toBe('5.00 MiB');
  });
});

describe('importViewModel — preview row formatting and safe external URLs', () => {
  it('formats preview rows with normalized titles, action badges, and safe http(s) URLs only', () => {
    const rows = formatPreviewRows([
      makePreviewItem({
        externalId: 'uuid-1',
        externalKey: 'DYL-42',
        externalUrl: 'https://linear.app/sonoran/issue/DYL-42',
        title: 'Multi-line\n  CSV title ',
        sourceState: 'Blocked',
        mappedStatus: 'in_progress',
        blocked: true,
        priority: 'urgent',
        parentExternalId: 'parent-1',
        commentCount: 4,
        blockingCount: 2,
        action: 'create',
      }),
      makePreviewItem({
        externalId: 'csv:raw-id',
        externalKey: null,
        externalUrl: 'javascript:alert(1)',
        title: 'Unsafe link issue',
        sourceState: 'Duplicate',
        mappedStatus: 'skip',
        action: 'skip_state',
      }),
    ]);

    expect(rows[0]).toMatchObject({
      keyLabel: 'DYL-42',
      safeExternalUrl: 'https://linear.app/sonoran/issue/DYL-42',
      title: 'Multi-line CSV title',
      sourceState: 'Blocked',
      mappedStatusLabel: 'In Progress',
      blocked: true,
      priorityLabel: 'Urgent',
      commentCount: 4,
      blockingCount: 2,
      hasParent: true,
      actionLabel: 'Create',
    });

    expect(rows[1]).toMatchObject({
      keyLabel: 'csv:raw-id',
      safeExternalUrl: null,
      mappedStatusLabel: 'Skip',
      actionLabel: 'Skip state',
    });

    expect(
      formatPreviewItemRow(makePreviewItem({ externalId: 'blank', title: '   \n  ' })).title,
    ).toBe('(Untitled issue)');
    expect(importActionMeta('skip_duplicate').label).toBe('Skip duplicate');
    expect(formatLinearProjectState('started').label).toBe('Started');
    expect(formatLinearProjectState(null).label).toBe('Unspecified');
  });
});

describe('importViewModel — contract-valid preview & commit payload builders', () => {
  it('builds strict Zod-valid API and CSV preview/commit requests and rejects invalid inputs', () => {
    expect(
      buildImportTargetFields({
        mode: 'existing',
        existingProjectId: '',
        newProjectName: '',
        newProjectKeyPrefix: '',
      }),
    ).toMatchObject({ ok: false });

    expect(
      buildImportTargetFields({
        mode: 'create',
        existingProjectId: '',
        newProjectName: 'Desert Yard',
        newProjectKeyPrefix: '1BAD',
      }),
    ).toMatchObject({ ok: false });

    const missingKey = buildPreviewRequest({
      sourceMode: 'linear_api',
      hasServerApiKey: false,
      personalApiKey: '   ',
      linearProjectId: 'lin-proj-1',
      csvText: '',
      target: {
        mode: 'create',
        existingProjectId: '',
        newProjectName: '',
        newProjectKeyPrefix: '',
      },
    });
    expect(missingKey).toMatchObject({ ok: false });

    const apiPreview = buildPreviewRequest({
      sourceMode: 'linear_api',
      hasServerApiKey: true,
      personalApiKey: '   ',
      linearProjectId: 'lin-proj-1',
      csvText: '',
      target: {
        mode: 'create',
        existingProjectId: '',
        newProjectName: '  Desert Yard  ',
        newProjectKeyPrefix: ' dyl ',
      },
      statusMapping: {
        Triage: { targetStatus: 'backlog' },
      },
    });
    expect(apiPreview.ok).toBe(true);
    if (apiPreview.ok && apiPreview.value.sourceMode === 'linear_api') {
      expect(linearApiPreviewRequestSchema.parse(apiPreview.value.request)).toEqual({
        linearProjectId: 'lin-proj-1',
        targetProjectName: 'Desert Yard',
        targetProjectKeyPrefix: 'DYL',
        statusMapping: { Triage: { targetStatus: 'backlog' } },
      });
    }

    const csvCommit = buildCommitRequest({
      sourceMode: 'linear_csv',
      hasServerApiKey: false,
      personalApiKey: '',
      linearProjectId: '',
      csvText: 'ID,Title,Status\nDYL-1,Ship M3,Ready',
      target: {
        mode: 'existing',
        existingProjectId: 'sonoran-hub',
        newProjectName: 'Ignored when existing',
        newProjectKeyPrefix: 'IGN',
      },
    });
    expect(csvCommit.ok).toBe(true);
    if (csvCommit.ok) {
      expect(linearCommitRequestSchema.parse(csvCommit.request)).toEqual({
        source: 'linear_csv',
        csvText: 'ID,Title,Status\nDYL-1,Ship M3,Ready',
        targetProjectId: 'sonoran-hub',
      });
      if (csvCommit.request.source === 'linear_csv') {
        const { source: _source, ...previewShape } = csvCommit.request;
        void _source;
        expect(linearCsvPreviewRequestSchema.parse(previewShape)).toEqual({
          csvText: 'ID,Title,Status\nDYL-1,Ship M3,Ready',
          targetProjectId: 'sonoran-hub',
        });
      }
    }
  });
});

describe('ImportPage and AppShell navigation render smoke', () => {
  it('renders Step 1 wizard controls and highlights /import in AppShell navigation', () => {
    const noop = () => undefined;
    const html = renderToStaticMarkup(
      createElement(AppShell, {
        currentPath: '/import',
        username: 'owner',
        onNavigate: noop,
        children: createElement(ImportPage, { onNavigate: noop }),
      }),
    );

    expect(html).toContain('href="/import"');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('Linear Import Wizard');
    expect(html).toContain('aria-current="step"');
    expect(html).toContain('Linear API (Recommended)');
    expect(html).toContain('Linear CSV Upload (Fallback)');
    expect(html).toContain('type="password"');
    expect(html).toContain('Load Linear Projects');
    expect(html).toContain('Create new Hub project');
    expect(html).toContain('Merge into existing Hub project');
    expect(html).toContain('Preview Import →');
  });
});
