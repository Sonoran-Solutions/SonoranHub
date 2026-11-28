import { describe, expect, it } from 'vitest';

import {
  importCommitResponseSchema,
  importPreviewResponseSchema,
  LINEAR_CSV_MAX_BYTES,
  linearApiPreviewRequestSchema,
  linearCommitRequestSchema,
  linearCsvPreviewRequestSchema,
  linearProjectsListRequestSchema,
} from './index.js';

describe('Linear import contracts', () => {
  it('validates source-specific requests and optional status overrides', () => {
    expect(linearProjectsListRequestSchema.parse({ apiKey: '  lin_api_example  ' })).toEqual({
      apiKey: 'lin_api_example',
    });
    expect(
      linearCommitRequestSchema.safeParse({
        source: 'linear_csv',
        csvText: 'ID,Title,Status',
        statusMapping: { Blocked: { targetStatus: 'skip', markBlocked: true } },
      }).success,
    ).toBe(true);
    expect(
      linearCommitRequestSchema.safeParse({
        source: 'linear_api',
        csvText: 'ID,Title,Status',
      }).success,
    ).toBe(false);
    expect(
      linearCommitRequestSchema.safeParse({
        source: 'linear_csv',
        csvText: 'ID,Title,Status',
        apiKey: 'secret',
      }).success,
    ).toBe(false);
    expect(
      linearApiPreviewRequestSchema.safeParse({
        linearProjectId: 'linear-project',
        statusMapping: { Done: { targetStatus: 'archived' } },
      }).success,
    ).toBe(false);
    expect(
      linearApiPreviewRequestSchema.safeParse({
        linearProjectId: 'linear-project',
        targetProjectId: '../elsewhere',
        targetProjectKeyPrefix: 'x',
      }).success,
    ).toBe(false);
  });

  it('limits decoded CSV to 5 MiB in UTF-8', () => {
    expect(
      linearCsvPreviewRequestSchema.safeParse({ csvText: 'a'.repeat(LINEAR_CSV_MAX_BYTES) })
        .success,
    ).toBe(true);
    expect(
      linearCsvPreviewRequestSchema.safeParse({ csvText: 'a'.repeat(LINEAR_CSV_MAX_BYTES + 1) })
        .success,
    ).toBe(false);
    expect(
      linearCsvPreviewRequestSchema.safeParse({ csvText: 'é'.repeat(LINEAR_CSV_MAX_BYTES / 2) })
        .success,
    ).toBe(true);
    expect(
      linearCsvPreviewRequestSchema.safeParse({ csvText: 'é'.repeat(LINEAR_CSV_MAX_BYTES / 2 + 1) })
        .success,
    ).toBe(false);
  });

  it('validates preview and commit response counts and item actions', () => {
    const preview = {
      source: 'linear_api',
      targetProject: {
        mode: 'create',
        id: 'project',
        name: 'Project',
        keyPrefix: 'DYL',
        externalId: 'external',
        externalUrl: null,
      },
      statusMappings: [
        { sourceState: 'Todo', targetStatus: 'ready', markBlocked: false, count: 1 },
      ],
      counts: {
        totalSource: 1,
        toCreate: 1,
        toSkipDuplicate: 0,
        toSkipState: 0,
        commentsToCreate: 0,
        linksToCreate: 0,
      },
      warnings: [],
      items: [
        {
          externalId: 'issue',
          externalKey: 'DYL-1',
          externalUrl: null,
          title: 'Example',
          sourceState: 'Todo',
          mappedStatus: 'ready',
          blocked: false,
          priority: 'none',
          labels: [],
          parentExternalId: null,
          commentCount: 0,
          blockingCount: 0,
          action: 'create',
        },
      ],
    };
    expect(importPreviewResponseSchema.parse(preview)).toEqual(preview);
    expect(
      importPreviewResponseSchema.safeParse({
        ...preview,
        items: [{ ...preview.items[0], action: 'update' }],
      }).success,
    ).toBe(false);
    const commit = {
      projectId: 'project',
      projectCreated: true,
      createdTickets: 1,
      skippedDuplicateTickets: 0,
      skippedStateTickets: 0,
      createdComments: 0,
      skippedDuplicateComments: 0,
      createdLinks: 0,
      warnings: [],
    };
    expect(importCommitResponseSchema.parse(commit)).toEqual(commit);
    expect(importCommitResponseSchema.safeParse({ ...commit, createdLinks: -1 }).success).toBe(
      false,
    );
  });
});
