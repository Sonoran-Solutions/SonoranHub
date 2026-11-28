import { randomUUID } from 'node:crypto';

import { createProjectInputSchema, createTicketInputSchema } from '@sonoran-hub/contracts';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

import { parseLinearCsv, type ImportBundle } from './linearImport.js';
import { LinearImportStore } from './linearImportStore.js';
import { PostgresProjectStore } from './projectStore.js';
import { PostgresTicketStore } from './ticketStore.js';

const connectionString = process.env.DATABASE_URL?.trim();

function fixture() {
  const id = randomUUID();
  const name = `import-${id}`;
  const prefix = `LI${id.slice(0, 8).toUpperCase()}`;
  return { id, name, prefix };
}

describe.skipIf(!connectionString)('Linear import transaction in PostgreSQL', () => {
  const pool = new pg.Pool({ connectionString });
  const projects = new PostgresProjectStore(pool);
  const tickets = new PostgresTicketStore(pool);
  const importer = new LinearImportStore(pool);
  const cleanupIds: string[] = [];

  afterAll(async () => {
    try {
      await pool.query('DELETE FROM projects WHERE id = ANY($1::text[])', [cleanupIds]);
    } finally {
      await pool.end();
    }
  });

  it('commits projects, keys, parents, comments and links once under concurrent retries', async () => {
    const { id, name, prefix } = fixture();
    cleanupIds.push(name, `manual-${id}`);
    await projects.createProject(
      createProjectInputSchema.parse({
        id: `manual-${id}`,
        name: 'Manual tickets',
        keyPrefix: prefix,
      }),
    );
    const collision = await tickets.createTicket(
      `manual-${id}`,
      createTicketInputSchema.parse({ title: 'Existing key' }),
    );
    expect(collision?.ticketKey).toBe(`${prefix}-1`);

    const stamp = '2025-03-01T15:00:00.000Z';
    const bundle: ImportBundle = {
      source: 'linear_api',
      project: {
        externalId: id,
        name,
        slugId: name,
        description: 'Linear project',
        url: 'https://linear.app/team/project/example',
      },
      warnings: [],
      issues: [
        {
          externalId: `${id}-parent`,
          externalKey: `${prefix}-1`,
          title: 'Parent',
          description: '',
          externalUrl: 'https://linear.app/team/issue/parent',
          sourceState: 'Todo',
          stateType: 'unstarted',
          priority: 'none',
          labels: [],
          parent: null,
          blocks: [{ externalId: `${id}-child`, externalKey: `${prefix}-2` }],
          comments: [
            { id: `${id}-comment`, authorLabel: 'Nora', body: 'Imported note', createdAt: stamp },
          ],
          createdAt: stamp,
        },
        {
          externalId: `${id}-child`,
          externalKey: `${prefix}-2`,
          title: 'Child',
          description: '',
          externalUrl: null,
          sourceState: 'Done',
          stateType: 'completed',
          priority: 'high',
          labels: [],
          parent: { externalId: `${id}-parent`, externalKey: null },
          blocks: [],
          comments: [],
          completedAt: stamp,
        },
      ],
    };
    const preview = await importer.preview(bundle, {});
    expect(preview.counts).toMatchObject({ toCreate: 2, commentsToCreate: 1, linksToCreate: 1 });
    expect(await projects.getProject(name)).toBeNull();

    const commits = await Promise.all([importer.commit(bundle, {}), importer.commit(bundle, {})]);
    expect(commits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          projectId: name,
          projectCreated: true,
          createdTickets: 2,
          createdComments: 1,
          createdLinks: 1,
        }),
        expect.objectContaining({
          projectId: name,
          projectCreated: false,
          createdTickets: 0,
          skippedDuplicateTickets: 2,
          skippedDuplicateComments: 1,
          createdComments: 0,
          createdLinks: 0,
        }),
      ]),
    );
    const records = (await tickets.listTickets(name))!;
    const parent = records.find((ticket) => ticket.externalId === `${id}-parent`)!;
    const child = records.find((ticket) => ticket.externalId === `${id}-child`)!;
    expect(records).toHaveLength(2);
    expect(parent).toMatchObject({
      ticketKey: `${prefix}-3`,
      externalKey: `${prefix}-1`,
      createdAt: stamp,
    });
    expect(child).toMatchObject({
      ticketKey: `${prefix}-2`,
      parentTicketId: parent.id,
      completedAt: stamp,
    });
    expect(await tickets.getTicket(parent.id)).toMatchObject({
      comments: [{ body: 'Imported note', createdAt: stamp }],
      links: [{ kind: 'blocks', targetTicketId: child.id }],
    });

    const csv = parseLinearCsv(
      [
        'ID,Title,Status,Project ID,Project',
        `${prefix}-1,Stale title,Todo,${id},${name}`,
        `${prefix}-2,Stale title,Done,${id},${name}`,
      ].join('\n'),
    );
    expect(await importer.commit(csv, {})).toMatchObject({
      projectId: name,
      projectCreated: false,
      createdTickets: 0,
      skippedDuplicateTickets: 2,
    });
    expect(await tickets.getTicket(parent.id)).toMatchObject({ title: 'Parent' });
    expect(
      await tickets.createTicket(name, createTicketInputSchema.parse({ title: 'Next' })),
    ).toMatchObject({ ticketKey: `${prefix}-4` });
  });

  it('rolls back the project and earlier inserts if a later ticket exhausts the key space', async () => {
    const { id, name, prefix } = fixture();
    cleanupIds.push(name);
    const csv = parseLinearCsv(
      [
        'ID,Title,Status,Project ID,Project',
        `${prefix}-5,First,Todo,${id},${name}`,
        `${prefix}-2147483647,Overflows the counter,Todo,${id},${name}`,
      ].join('\n'),
    );

    await expect(importer.commit(csv, {})).rejects.toMatchObject({
      code: 'ticket_numbers_exhausted',
    });
    expect(await projects.getProject(name)).toBeNull();
    const { rows } = await pool.query('SELECT id FROM tickets WHERE external_id = $1', [
      `csv:${prefix}-5`,
    ]);
    expect(rows).toEqual([]);
  });
});
